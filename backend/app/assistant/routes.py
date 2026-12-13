from collections import defaultdict
from contextlib import suppress
from hashlib import sha256
from pathlib import Path
from typing import Annotated, Any

from fastapi import APIRouter, File, Header, UploadFile
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.assistant.access import check_procurement
from app.assistant.chat import AssistantChatInput, AssistantChatReply, ask_model, get_chat_context
from app.assistant.data import client_summary, prepare_quote_comparison
from app.assistant.inference import configured
from app.assistant.models import QuoteAnalysis, QuoteAnalysisFile
from app.communication.attachments import protect_upload_source, register_file, upload_maximum
from app.communication.files import safe_path, upload_name, validate_upload
from app.communication.models import FileRecord
from app.core.db import DB, utcnow
from app.core.errors import DomainError
from app.core.security import Actor, require_permission
from app.core.service import audit, replayable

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
        response['result'] = prepare_quote_comparison(db, user, request_id, completed)
    return response


@router.post('/requests/{request_id}/quotes', status_code=202)
def queue_quotes(
    request_id: str, db: DB, user: Actor, files: Annotated[list[UploadFile], File()],
    idempotency_key: Annotated[str | None, Header()] = None,
) -> dict[str, Any]:
    check_procurement(db, user, request_id)
    require_permission(db, user, 'files.upload')
    if not configured():
        raise DomainError('AI_UNAVAILABLE', 'Разбор КП появится после подключения ИИ‑стенда', 503)
    if not 1 <= len(files) <= MAX_QUOTES:
        raise DomainError('AI_FILE_COUNT', 'Выберите от одного до восьми КП', 422, 'files')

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

    def operation() -> dict[str, Any]:
        for digest in sorted(digest for _, _, _, digest in uploads):
            protect_upload_source(db, digest, 'purchase', 'request_id', request_id)
        job = QuoteAnalysis(request_id=request_id, author_id=user.id)
        db.add(job)
        db.flush()
        created: list[tuple[QuoteAnalysisFile, FileRecord]] = []
        try:
            for name, media_type, content, _ in uploads:
                source = register_file(db, user, name, media_type, content, 'purchase', request_id=request_id)
                queued = QuoteAnalysisFile(analysis_id=job.id, file_id=source.id, available_at=utcnow())
                created.append((queued, source))
                db.add(queued)
            db.flush()
            audit(db, user, 'request', request_id, 'ai_quotes_queued',
                  after={'analysis_id': job.id, 'file_count': len(created)})
        except Exception:
            for _, source in created:
                with suppress(OSError):
                    safe_path(source.storage_key).unlink(missing_ok=True)
            raise
        return {'id': job.id}

    saved = replayable(db, user, idempotency_key, f'ai-quotes:{request_id}',
                       [{'name': name, 'sha256': digest} for name, _, _, digest in uploads], operation)
    job = db.get(QuoteAnalysis, saved['id'])
    if job is None:
        raise DomainError('AI_ANALYSIS_NOT_FOUND', 'Разбор КП не найден', 404)
    return analysis_view(job, analysis_files(db, [job.id])[job.id])
