from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from contextlib import suppress
from hashlib import sha256
from pathlib import Path
from typing import Annotated, Any

import httpx
from fastapi import APIRouter, Depends, File, Form, Header, UploadFile
from sqlalchemy import select, true
from sqlalchemy.orm import Session

from app.assistant.access import check_procurement, require_assistant
from app.assistant.access import router as access_router
from app.assistant.cas_lookup import router as cas_router
from app.assistant.catalog import router as catalog_router
from app.assistant.chat import (
    AssistantChatInput,
    AssistantChatReply,
    AssistantChatSource,
    ChatContext,
    ConversationRef,
    ask_model,
    get_chat_context,
    is_crm_question,
)
from app.assistant.data import client_summary, prepare_quote_comparison
from app.assistant.documents import enrich_documents, owned
from app.assistant.documents import router as documents_router
from app.assistant.exports import router as exports_router
from app.assistant.fast_facts import fast_answer
from app.assistant.history import history, history_key, remember
from app.assistant.inference import configured
from app.assistant.insights import sales_answer
from app.assistant.models import QuoteAnalysis, QuoteAnalysisFile
from app.assistant.operations import router as operations_router
from app.assistant.review import router as review_router
from app.assistant.web_search import product_queries, web_context
from app.communication.attachments import protect_upload_source, register_file, upload_maximum
from app.communication.files import safe_path, upload_name, validate_upload
from app.communication.models import FileRecord
from app.core.db import DB, utcnow
from app.core.errors import DomainError
from app.core.models import User
from app.core.security import (
    Actor,
    client_predicate,
    invalidate_permissions,
    request_predicate,
    require_permission,
)
from app.core.service import audit, replayable
from app.crm.models import Counterparty, Request

router = APIRouter(prefix='/ai', tags=['assistant'], dependencies=[Depends(require_assistant)])
router.include_router(access_router)
router.include_router(review_router)
router.include_router(catalog_router)
router.include_router(cas_router)
router.include_router(documents_router)
router.include_router(exports_router)
router.include_router(operations_router)

QUOTE_FORMATS = frozenset({'.pdf', '.png', '.jpg', '.jpeg', '.txt', '.csv', '.xlsx', '.docx'})
UPLOAD_TOTAL = 25 * 1024 * 1024
MAX_QUOTES = 8


def analysis_view(
    analysis: QuoteAnalysis, files: list[tuple[QuoteAnalysisFile, FileRecord]],
) -> dict[str, Any]:
    statuses = {row.status for row, _ in files}
    if statuses == {'queued'}:
        status = 'queued'
    elif statuses & {'queued', 'processing'}:
        status = 'processing'
    else:
        status = 'completed' if 'completed' in statuses else 'failed'
    return {
        'id': analysis.id, 'created_at': analysis.created_at, 'status': status,
        'files': [{'id': source.id, 'name': source.name, 'status': row.status, 'error': row.error,
                   'review_status': ('posted' if row.review.get('quote_id') else 'draft') if row.review else None}
                  for row, source in files],
    }


def analysis_files(db: Session, analysis_ids: list[str]) -> dict[str, list[tuple[QuoteAnalysisFile, FileRecord]]]:
    batches: dict[str, list[tuple[QuoteAnalysisFile, FileRecord]]] = defaultdict(list)
    for row, source in db.execute(
        select(QuoteAnalysisFile, FileRecord).join(FileRecord, FileRecord.id == QuoteAnalysisFile.file_id)
        .where(QuoteAnalysisFile.analysis_id.in_(analysis_ids))
        .order_by(QuoteAnalysisFile.created_at, QuoteAnalysisFile.id)
    ).tuples():
        batches[row.analysis_id].append((row, source))
    return batches


@router.post('/chat')
def chat(body: AssistantChatInput, db: DB, user: Actor) -> AssistantChatReply:
    key = history_key(db, user, body)
    owner = user.id
    has_documents = bool(body.thread_id and db.scalar(owned(db, user, body).limit(1)))
    reply: AssistantChatReply | None = None
    general_crm = body.scope == 'general' and is_crm_question(body.messages)
    context_body = body.model_copy(update={'scope': 'desk'}) if general_crm else body
    if not body.web_search and not has_documents:
        direct = sales_answer(db, user, body.messages) if context_body.scope in ('request', 'desk') else None
        reply = direct or (fast_answer(db, user, context_body) if context_body.scope != 'general' else None)
    if reply is None:
        context = get_chat_context(db, user, context_body)
        question = body.messages[-1].content
        enrich_documents(db, user, body, question, context)
        queries = []
        if body.web_search:
            if body.web_query:
                queries = [body.web_query]
            elif context_body.scope == 'general' and not has_documents:
                queries = [question]
            else:
                queries = product_queries(context, question)
        # Release the database connection before network/model calls.
        db.rollback()
        notice = ''
        if body.web_search:
            rows: list[dict[str, Any]] = []
            sources: list[AssistantChatSource] = []
            def lookup(query: str) -> ChatContext | None:
                try:
                    return web_context(query)
                except (DomainError, httpx.HTTPError, ValueError):
                    return None

            with ThreadPoolExecutor(max_workers=max(1, min(len(queries), 3))) as executor:
                found_contexts = list(executor.map(lookup, queries))
            for found in found_contexts:
                if found is None:
                    continue
                for item, source in zip(found.tables['результаты_интернета'], found.sources, strict=True):
                    if source.href in {entry.href for entry in sources}:
                        continue
                    number = len(rows) + 1
                    rows.append({**item, 'номер': number})
                    sources.append(source.model_copy(update={'label': f'[{number}] ' + source.label.split('] ', 1)[-1]}))
            if rows:
                context.tables['результаты_интернета'] = rows[:12]
                context.sources.extend(sources[:12])
                if context_body.scope == 'general':
                    context = type(context)(context.record, context.tables, context.sources, mode='web')
            elif not queries:
                notice = 'Для внешнего поиска укажите публичный запрос или CAS товара. Продолжаю с доступными данными.\n\n'
            else:
                notice = 'Интернет-поиск не вернул подходящих источников. Продолжаю с доступными данными.\n\n'
        reply = AssistantChatReply(answer=notice + ask_model(context, body.messages), sources=context.sources)
    # Recheck after slow network/inference calls; a concurrent permission revocation must win.
    invalidate_permissions(db)
    db.refresh(user)
    require_assistant(user)
    if history_key(db, user, body) != key:
        raise DomainError('AI_ACCESS_CHANGED', 'Права доступа изменились. Начните новый диалог.', 403)
    audit(db, user, 'assistant_dialog', body.thread_id or owner, 'answered', after={
        'scope': body.scope, 'web': bool(body.web_search), 'sources': len(reply.sources),
    })
    return remember(db, owner, key, body, reply)


@router.post('/history')
def conversations(body: ConversationRef, db: DB, user: Actor):
    return history(db, user, body)


@router.post('/history/delete')
def delete_conversation(body: ConversationRef, db: DB, user: Actor):
    return history(db, user, body, remove=True)


@router.get('/clients/{client_id}/summary')
def summary(client_id: str, db: DB, user: Actor) -> dict[str, Any]:
    return client_summary(db, user, client_id)


@router.get('/requests/{request_id}/jobs')
def analyses(request_id: str, db: DB, user: Actor) -> dict[str, Any]:
    check_procurement(db, user, request_id)
    rows = db.scalars(select(QuoteAnalysis).where(QuoteAnalysis.request_id == request_id)
                      .order_by(QuoteAnalysis.created_at.desc(), QuoteAnalysis.id.desc()).limit(12)).all()
    files = analysis_files(db, [row.id for row in rows])
    return {'enabled': configured(), 'items': [analysis_view(row, files[row.id]) for row in rows]}


@router.get('/requests/{request_id}/jobs/{job_id}')
def analysis_detail(request_id: str, job_id: str, db: DB, user: Actor) -> dict[str, Any]:
    check_procurement(db, user, request_id)
    job = db.scalar(select(QuoteAnalysis).where(QuoteAnalysis.id == job_id, QuoteAnalysis.request_id == request_id))
    if job is None:
        raise DomainError('AI_ANALYSIS_NOT_FOUND', 'Разбор КП не найден', 404)
    files = analysis_files(db, [job.id])[job.id]
    response = analysis_view(job, files)
    completed = [
        {**row.result, 'file_id': source.id, 'filename': source.name,
         'review_version': row.version, 'review': row.review}
        for row, source in files if row.status == 'completed' and source.status == 'clean' and row.result is not None
    ]
    if completed:
        if job.supplier_id:
            supplier_name = db.scalar(select(Counterparty.name).where(Counterparty.id == job.supplier_id))
            for document in completed:
                document['supplier_id'] = job.supplier_id
                if supplier_name:
                    document['supplier'] = supplier_name
        response['result'] = prepare_quote_comparison(db, user, request_id, completed)
    return response


def _supplier(db: Session, user: User, supplier_id: str) -> Counterparty:
    row = db.scalar(select(Counterparty).where(
        Counterparty.id == supplier_id, Counterparty.archived.is_(False),
        Counterparty.kind.in_(('supplier', 'both')), client_predicate(db, user),
    ))
    if row is None:
        raise DomainError('AI_SUPPLIER', 'Выберите поставщика из справочника', 422, 'supplier_id')
    return row


@router.get('/quotes')
def recent_quotes(db: DB, user: Actor, drafts: bool = False, page: int = 1) -> dict[str, Any]:
    require_permission(db, user, 'catalog.read')
    require_permission(db, user, 'finance.purchase.read')
    require_permission(db, user, 'quotes.write')
    visible = select(Request.id).where(request_predicate(db, user), request_predicate(db, user, 'quotes.write'),
                                       request_predicate(db, user, 'finance.purchase.read'))
    if page < 1 or page > 1000000:
        raise DomainError('PAGE', 'Проверьте номер страницы.')
    pending = select(QuoteAnalysisFile.analysis_id).join(FileRecord, FileRecord.id == QuoteAnalysisFile.file_id).where(
        QuoteAnalysisFile.review.is_not(None), QuoteAnalysisFile.review['quote_id'].as_string().is_(None),
        QuoteAnalysisFile.status == 'completed', FileRecord.status == 'clean')
    rows = db.execute(
        select(QuoteAnalysis, Request.number, Request.title, Counterparty.name)
        .join(Request, Request.id == QuoteAnalysis.request_id)
        .outerjoin(Counterparty, Counterparty.id == QuoteAnalysis.supplier_id)
        .where(QuoteAnalysis.request_id.in_(visible), QuoteAnalysis.id.in_(pending) if drafts else true())
        .order_by(QuoteAnalysis.created_at.desc(), QuoteAnalysis.id.desc())
        .offset((page-1)*30).limit(31)
    ).all()
    has_more = len(rows) > 30
    rows = rows[:30]
    files = analysis_files(db, [job.id for job, *_rest in rows])
    items = []
    for job, number, title, supplier_name in rows:
        view = analysis_view(job, files[job.id])
        view.update({
            'request_id': job.request_id, 'request_number': number, 'request_title': title,
            'supplier_id': job.supplier_id, 'supplier_name': supplier_name,
        })
        items.append(view)
    return {'enabled': configured(), 'items': items, 'has_more': has_more}


def _read_uploads(db: Session, files: list[UploadFile]) -> list[tuple[str, str, bytes, str]]:
    maximum = upload_maximum(db)
    remaining = UPLOAD_TOTAL
    uploads: list[tuple[str, str, bytes, str]] = []
    for upload in files:
        filename = upload_name(upload.filename or '')
        if Path(filename).suffix.lower() not in QUOTE_FORMATS:
            raise DomainError('AI_FILE_TYPE', 'Выберите PDF, PNG, JPEG, XLSX, DOCX, CSV или TXT', 422, 'files')
        limit = min(remaining, maximum)
        content = upload.file.read(limit + 1)
        if not content:
            raise DomainError('FILE_EMPTY', 'Один из файлов пуст', 422, 'files')
        if len(content) > limit:
            raise DomainError('AI_FILE_SIZE', 'Проверьте размер каждого файла и общий лимит в 25 МиБ', 413, 'files')
        name, media_type = validate_upload(filename, upload.content_type, content)
        uploads.append((name, media_type, content, sha256(content).hexdigest()))
        remaining -= len(content)
    if len({digest for _, _, _, digest in uploads}) != len(uploads):
        raise DomainError('AI_DUPLICATE_FILE', 'В подборке есть одинаковые файлы', 422, 'files')
    return uploads


def _store_analysis(
    db: Session, user: User, request_id: str, supplier_id: str | None,
    uploads: list[tuple[str, str, bytes, str]], idempotency_key: str | None,
) -> dict[str, Any]:
    def operation() -> dict[str, Any]:
        for digest in sorted(digest for _, _, _, digest in uploads):
            protect_upload_source(db, digest, 'purchase', 'request_id', request_id)
        job = QuoteAnalysis(request_id=request_id, author_id=user.id, supplier_id=supplier_id)
        db.add(job)
        db.flush()
        created: list[tuple[QuoteAnalysisFile, FileRecord]] = []
        try:
            for name, media_type, content, _digest in uploads:
                source = register_file(db, user, name, media_type, content, 'purchase', request_id=request_id)
                queued = QuoteAnalysisFile(analysis_id=job.id, file_id=source.id, available_at=utcnow())
                created.append((queued, source))
                db.add(queued)
            db.flush()
            audit(db, user, 'request', request_id, 'ai_quotes_queued',
                  after={'analysis_id': job.id, 'file_count': len(created), 'supplier_id': supplier_id})
        except Exception:
            for _queued, source in created:
                with suppress(OSError):
                    safe_path(source.storage_key).unlink(missing_ok=True)
            raise
        return {'id': job.id}

    fingerprint = [{'name': name, 'sha256': digest} for name, _, _, digest in uploads]
    if supplier_id:
        for item in fingerprint:
            item['supplier_id'] = supplier_id
    saved = replayable(db, user, idempotency_key, f'ai-quotes:{request_id}', fingerprint, operation)
    job = db.get(QuoteAnalysis, saved['id'])
    if job is None:
        raise DomainError('AI_ANALYSIS_NOT_FOUND', 'Разбор КП не найден', 404)
    return analysis_view(job, analysis_files(db, [job.id])[job.id])


@router.post('/quotes', status_code=202)
def queue_quote_inbox(
    db: DB, user: Actor,
    request_id: Annotated[str, Form()],
    supplier_id: Annotated[str, Form()],
    files: Annotated[list[UploadFile], File()],
    idempotency_key: Annotated[str | None, Header()] = None,
) -> dict[str, Any]:
    check_procurement(db, user, request_id)
    require_permission(db, user, 'files.upload')
    if not configured():
        raise DomainError('AI_UNAVAILABLE', 'Разбор КП появится после подключения ИИ‑стенда', 503)
    if not 1 <= len(files) <= MAX_QUOTES:
        raise DomainError('AI_FILE_COUNT', 'Выберите от одного до восьми КП', 422, 'files')
    _supplier(db, user, supplier_id)
    return _store_analysis(db, user, request_id, supplier_id, _read_uploads(db, files), idempotency_key)


@router.post('/requests/{request_id}/quotes', status_code=202)
def queue_quotes(
    request_id: str, db: DB, user: Actor, files: Annotated[list[UploadFile], File()],
    supplier_id: Annotated[str | None, Form()] = None,
    idempotency_key: Annotated[str | None, Header()] = None,
) -> dict[str, Any]:
    check_procurement(db, user, request_id)
    require_permission(db, user, 'files.upload')
    if not configured():
        raise DomainError('AI_UNAVAILABLE', 'Разбор КП появится после подключения ИИ‑стенда', 503)
    if not 1 <= len(files) <= MAX_QUOTES:
        raise DomainError('AI_FILE_COUNT', 'Выберите от одного до восьми КП', 422, 'files')
    chosen = supplier_id or None
    if chosen:
        _supplier(db, user, chosen)
    return _store_analysis(db, user, request_id, chosen, _read_uploads(db, files), idempotency_key)


@router.get('/quotes/{file_id}/preview')
def preview_source(file_id: str, db: DB, user: Actor, page: int = 1):
    """Render verified source bytes without giving the browser active document content."""
    from tempfile import TemporaryDirectory

    from fastapi.responses import Response

    from app.assistant.inference import docx_lines, xlsx_lines
    from app.assistant.ocr import _run, pdf_page_count
    from app.communication.attachments import downloadable

    source = db.scalar(select(FileRecord).join(QuoteAnalysisFile, QuoteAnalysisFile.file_id == FileRecord.id)
                       .join(QuoteAnalysis, QuoteAnalysis.id == QuoteAnalysisFile.analysis_id)
                       .where(FileRecord.id == file_id, QuoteAnalysis.request_id == FileRecord.request_id,
                              FileRecord.classification == 'purchase', QuoteAnalysisFile.status == 'completed'))
    if not source or not source.request_id:
        raise DomainError('AI_SOURCE_NOT_FOUND', 'Исходник недоступен', 404)
    check_procurement(db, user, source.request_id)
    _, data = downloadable(db, user, file_id)
    ext = Path(source.name).suffix.lower()
    headers = {'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff'}
    if ext == '.pdf':
        with TemporaryDirectory() as folder:
            path = Path(folder)/'source.pdf'
            path.write_bytes(data)
            total = pdf_page_count(path)
            if not 1 <= page <= min(12, total):
                raise DomainError('AI_PAGE', 'Нет такой страницы', 404)
            image = _run(['pdftoppm', '-f', str(page), '-l', str(page), '-singlefile',
                          '-scale-to', '2100', '-png', str(path)])
            headers['X-Page-Count'] = str(total)
            return Response(image, media_type='image/png', headers=headers)
    if ext in ('.png', '.jpg', '.jpeg'):
        return Response(data, media_type='image/png' if ext == '.png' else 'image/jpeg', headers=headers)
    if ext in ('.xlsx', '.docx'):
        data = '\n'.join((xlsx_lines if ext == '.xlsx' else docx_lines)(data)).encode()
    return Response(data[:500000], media_type='text/plain', headers=headers)
