from collections import defaultdict
from contextlib import suppress
from hashlib import sha256
from pathlib import Path
from typing import Annotated, Any

from fastapi import APIRouter, File, Form, Header, UploadFile
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.assistant.access import check_procurement
from app.assistant.chat import AssistantChatInput, AssistantChatReply, ask_model, get_chat_context
from app.assistant.data import client_summary, prepare_quote_comparison
from app.assistant.fast_facts import fast_answer
from app.assistant.inference import configured
from app.assistant.models import QuoteAnalysis, QuoteAnalysisFile
from app.communication.attachments import protect_upload_source, register_file, upload_maximum
from app.communication.files import safe_path, upload_name, validate_upload
from app.communication.models import FileRecord
from app.core.db import DB, utcnow
from app.core.errors import DomainError
from app.core.models import User
from app.core.security import Actor, client_predicate, request_predicate, require_permission
from app.core.service import audit, replayable
from app.crm.models import Counterparty, Request

router = APIRouter(prefix='/ai', tags=['assistant'])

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
        'files': [{'id': source.id, 'name': source.name, 'status': row.status, 'error': row.error}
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
    direct = fast_answer(db, user, body)
    if direct is not None:
        db.rollback()
        return direct
    context = get_chat_context(db, user, body)
    # Release the read-only transaction before waiting for the model.
    db.rollback()
    return AssistantChatReply(answer=ask_model(context, body.messages), sources=context.sources)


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
        {**row.result, 'file_id': source.id, 'filename': source.name}
        for row, source in files if row.status == 'completed' and row.result is not None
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
def recent_quotes(db: DB, user: Actor) -> dict[str, Any]:
    require_permission(db, user, 'catalog.read')
    require_permission(db, user, 'finance.purchase.read')
    require_permission(db, user, 'quotes.write')
    visible = select(Request.id).where(request_predicate(db, user, 'quotes.write'))
    rows = db.execute(
        select(QuoteAnalysis, Request.number, Request.title, Counterparty.name)
        .join(Request, Request.id == QuoteAnalysis.request_id)
        .outerjoin(Counterparty, Counterparty.id == QuoteAnalysis.supplier_id)
        .where(QuoteAnalysis.request_id.in_(visible))
        .order_by(QuoteAnalysis.created_at.desc(), QuoteAnalysis.id.desc())
        .limit(30)
    ).all()
    files = analysis_files(db, [job.id for job, *_rest in rows])
    items = []
    for job, number, title, supplier_name in rows:
        view = analysis_view(job, files[job.id])
        view.update({
            'request_id': job.request_id, 'request_number': number, 'request_title': title,
            'supplier_id': job.supplier_id, 'supplier_name': supplier_name,
        })
        items.append(view)
    return {'enabled': configured(), 'items': items}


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
