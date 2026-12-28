"""One supplier offer at a time, independently of mail, antivirus and CRM requests."""

import logging
import signal
from datetime import timedelta
from threading import Event, Thread
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session, sessionmaker

import app.models  # noqa: F401
from app.assistant.access import check_procurement, require_assistant
from app.assistant.inference import configured, extract_offer
from app.assistant.models import QuoteAnalysis, QuoteAnalysisFile
from app.communication.files import verified_content
from app.communication.models import FileRecord
from app.core.db import SessionLocal, utcnow
from app.core.errors import DomainError
from app.core.logs import configure_logging
from app.core.models import User
from app.core.service import audit

logger = logging.getLogger('crm.assistant')
MAX_ATTEMPTS = 3
# Allow for 12 inference calls and local text extraction or OCR on up to 12 pages.
PROCESSING_LEASE = timedelta(minutes=80)


def claim(session_factory: sessionmaker[Session]) -> tuple[str, int, str, str] | None:
    with session_factory.begin() as db:
        now = utcnow()
        record = db.execute(
            select(QuoteAnalysisFile, QuoteAnalysis, FileRecord)
            .join(QuoteAnalysis, QuoteAnalysis.id == QuoteAnalysisFile.analysis_id)
            .join(FileRecord, FileRecord.id == QuoteAnalysisFile.file_id)
            .where(QuoteAnalysisFile.status.in_(('queued', 'processing')),
                   QuoteAnalysisFile.available_at <= now, FileRecord.status != 'quarantined')
            .order_by(QuoteAnalysisFile.available_at, QuoteAnalysisFile.id)
            .limit(1).with_for_update(of=QuoteAnalysisFile, skip_locked=True)
        ).one_or_none()
        if record is None:
            return None
        row, job, source = record
        if row.attempts >= MAX_ATTEMPTS or source.status != 'clean':
            row.status = 'failed'
            row.error = ('Файл заблокирован или не прошёл антивирусную проверку' if source.status != 'clean'
                         else 'Разбор не завершился после нескольких попыток')
            audit(db, None, 'request', job.request_id, 'ai_quote_failed', after={'analysis_id': job.id})
            return row.id, row.version, '', ''
        row.attempts += 1
        row.version += 1
        row.status = 'processing'
        row.available_at = now + PROCESSING_LEASE
        return row.id, row.version, job.id, source.id


def read_source(session_factory: sessionmaker[Session], job_id: str, file_id: str) -> tuple[bytes, str]:
    with session_factory() as db:
        job = db.get(QuoteAnalysis, job_id)
        source = db.get(FileRecord, file_id)
        if job is None or source is None or source.request_id != job.request_id or source.classification != 'purchase':
            raise DomainError('AI_SOURCE_MISSING', 'Исходный файл КП недоступен', 404)
        user = db.get(User, job.author_id)
        if user is None or not user.active:
            raise DomainError('AI_ACCESS_REVOKED', 'Доступ к закупке отозван', 403)
        require_assistant(user)
        check_procurement(db, user, job.request_id)
        if source.status != 'clean':
            raise DomainError('AI_SOURCE_UNSAFE', 'Файл не прошёл антивирусную проверку', 422)
        return verified_content(source.storage_key, source.sha256, source.size), source.name


def finish(
    session_factory: sessionmaker[Session], file_id: str, version: int,
    result: dict[str, Any] | None = None, failure: DomainError | None = None,
) -> None:
    with session_factory.begin() as db:
        row = db.scalar(select(QuoteAnalysisFile).where(QuoteAnalysisFile.id == file_id).with_for_update())
        if row is None or row.version != version or row.status != 'processing':
            return
        if failure is None:
            row.status = 'completed'
            row.result = result
            row.error = None
        elif failure.status >= 500 and row.attempts < MAX_ATTEMPTS:
            row.status = 'queued'
            row.available_at = utcnow() + timedelta(seconds=30 * row.attempts)
            row.error = None
        else:
            row.status = 'failed'
            row.error = failure.message[:320]
        if row.status in ('completed', 'failed'):
            job = db.get(QuoteAnalysis, row.analysis_id)
            if job is not None:
                audit(db, None, 'request', job.request_id, f'ai_quote_{row.status}',
                      after={'analysis_id': job.id, 'file_id': row.file_id})


def run_one(session_factory: sessionmaker[Session] = SessionLocal) -> bool:
    taken = claim(session_factory)
    if taken is None:
        return False
    row_id, version, job_id, file_id = taken
    if not job_id:
        return True
    try:
        data, filename = read_source(session_factory, job_id, file_id)
        result = extract_offer(data, filename)
    except DomainError as exc:
        finish(session_factory, row_id, version, failure=exc)
    except Exception as exc:
        # Source errors may mention a private path or a document field. Persist only a safe message.
        logger.warning('Quote extraction failed (%s)', type(exc).__name__)
        finish(session_factory, row_id, version, failure=DomainError(
            'AI_DOCUMENT_ERROR', 'Не удалось прочитать файл КП. Проверьте вложение', 422))
    else:
        finish(session_factory, row_id, version, result=result)
    return True


def main() -> None:
    configure_logging()
    stop = Event()

    def request_stop(*_: object) -> None:
        stop.set()

    for event in (signal.SIGINT, signal.SIGTERM):
        signal.signal(event, request_stop)
    from app.assistant.documents import run_one as run_document
    from app.customs.worker import run_one as run_customs

    def loop(jobs):
        while not stop.is_set():
            worked = False
            for job in jobs:
                if stop.is_set():
                    break
                try:
                    worked = job() or worked
                except Exception as exc:
                    logger.warning('Assistant queue unavailable (%s)', type(exc).__name__)
            if not worked:
                stop.wait(3)

    # Local OCR and public customs lookups can proceed even without the model.
    # Keep one quote inference worker and one bounded local/background lane.
    background = Thread(target=loop, args=([run_document, run_customs],), name='assistant-documents')
    background.start()
    try:
        loop([lambda: configured() and run_one()])
    finally:
        stop.set()
        background.join()


if __name__ == '__main__':
    main()
