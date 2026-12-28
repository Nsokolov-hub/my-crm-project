"""One leased customs import or product check at a time; the HTTP request never waits for search/OCR."""

import logging
from datetime import timedelta
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session, sessionmaker

from app.communication.files import scan_content, verified_content
from app.core.db import SessionLocal, utcnow
from app.core.errors import DomainError
from app.core.models import User
from app.core.service import audit
from app.customs.checks import external_check, local_check
from app.customs.data import evidence, initial_row, parse_file, validate_fields
from app.customs.models import CustomsBatch, CustomsRow
from app.customs.origins import require_access

logger = logging.getLogger('crm.customs')
LEASE = timedelta(minutes=45)
MAX_ATTEMPTS = 3


def owner(db: Session, batch: CustomsBatch) -> User:
    user = db.get(User, batch.owner_id)
    if not user or not user.active:
        raise DomainError('AI_ACCESS_REVOKED', 'Доступ к комплекту отозван.', 403)
    require_access(db, user, batch)
    return user


def claim_import(factory: sessionmaker[Session]) -> tuple[str, int, dict[str, Any]] | None:
    with factory.begin() as db:
        batch = db.scalar(select(CustomsBatch).where(CustomsBatch.import_status.in_(('queued', 'processing')),
            CustomsBatch.import_available_at <= utcnow()).order_by(CustomsBatch.import_available_at, CustomsBatch.id)
            .limit(1).with_for_update(skip_locked=True))
        if batch is None:
            return None
        if batch.import_attempts >= MAX_ATTEMPTS or batch.source_file is None:
            batch.import_status = 'failed'
            batch.import_error = 'Импорт не завершился после нескольких попыток.'
            return batch.id, batch.version, {}
        batch.import_status = 'processing'
        batch.import_attempts += 1
        batch.version += 1
        batch.import_available_at = utcnow() + LEASE
        return batch.id, batch.version, batch.source_file


def import_one(factory: sessionmaker[Session]) -> bool:
    claim = claim_import(factory)
    if claim is None:
        return False
    batch_id, version, raw = claim
    if not raw:
        return True
    failure: DomainError | None = None
    rows: list[dict[str, Any]] = []
    try:
        with factory() as db:
            batch = db.get(CustomsBatch, batch_id)
            if batch is None:
                return True
            owner(db, batch)
        content = verified_content(raw['storage_key'], raw['sha256'], raw['size'])
        try:
            clean = scan_content(content)
        except (OSError, RuntimeError) as exc:
            raise DomainError('CUSTOMS_SCAN', 'Антивирусная проверка временно недоступна.', 503) from exc
        if not clean:
            raise DomainError('CUSTOMS_INFECTED', 'Файл заблокирован антивирусом.', 422)
        rows = parse_file(content, raw['name'])
    except DomainError as exc:
        failure = exc
    except Exception as exc:
        logger.warning('Customs import failed (%s)', type(exc).__name__)
        failure = DomainError('CUSTOMS_IMPORT', 'Не удалось прочитать перечень. Проверьте формат исходного файла.', 422)
    with factory.begin() as db:
        batch = db.scalar(select(CustomsBatch).where(CustomsBatch.id == batch_id).with_for_update())
        if batch is None or batch.version != version or batch.import_status != 'processing':
            return True
        if failure is None:
            try:
                owner(db, batch)
            except DomainError as exc:
                failure = exc
        if failure is None:
            for i, imported in enumerate(rows, 1):
                db.add(CustomsRow(batch_id=batch.id, position=i, **initial_row(imported['fields'], imported['original'])))
            batch.import_status = 'completed'
            batch.import_error = None
            batch.import_available_at = None
            audit(db, None, 'customs_batch', batch.id, 'import_completed', after={'rows': len(rows)})
        elif failure.status >= 500 and batch.import_attempts < MAX_ATTEMPTS:
            batch.import_status = 'queued'
            batch.import_available_at = utcnow() + timedelta(seconds=30 * batch.import_attempts)
            batch.import_error = failure.message[:500]
        else:
            batch.import_status = 'failed'
            batch.import_error = failure.message[:500]
            audit(db, None, 'customs_batch', batch.id, 'import_failed', after={'code': failure.code})
        batch.version += 1
    return True


def claim_check(factory: sessionmaker[Session]) -> tuple[str, str, int] | None:
    with factory.begin() as db:
        row = db.scalar(select(CustomsRow).where(CustomsRow.check_status.in_(('queued', 'processing')),
            CustomsRow.available_at <= utcnow()).order_by(CustomsRow.available_at, CustomsRow.id)
            .limit(1).with_for_update(skip_locked=True))
        if row is None:
            return None
        if row.attempts >= MAX_ATTEMPTS:
            row.check_status = 'failed'
            row.issues = [*row.issues, {'field': 'notes', 'code': 'CHECK_FAILED', 'severity': 'warning',
                                       'message': 'Проверка не завершилась после нескольких попыток.'}]
        else:
            row.check_status = 'processing'
            row.attempts += 1
            row.available_at = utcnow() + LEASE
        row.version += 1
        return row.batch_id, row.id, row.version


def check_one(factory: sessionmaker[Session]) -> bool:
    claim = claim_check(factory)
    if claim is None:
        return False
    batch_id, row_id, version = claim
    try:
        with factory() as db:
            row, batch = db.get(CustomsRow, row_id), db.get(CustomsBatch, batch_id)
            if row is None or batch is None or row.check_status != 'processing' or row.version != version:
                return True
            user = owner(db, batch)
            fields, original, search = row.fields, row.original, row.external_search
            suggestions, extra_issues = local_check(db, user, batch, row)
        sources: list[dict[str, Any]] = []
        if search:
            more, sources, warnings = external_check(fields)
            suggestions.extend(more)
            extra_issues.extend(warnings)
        if not fields.get('description') and (name := fields.get('name_ru') or fields.get('name_en')):
            bits = [f'Наименование по исходным данным: {name}.']
            if fields.get('manufacturer'):
                bits.append(f'Производитель: {fields["manufacturer"]}.')
            if fields.get('article'):
                bits.append(f'Артикул: {fields["article"]}.')
            if fields.get('purity'):
                bits.append(f'Указанная чистота / концентрация: {fields["purity"]}.')
            if fields.get('packaging'):
                bits.append(f'Фасовка: {fields["packaging"]}.')
            suggestions.append({'field': 'description', 'value': ' '.join(bits),
                'source': evidence('Черновик по указанным полям', kind='draft', fields=['description'], scope='product')})
        issues = [*validate_fields(fields, original), *extra_issues]
        failure = None
    except Exception as exc:
        failure = exc
        suggestions, sources, issues = [], [], []
        logger.warning('Customs check failed (%s)', type(exc).__name__)
    with factory.begin() as db:
        batch = db.scalar(select(CustomsBatch).where(CustomsBatch.id == batch_id).with_for_update())
        row = db.scalar(select(CustomsRow).where(CustomsRow.id == row_id).with_for_update())
        if row is None or batch is None or row.check_status != 'processing' or row.version != version:
            return True
        if failure is None:
            try:
                owner(db, batch)
            except DomainError as exc:
                failure = exc
        if failure is None:
            row.check_status = 'completed'
            row.suggestions = suggestions
            row.sources = [*filter(lambda s: s.get('kind') not in ('search', 'reference', 'manufacturer_page'), row.sources), *sources]
            row.issues = issues
            row.available_at = None
        else:
            row.check_status = 'failed'
            row.issues = [*row.issues, {'field': 'notes', 'code': 'CHECK_FAILED', 'severity': 'warning',
                                       'message': 'Проверка не завершена. Повторите после устранения ошибки.'}]
        row.version += 1
        audit(db, None, 'customs_row', row.id, 'customs_check_' + row.check_status,
              after={'batch_id': batch.id, 'suggestions': len(suggestions)})
    return True


def run_one(session_factory: sessionmaker[Session] = SessionLocal) -> bool:
    return import_one(session_factory) or check_one(session_factory)
