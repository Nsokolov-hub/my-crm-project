"""Transactional outbox worker. Run: PYTHONPATH=backend python -m app.communication.worker.

The row lock remains held until side effects and completion commit together. A worker crash
rolls the transaction back; PostgreSQL SKIP LOCKED permits multiple worker processes.
"""
import argparse
import json
import logging
import re
import signal
import time
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import BaseModel, Field, ValidationError, field_validator
from sqlalchemy import or_, select
from sqlalchemy.orm import Session

from app.communication.access import check_chat
from app.communication.files import scan_content, verified_content
from app.communication.models import FileRecord
from app.core.config import settings
from app.core.db import SessionLocal, utcnow
from app.core.errors import DomainError
from app.core.events import publish
from app.core.logs import configure_logging
from app.core.models import AppSetting, OutboxEvent, User
from app.core.security import users_with_permission
from app.core.service import advisory, audit, notify
from app.crm.models import ImportBatch, Task

logger = logging.getLogger('crm.worker')
# Transient failures (scanner, mail server, storage, database) are retried with exponential backoff
# for about five hours, so a restart of ClamAV or SMTP does not turn jobs into permanent failures.
MAX_ATTEMPTS = 12
RETRY_BASE_DELAY = timedelta(seconds=30)
RETRY_MAX_DELAY = timedelta(hours=1)
# Deterministic business rejections do not change on retry; they fail at once for quick feedback.
# A version conflict (409) may resolve itself and is retried like a transient failure.
PERMANENT_STATUSES = frozenset({400, 401, 403, 404, 410, 422})
# Tasks are checked for reminders in batches of this size, with one query for the existing ones.
REMINDER_BATCH = 250


def safe_job_error(value: str | None) -> str:
    """Expose stable error codes, never exception text, paths, or legacy diagnostics."""
    return value if value and re.fullmatch(r'[A-Z][A-Z0-9_]{0,79}', value) else 'JOB_EXECUTION_FAILED'


def retry_delay(attempt: int) -> timedelta:
    return min(RETRY_MAX_DELAY, RETRY_BASE_DELAY * 2 ** (attempt - 1))


def is_permanent(exc: Exception) -> bool:
    return isinstance(exc, DomainError) and exc.status in PERMANENT_STATUSES


def aware(value: datetime) -> datetime:
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value


class ReminderPolicy(BaseModel):
    enabled: bool = True
    timezone: str = settings.company_timezone
    lead_working_days: int = Field(default=1, ge=0, le=30)
    lead_minutes: int | None = Field(default=None, ge=0, le=60 * 24 * 30)
    working_days: list[int] = Field(default_factory=lambda: [0, 1, 2, 3, 4], min_length=1, max_length=7)
    holidays: list[date] = Field(default_factory=list, max_length=1000)

    @field_validator('working_days')
    @classmethod
    def weekdays(cls, value: list[int]) -> list[int]:
        if len(set(value)) != len(value) or any(day < 0 or day > 6 for day in value):
            raise ValueError('Рабочие дни: уникальные числа от 0 (понедельник) до 6')
        return value

    @field_validator('timezone')
    @classmethod
    def valid_zone(cls, value: str) -> str:
        try:
            ZoneInfo(value)
        except ZoneInfoNotFoundError:
            raise ValueError('Неизвестный часовой пояс IANA') from None
        return value


def reminder_at(due_at: datetime, policy: ReminderPolicy) -> datetime:
    if policy.lead_minutes is not None:
        return aware(due_at) - timedelta(minutes=policy.lead_minutes)
    local = aware(due_at).astimezone(ZoneInfo(policy.timezone))
    remaining = policy.lead_working_days
    while remaining:
        local -= timedelta(days=1)
        if local.weekday() in policy.working_days and local.date() not in policy.holidays:
            remaining -= 1
    return local.astimezone(timezone.utc)


def reminder_horizon(now: datetime, policy: ReminderPolicy) -> datetime:
    """Latest due time whose reminder may have come by `now`; the scan skips later tasks in SQL."""
    if policy.lead_minutes is not None:
        return (now + timedelta(minutes=policy.lead_minutes)).astimezone(timezone.utc)
    zone = ZoneInfo(policy.timezone)
    day = now.astimezone(zone).date()
    remaining = policy.lead_working_days
    while remaining:
        day += timedelta(days=1)
        if day.weekday() in policy.working_days and day not in policy.holidays:
            remaining -= 1
    # reminder_at() keeps the time of day and steps back whole days, so the reminder of a task
    # due after this day falls on tomorrow at the earliest.
    return datetime.combine(day + timedelta(days=1), datetime.min.time(), zone).astimezone(timezone.utc)


def schedule_reminders(db: Session, now: datetime | None = None) -> int:
    now = aware(now or utcnow())
    setting = db.scalar(select(AppSetting).where(AppSetting.key == 'task_reminders', AppSetting.status == 'published'))
    try:
        policy = ReminderPolicy.model_validate(setting.value if setting else {})
    except ValidationError:
        raise DomainError('REMINDER_SETTINGS_INVALID', 'Проверьте настройки рабочего календаря и напоминаний', 422) from None
    if not policy.enabled:
        return 0
    created = 0
    # Only tasks that may need a reminder are read, in batches; each batch looks up its existing
    # reminders with one query, so overdue tasks do not cost two queries a minute each.
    tasks = db.scalars(select(Task).where(Task.status.in_(['assigned', 'in_progress']),
                                          Task.due_at <= reminder_horizon(now, policy))
                       .order_by(Task.due_at, Task.id).execution_options(yield_per=REMINDER_BATCH))
    for batch in tasks.partitions():
        due = []
        for task in batch:
            due_at = aware(task.due_at)
            if due_at <= now:
                stage = 'overdue'
            elif reminder_at(due_at, policy) <= now:
                stage = 'approaching'
            else:
                continue
            stamp = due_at.astimezone(timezone.utc).isoformat()
            due.append((f'task-reminder:{task.id}:{task.assignee_id}:{stamp}:{stage}', task, stamp, stage))
        queued = set(db.scalars(select(OutboxEvent.event_key)
                                .where(OutboxEvent.event_key.in_([key for key, *_ in due])))) if due else set()
        for key, task, stamp, stage in due:
            if key in queued:
                continue
            advisory(db, key)
            # Another worker may have queued it after the batch lookup.
            if db.scalar(select(OutboxEvent.id).where(OutboxEvent.event_key == key)):
                continue
            db.add(OutboxEvent(event_key=key, kind='task.reminder', payload={
                'task_id': task.id, 'user_id': task.assignee_id, 'due_at': stamp, 'stage': stage}))
            db.flush()
            created += 1
    return created


def dispatch(db: Session, event: OutboxEvent) -> None:
    payload = event.payload
    if event.kind == 'web.push':
        from app.communication.web_push import deliver_push
        result = deliver_push(db, event)
        logger.info(json.dumps({'event': 'web_push_result', 'eventId': event.id, 'result': result}))
        return
    if event.kind == 'supplier.mail':
        from app.business.worker import send_mail
        send_mail(db, event)
        return
    if event.kind == 'proposal.mail':
        from app.commerce.proposal_mail import deliver_proposal_email
        deliver_proposal_email(db, event)
        return
    if event.kind == 'file.scan':
        row = db.scalar(select(FileRecord).where(FileRecord.id == payload['file_id']).with_for_update())
        if row is None:
            raise DomainError('FILE_NOT_FOUND', 'Файл задания не найден', 404)
        if row.status in ('clean', 'infected'):
            return
        data = verified_content(row.storage_key, row.sha256, row.size)
        clean = scan_content(data)
        row.status = 'clean' if clean else 'infected'
        row.scan_result = 'clean' if clean else 'malware_detected'
        row.scanned_at = utcnow()
        row.version += 1
        audit(db, None, 'file', row.id, 'scan_completed', after={'status': row.status, 'sha256': row.sha256})
        # A clean file is a system notice; a blocked one asks for work (file-blocked is not a system kind).
        notify(db, row.author_id, f'file-verdict:{row.id}' if clean else f'file-blocked:{row.id}',
               'Файл проверен и доступен' if clean else 'Вложение заблокировано антивирусом', 'file', row.id)
        publish(db, 'file', [row.author_id], file=row.id)
        return
    if event.kind == 'notification':
        user = db.get(User, payload['user_id'])
        if user is None or not user.active:
            return
        if payload['entity_type'] == 'chat':
            try:
                check_chat(db, user, payload['entity_id'])
            except DomainError as exc:
                if exc.status in (403, 404):
                    return
                raise
        notify(db, user.id, event.event_key, payload['title'], payload['entity_type'], payload['entity_id'])
        return
    if event.kind == 'task.reminder':
        task = db.get(Task, payload['task_id'])
        user = db.get(User, payload['user_id'])
        if (task is None or user is None or not user.active or task.assignee_id != user.id
                or task.status not in ('assigned', 'in_progress')
                or aware(task.due_at).astimezone(timezone.utc).isoformat() != payload['due_at']):
            return
        notify(db, user.id, event.event_key, 'Задача просрочена' if payload['stage'] == 'overdue'
               else 'Приближается срок задачи', 'task', task.id)
        return
    if event.kind == 'import.confirm':
        from app.crm.imports import process_import
        process_import(db, payload)
        return
    if event.kind == 'analytics.procurement_report':
        from app.analytics.procurement import perform_scheduled
        perform_scheduled(db, event)
        return
    if event.kind == 'site.event':
        # Flow F2: a signed event to the site (app.integrations.site_events).
        from app.integrations.site_events import deliver
        deliver(db, event)
        return
    raise DomainError('OUTBOX_KIND_UNKNOWN', 'Для фонового события не зарегистрирован обработчик', 422)


def process_events(db: Session, limit: int = 25, now: datetime | None = None) -> dict[str, int]:
    """Process a bounded batch within the caller's transaction; caller commits or rolls back."""
    now = aware(now or utcnow())
    counts = {'succeeded': 0, 'retried': 0, 'failed': 0}
    # Events waiting for their next attempt are not selected, so they cannot hold back newer ones.
    events = db.scalars(select(OutboxEvent).where(
        OutboxEvent.status == 'pending',
        or_(OutboxEvent.next_attempt_at.is_(None), OutboxEvent.next_attempt_at <= now),
    ).order_by(OutboxEvent.created_at, OutboxEvent.id).limit(limit).with_for_update(skip_locked=True)).all()
    for event in events:
        event.attempts += 1
        event.version += 1
        event.started_at = now
        event.status = 'running'
        event.progress = 10
        try:
            # Handler writes disappear if it fails, while the attempt and error remain observable.
            with db.begin_nested():
                dispatch(db, event)
                db.flush()
            event.status = 'succeeded'
            event.progress = 100
            event.error = None
            event.finished_at = now
            event.next_attempt_at = None
            counts['succeeded'] += 1
        except Exception as exc:
            event.error = safe_job_error(exc.code if isinstance(exc, DomainError) else None)
            final = is_permanent(exc) or event.attempts >= MAX_ATTEMPTS
            event.status = 'failed' if final else 'pending'
            event.progress = 0
            event.finished_at = now if final else None
            event.next_attempt_at = None if final else now + retry_delay(event.attempts)
            counts['failed' if final else 'retried'] += 1
            logger.warning(json.dumps({'event': 'outbox_failed', 'eventId': event.id, 'kind': event.kind,
                                       'attempts': event.attempts, 'error': event.error, 'final': final}))
            if final:
                if event.kind == 'file.scan':
                    row = db.scalar(select(FileRecord).where(FileRecord.id == event.payload.get('file_id'))
                                    .with_for_update().execution_options(populate_existing=True))
                    if row is not None and row.status not in ('clean', 'infected'):
                        row.status = 'scan_failed'
                        row.scan_result = 'scanner_unavailable'
                        row.scanned_at = None
                        row.version += 1
                        audit(db, None, 'file', row.id, 'scan_failed', after={'status': row.status})
                elif event.kind == "supplier.mail":
                    from app.business.models import SupplierMail
                    mail = db.get(SupplierMail, event.payload.get("mail_id"))
                    if mail:
                        mail.status = "failed"
                        mail.version += 1
                        notify(db, mail.author_id, f"supplier-mail-failed:{mail.id}", "Не удалось отправить запрос поставщику", "request", mail.request_id)
                elif event.kind == "proposal.mail":
                    from app.commerce.proposal_mail import notify_proposal_email_failure
                    notify_proposal_email_failure(db, event)
                elif event.kind == 'import.confirm':
                    batch = db.scalar(select(ImportBatch).where(ImportBatch.id == event.payload.get('batch_id'))
                                      .with_for_update().execution_options(populate_existing=True))
                    if batch is not None and batch.status != 'completed':
                        batch.status = 'failed'
                        batch.summary = {**batch.summary, 'error': event.error}
                        batch.version += 1
                        audit(db, None, 'import', batch.id, 'failed', after={'status': batch.status,
                                                                          'error': event.error})
                audit(db, None, 'job', event.id, 'failed', after={'kind': event.kind, 'status': event.status,
                                                               'attempts': event.attempts, 'error': event.error})
                # No payload, filenames, amounts, or technical exception messages in alerts.
                for target in users_with_permission(db, 'admin.settings'):
                    notify(db, target.id, f'job-failed:{event.id}:{event.version}',
                           'Фоновая операция требует внимания', 'job', event.id)
    db.flush()
    return counts


def run_once(*, reminders: bool = True, limit: int = 25) -> dict[str, int]:
    if reminders:
        from app.communication.call_routes import maintain_chat_calls
        with SessionLocal.begin() as db:
            maintain_chat_calls(db)
        with SessionLocal.begin() as db:
            schedule_reminders(db)
            from app.business.worker import reminders as business_reminders
            business_reminders(db)
    with SessionLocal.begin() as db:
        return process_events(db, limit=limit)


def main() -> None:
    # Populate all referenced ORM tables before worker queries are compiled.
    import app.models  # noqa: F401
    parser = argparse.ArgumentParser(description='Обработка очереди CRM и напоминаний')
    parser.add_argument('--once', action='store_true')
    parser.add_argument('--interval', type=float, default=2.0)
    args = parser.parse_args()
    configure_logging()

    running = True

    def _sig_handler(signum, _frame):
        nonlocal running
        logger.info(json.dumps({'event': 'worker_stopping', 'signal': signum}))
        running = False

    signal.signal(signal.SIGTERM, _sig_handler)
    signal.signal(signal.SIGINT, _sig_handler)

    last_reminder = 0.0
    while running:
        try:
            remind = time.monotonic() - last_reminder >= 60
            counts = run_once(reminders=remind)
            if remind:
                last_reminder = time.monotonic()
            if any(counts.values()):
                logger.info(json.dumps({'event': 'outbox_batch', **counts}))
        except Exception:
            logger.exception(json.dumps({'event': 'worker_iteration_failed'}))
            if args.once:
                raise
        if args.once:
            break

        sleep_until = time.monotonic() + max(0.2, min(args.interval, 30))
        while running and time.monotonic() < sleep_until:
            time.sleep(0.1)

    logger.info(json.dumps({'event': 'worker_stopped'}))


if __name__ == '__main__':
    main()
