"""Spam and unresponsive-contact blacklist («Чёрный список») for site requests and counterparties.

Blocks repeat spam bots (rotating names, random emails, virtual phones, and «пишите в WhatsApp» comments)
from notifying employees or cluttering the «Новые» queue, while keeping a full audit trail and one-click
unblocking if an entry was added by mistake.
"""

import re
from typing import Any, Literal

from fastapi import APIRouter, Header, Query
from pydantic import Field
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from app.core.db import DB, utcnow
from app.core.errors import DomainError
from app.core.models import User
from app.core.schemas import Input
from app.core.security import Actor, can, require_permission
from app.core.service import advisory, audit, check_version, idem, lock, plain, prefetch
from app.crm.models import Counterparty, Task
from app.integrations.models import BLACKLIST_KINDS, BlacklistEntry, SiteRequest

router = APIRouter(tags=['Заявки с сайта'])

BlacklistKind = Literal['email', 'phone', 'contact_name', 'company', 'inn', 'phrase']

BLACKLIST_KIND_LABELS: dict[str, str] = {
    'email': 'Почта / домен',
    'phone': 'Телефон',
    'contact_name': 'Контакт (ФИО)',
    'company': 'Компания',
    'inn': 'ИНН',
    'phrase': 'Стоп-фраза',
}

OPEN_TASK_STATUSES = ('assigned', 'in_progress')
PHONE_PATTERN = re.compile(r'\+?\d[\d\s().\-]{6,18}\d')


def collapse_text(value: str | None) -> str:
    if not value:
        return ''
    return ' '.join(value.strip().casefold().replace('ё', 'е').split())


def normalize_phone_digits(value: str | None) -> str:
    if not value:
        return ''
    digits = re.sub(r'\D', '', value)
    if len(digits) == 11 and digits.startswith('8'):
        digits = '7' + digits[1:]
    return digits if 7 <= len(digits) <= 15 else ''


def extract_phones(*texts: str | None) -> set[str]:
    found: set[str] = set()
    for text in texts:
        if not text:
            continue
        direct = normalize_phone_digits(text)
        if direct:
            found.add(direct)
        for part in re.split(r'[,;/\n]+', text):
            candidate = normalize_phone_digits(part)
            if candidate:
                found.add(candidate)
        for match in PHONE_PATTERN.findall(text):
            candidate = normalize_phone_digits(match)
            if candidate:
                found.add(candidate)
    return found


def normalize_blacklist_value(kind: str, raw: str) -> tuple[str, str]:
    if kind not in BLACKLIST_KINDS:
        raise DomainError('BLACKLIST_KIND_INVALID', 'Неизвестный тип правила чёрного списка', 422, 'kind')
    cleaned = ' '.join((raw or '').strip().split())
    if not cleaned:
        raise DomainError('BLACKLIST_VALUE_REQUIRED', 'Укажите значение для блокировки', 422, 'value')
    if kind == 'email':
        lowered = cleaned.casefold()
        if lowered.startswith('@'):
            if not re.fullmatch(r'@[a-z0-9.-]+\.[a-z]{2,}', lowered):
                raise DomainError('BLACKLIST_EMAIL_INVALID', 'Укажите e-mail или домен вида @example.ru', 422, 'value')
            return lowered, lowered
        if not re.fullmatch(r'[^\s@]+@[^\s@]+\.[^\s@]+', lowered):
            raise DomainError('BLACKLIST_EMAIL_INVALID', 'Укажите корректный e-mail или домен @example.ru', 422, 'value')
        return cleaned, lowered
    if kind == 'phone':
        digits = normalize_phone_digits(cleaned)
        if not digits:
            raise DomainError('BLACKLIST_PHONE_INVALID', 'Укажите телефон (от 7 до 15 цифр)', 422, 'value')
        return cleaned, digits
    if kind == 'inn':
        digits = re.sub(r'\D', '', cleaned)
        if len(digits) not in (10, 12):
            raise DomainError('BLACKLIST_INN_INVALID', 'ИНН должен содержать 10 или 12 цифр', 422, 'value')
        return digits, digits
    if kind == 'phrase':
        norm = collapse_text(cleaned)
        if len(norm) < 4:
            raise DomainError(
                'BLACKLIST_PHRASE_TOO_SHORT',
                'Стоп-фраза должна содержать не менее 4 символов',
                422,
                'value',
            )
        return cleaned, norm
    norm = collapse_text(cleaned)
    if len(norm) < 2:
        raise DomainError('BLACKLIST_VALUE_TOO_SHORT', 'Значение слишком короткое для блокировки', 422, 'value')
    return cleaned, norm


def _is_trusted_working_inn(db: Session, inn: str | None) -> bool:
    digits = re.sub(r'\D', '', inn or '')
    if len(digits) not in (10, 12):
        return False
    found = db.scalar(
        select(Counterparty.id)
        .where(
            Counterparty.tax_id == digits,
            Counterparty.archived.is_(False),
            Counterparty.blacklisted.is_(False),
            Counterparty.client_base == 'working',
        )
        .limit(1)
    )
    return found is not None


def match_customer_entries(
    db: Session,
    *,
    email: str | None = None,
    phone: str | None = None,
    customer_name: str | None = None,
    company: str | None = None,
    inn: str | None = None,
    comment: str | None = None,
    active_entries: list[BlacklistEntry] | None = None,
) -> list[BlacklistEntry]:
    entries = (
        active_entries
        if active_entries is not None
        else list(
            db.scalars(
                select(BlacklistEntry)
                .where(BlacklistEntry.active.is_(True))
                .order_by(BlacklistEntry.created_at, BlacklistEntry.id)
            )
        )
    )
    if not entries:
        return []
    norm_email = (email or '').strip().casefold()
    email_domain = '@' + norm_email.split('@', 1)[1] if '@' in norm_email else ''
    phones = extract_phones(phone, comment)
    norm_name = collapse_text(customer_name)
    norm_company = collapse_text(company)
    norm_inn = re.sub(r'\D', '', inn or '')
    haystack = '\n'.join(part for part in (collapse_text(comment), norm_name, norm_company) if part)
    trusted_inn = _is_trusted_working_inn(db, norm_inn)

    matched: list[BlacklistEntry] = []
    for entry in entries:
        target = entry.normalized_value
        if entry.kind == 'email' and norm_email:
            if target == norm_email or (target.startswith('@') and target == email_domain):
                matched.append(entry)
        elif entry.kind == 'phone' and target in phones:
            matched.append(entry)
        elif entry.kind == 'inn' and norm_inn and target == norm_inn:
            matched.append(entry)
        elif entry.kind == 'contact_name' and not trusted_inn and norm_name and target == norm_name:
            matched.append(entry)
        elif entry.kind == 'company' and not trusted_inn and norm_company and target == norm_company:
            matched.append(entry)
        elif entry.kind == 'phrase' and not trusted_inn and haystack and target in haystack:
            matched.append(entry)
    return matched


def format_blacklist_reject_reason(entry: BlacklistEntry) -> str:
    label = BLACKLIST_KIND_LABELS.get(entry.kind, entry.kind)
    return f'Чёрный список ({label} «{entry.value}»): {entry.reason}'


def upsert_blacklist_entry(
    db: Session,
    user: User,
    *,
    kind: str,
    value: str,
    reason: str,
    source_site_request_id: str | None = None,
    source_counterparty_id: str | None = None,
) -> BlacklistEntry:
    display_value, normalized = normalize_blacklist_value(kind, value)
    advisory(db, f'blacklist:{kind}:{normalized}')
    existing = db.scalar(
        select(BlacklistEntry)
        .where(BlacklistEntry.kind == kind, BlacklistEntry.normalized_value == normalized)
        .order_by(BlacklistEntry.active.desc(), BlacklistEntry.created_at.desc())
        .limit(1)
    )
    clean_reason = reason.strip()
    if existing is not None:
        if existing.active:
            if clean_reason and existing.reason != clean_reason:
                before = {'reason': existing.reason}
                existing.reason = clean_reason
                existing.version += 1
                audit(db, user, 'blacklist_entry', existing.id, 'updated', before, {'reason': clean_reason}, clean_reason)
            return existing
        before_state: dict[str, Any] = {'active': False, 'reason': existing.reason}
        existing.active = True
        existing.value = display_value
        existing.reason = clean_reason
        existing.author_id = user.id
        existing.removed_at = None
        existing.removed_by_id = None
        existing.remove_reason = None
        if source_site_request_id:
            existing.source_site_request_id = source_site_request_id
        if source_counterparty_id:
            existing.source_counterparty_id = source_counterparty_id
        existing.version += 1
        db.flush()
        audit(db, user, 'blacklist_entry', existing.id, 'reactivated', before_state, {'active': True}, clean_reason)
        return existing

    entry = BlacklistEntry(
        kind=kind,
        value=display_value,
        normalized_value=normalized,
        reason=clean_reason,
        active=True,
        author_id=user.id,
        source_site_request_id=source_site_request_id,
        source_counterparty_id=source_counterparty_id,
    )
    db.add(entry)
    db.flush()
    audit(
        db,
        user,
        'blacklist_entry',
        entry.id,
        'created',
        after={'kind': kind, 'value': display_value, 'reason': clean_reason},
        reason=clean_reason,
    )
    return entry


def _close_site_request_tasks(db: Session, site_request_id: str, result: str) -> None:
    for task in db.scalars(
        select(Task).where(
            Task.entity_type == 'site_request',
            Task.entity_id == site_request_id,
            Task.status.in_(OPEN_TASK_STATUSES),
        )
    ):
        task.status = 'cancelled'
        task.result = result
        task.completed_at = utcnow()
        task.version += 1


def reject_matching_open_site_requests(
    db: Session,
    user: User,
    entries: list[BlacklistEntry],
    *,
    exclude_id: str | None = None,
) -> int:
    if not entries:
        return 0
    open_rows = list(
        db.scalars(
            select(SiteRequest)
            .where(SiteRequest.status.in_(('new', 'in_work')))
            .order_by(SiteRequest.created_at)
        )
    )
    rejected_count = 0
    now = utcnow()
    for candidate in open_rows:
        if exclude_id and candidate.id == exclude_id:
            continue
        hits = match_customer_entries(
            db,
            email=candidate.email,
            phone=candidate.phone,
            customer_name=candidate.customer_name,
            company=candidate.company,
            inn=candidate.inn,
            comment=candidate.comment,
            active_entries=entries,
        )
        if not hits:
            continue
        locked = lock(db, SiteRequest, candidate.id)
        if locked.status in ('converted', 'rejected'):
            continue
        matched = hits[0]
        before = {'status': locked.status, 'blacklisted': locked.blacklisted}
        reason_text = format_blacklist_reject_reason(matched)
        locked.status = 'rejected'
        locked.blacklisted = True
        locked.reject_reason = reason_text
        locked.rejected_at = now
        locked.version += 1
        for hit_entry in hits:
            hit_entry.hits_count += 1
            hit_entry.last_hit_at = now
        _close_site_request_tasks(db, locked.id, f'Заявка с сайта отклонена: {reason_text}')
        audit(
            db,
            user,
            'site_request',
            locked.id,
            'rejected_blacklist',
            before,
            {'status': 'rejected', 'blacklisted': True},
            reason_text,
        )
        rejected_count += 1
    db.flush()
    return rejected_count


def entry_view(
    row: BlacklistEntry,
    authors: dict[str, User],
    site_requests: dict[str, SiteRequest],
    counterparties: dict[str, Counterparty],
) -> dict[str, Any]:
    author = authors.get(row.author_id)
    remover = authors.get(row.removed_by_id or '')
    source_sr = site_requests.get(row.source_site_request_id or '')
    source_cp = counterparties.get(row.source_counterparty_id or '')
    return {
        'id': row.id,
        'kind': row.kind,
        'kind_label': BLACKLIST_KIND_LABELS.get(row.kind, row.kind),
        'value': row.value,
        'normalized_value': row.normalized_value,
        'reason': row.reason,
        'active': row.active,
        'hits_count': row.hits_count,
        'last_hit_at': plain(row.last_hit_at),
        'created_at': plain(row.created_at),
        'author_id': row.author_id,
        'author_name': author.name if author else None,
        'source_site_request_id': row.source_site_request_id,
        'source_site_request_number': source_sr.number if source_sr else None,
        'source_counterparty_id': row.source_counterparty_id,
        'source_counterparty_name': source_cp.name if source_cp else None,
        'removed_at': plain(row.removed_at),
        'removed_by_name': remover.name if remover else None,
        'remove_reason': row.remove_reason,
        'version': row.version,
    }


def _require_blacklist_read(db: Session, user: User) -> None:
    if not (can(db, user, 'site_requests.read') or can(db, user, 'clients.read')):
        require_permission(db, user, 'site_requests.read')


def _require_blacklist_write(db: Session, user: User) -> None:
    if not (can(db, user, 'site_requests.write') or can(db, user, 'clients.write')):
        require_permission(db, user, 'site_requests.write')


class BlacklistCreateInput(Input):
    kind: BlacklistKind
    value: str = Field(min_length=1, max_length=254)
    reason: str = Field(min_length=3, max_length=2000)
    reject_open_requests: bool = True
    idempotency_key: str | None = Field(default=None, min_length=8, max_length=128)


class BlacklistRemoveInput(Input):
    version: int = Field(ge=1)
    reason: str | None = Field(default=None, max_length=2000)
    idempotency_key: str | None = Field(default=None, min_length=8, max_length=128)


class SiteRequestBlacklistInput(Input):
    version: int = Field(ge=1)
    block_email: bool = True
    block_phone: bool = True
    block_name: bool = False
    block_company: bool = False
    block_inn: bool = False
    phrase: str | None = Field(default=None, max_length=254)
    reason: str = Field(min_length=3, max_length=2000)
    reject_matching_open: bool = True
    idempotency_key: str | None = Field(default=None, min_length=8, max_length=128)


class SiteRequestUnblacklistInput(Input):
    version: int = Field(ge=1)
    reopen: bool = False
    reason: str | None = Field(default=None, max_length=2000)
    idempotency_key: str | None = Field(default=None, min_length=8, max_length=128)


@router.get('/site-requests/blacklist')
def list_blacklist(
    user: Actor,
    db: DB,
    active: bool = True,
    kind: str = Query(default='', max_length=20),
    q: str = Query(default='', max_length=100),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=25, ge=1, le=100),
) -> dict[str, Any]:
    _require_blacklist_read(db, user)
    base = select(BlacklistEntry)
    if kind:
        base = base.where(BlacklistEntry.kind == kind)
    if q.strip():
        pattern = f'%{q.strip()}%'
        base = base.where(
            or_(
                BlacklistEntry.value.ilike(pattern),
                BlacklistEntry.normalized_value.ilike(pattern),
                BlacklistEntry.reason.ilike(pattern),
            )
        )
    sub = base.subquery()
    grouped = dict(db.execute(select(sub.c.active, func.count()).group_by(sub.c.active)).tuples().all())
    counts = {'active': int(grouped.get(True, 0)), 'archived': int(grouped.get(False, 0))}
    statement = base.where(BlacklistEntry.active.is_(active))
    total = db.scalar(select(func.count()).select_from(statement.subquery())) or 0
    rows = list(
        db.scalars(
            statement.order_by(BlacklistEntry.created_at.desc(), BlacklistEntry.id.desc())
            .offset((page - 1) * page_size)
            .limit(page_size)
        )
    )
    user_ids = {uid for row in rows for uid in (row.author_id, row.removed_by_id) if uid}
    authors = prefetch(db, User, user_ids)
    site_requests = prefetch(db, SiteRequest, (row.source_site_request_id for row in rows if row.source_site_request_id))
    counterparties = prefetch(db, Counterparty, (row.source_counterparty_id for row in rows if row.source_counterparty_id))
    return {
        'items': [entry_view(row, authors, site_requests, counterparties) for row in rows],
        'total': total,
        'page': page,
        'page_size': page_size,
        'counts': counts,
        'kinds': BLACKLIST_KIND_LABELS,
        'can_write': can(db, user, 'site_requests.write') or can(db, user, 'clients.write'),
    }


@router.post('/site-requests/blacklist', status_code=201)
def create_blacklist_entry(
    body: BlacklistCreateInput,
    user: Actor,
    db: DB,
    idempotency_key: str | None = Header(default=None),
) -> dict[str, Any]:
    _require_blacklist_write(db, user)

    def operation() -> dict[str, Any]:
        entry = upsert_blacklist_entry(db, user, kind=body.kind, value=body.value, reason=body.reason)
        rejected_open = (
            reject_matching_open_site_requests(db, user, [entry]) if body.reject_open_requests else 0
        )
        authors = prefetch(db, User, [entry.author_id])
        return {
            **entry_view(entry, authors, {}, {}),
            'rejected_open_requests': rejected_open,
        }

    return idem(
        db,
        user,
        idempotency_key or body.idempotency_key,
        'blacklist.create',
        body.model_dump(exclude={'idempotency_key'}),
        operation,
    )


@router.post('/site-requests/blacklist/{entry_id}/remove')
def remove_blacklist_entry(
    entry_id: str,
    body: BlacklistRemoveInput,
    user: Actor,
    db: DB,
    idempotency_key: str | None = Header(default=None),
) -> dict[str, Any]:
    _require_blacklist_write(db, user)

    def operation() -> dict[str, Any]:
        entry = db.get(BlacklistEntry, entry_id)
        if entry is None:
            raise DomainError('NOT_FOUND', 'Запись чёрного списка не найдена', 404)
        entry = lock(db, BlacklistEntry, entry_id)
        check_version(entry, body.version)
        if not entry.active:
            raise DomainError('BLACKLIST_ALREADY_REMOVED', 'Запись уже убрана из чёрного списка', 409)
        entry.active = False
        entry.removed_at = utcnow()
        entry.removed_by_id = user.id
        entry.remove_reason = (body.reason or '').strip() or 'Убрано из чёрного списка'
        entry.version += 1
        audit(
            db,
            user,
            'blacklist_entry',
            entry.id,
            'removed',
            {'active': True},
            {'active': False},
            entry.remove_reason,
        )
        db.flush()
        authors = prefetch(db, User, [uid for uid in (entry.author_id, entry.removed_by_id) if uid])
        return entry_view(entry, authors, {}, {})

    return idem(
        db,
        user,
        idempotency_key or body.idempotency_key,
        f'blacklist.remove:{entry_id}',
        body.model_dump(exclude={'idempotency_key'}),
        operation,
    )
