"""CAS checks shared by the quote picker, manager review and calculation engine."""

import io
import re
from zipfile import ZipFile

from fastapi import APIRouter, Query, UploadFile
from fastapi.responses import Response
from openpyxl import Workbook, load_workbook
from openpyxl.styles import Font, PatternFill
from pydantic import Field, ValidationError, field_validator
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from app.commerce.models import Product, Quote, Substance
from app.core.db import DB, utcnow
from app.core.errors import DomainError
from app.core.schemas import Input
from app.core.security import Actor, check_request, digest, has_request_permission, require_permission
from app.core.service import advisory, audit, check_version, lock, serialize
from app.crm.models import (
    Nomenclature,
    QuoteItem,
    QuoteSheet,
    RequestItem,
    RestrictedSubstance,
    RestrictionDecision,
)

router = APIRouter(tags=['Список запретов'])
COLUMNS = {'name': 'Название', 'cas': 'CAS-номер', 'formula': 'Химическая формула',
           'synonyms': 'Синонимы', 'comment': 'Комментарий'}


def canonical(value: str | None) -> str:
    value = re.sub(r'\s+', '', value or '').translate(str.maketrans('‐‑–—−', '-----'))
    if re.fullmatch(r'[0-9]{5,10}', value):
        return f'{value[:-3]}-{value[-3:-1]}-{value[-1]}'
    return value


class Card(Input):
    name: str = Field(min_length=1, max_length=400)
    cas: str
    formula: str = Field(default='', max_length=250)
    synonyms: str = Field(default='', max_length=2000)
    comment: str = Field(default='', max_length=4000)

    @field_validator('cas')
    @classmethod
    def validate_cas(cls, value: str) -> str:
        value = canonical(value)
        digits = value.replace('-', '')
        if not re.fullmatch(r'[0-9]{2,7}-[0-9]{2}-[0-9]', value) or sum(
            i * int(n) for i, n in enumerate(reversed(digits[:-1]), 1)
        ) % 10 != int(digits[-1]):
            raise ValueError('Проверьте формат и контрольную цифру CAS')
        return value


class Change(Card):
    version: int


@router.get('/restrictions')
def directory(db: DB, user: Actor, q: str = '', page: int = Query(1, ge=1)):
    require_permission(db, user, 'catalog.read')
    stmt = select(RestrictedSubstance)
    if q.strip():
        stmt = stmt.where(or_(*(getattr(RestrictedSubstance, key).icontains(
            canonical(q) if key == 'cas' else q.strip(), autoescape=True) for key in COLUMNS)))
    rows = db.scalars(stmt.order_by(RestrictedSubstance.name, RestrictedSubstance.id).offset((page-1)*50).limit(50))
    return {'items': [serialize(row) for row in rows],
            'total': db.scalar(select(func.count()).select_from(stmt.subquery()))}


def insert(db, user, cards: list[Card]):
    advisory(db, 'restriction-directory')
    numbers = [c.cas for c in cards]
    existing = db.scalar(select(RestrictedSubstance.cas).where(RestrictedSubstance.cas.in_(numbers)))
    if existing:
        raise DomainError('DUPLICATE_CAS', f'CAS {existing} уже есть в списке. Записи не добавлены.', 409)
    rows = [RestrictedSubstance(**card.model_dump()) for card in cards]
    db.add_all(rows)
    db.flush()
    for row in rows:
        audit(db, user, 'restricted_substance', row.id, 'create', after=serialize(row))
    return {'added': len(rows)}


@router.post('/restrictions')
def add(body: Card, db: DB, user: Actor):
    require_permission(db, user, 'catalog.write')
    return insert(db, user, [body])


@router.get('/restrictions/template')
def template(db: DB, user: Actor):
    require_permission(db, user, 'catalog.read')
    book = Workbook()
    sheet = book.active
    sheet.title = 'Список запретов'
    sheet.append(list(COLUMNS.values()))
    for cell, width in zip(sheet[1], (38, 20, 26, 45, 55), strict=True):
        cell.font = Font(bold=True, color='FFFFFF')
        cell.fill = PatternFill('solid', fgColor='226451')
        sheet.column_dimensions[cell.column_letter].width = width
        sheet.column_dimensions[cell.column_letter].number_format = '@'
    sheet.freeze_panes = 'A2'
    data = io.BytesIO()
    book.save(data)
    return Response(data.getvalue(), media_type='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                    headers={'Content-Disposition': 'attachment; filename="restrictions.xlsx"'})


def parse_cards(data: bytes) -> list[Card]:
    try:
        with ZipFile(io.BytesIO(data)) as archive:
            if len(data) > 5_000_000 or sum(f.file_size for f in archive.infolist()) > 25_000_000:
                raise ValueError
        book = load_workbook(io.BytesIO(data), read_only=True, keep_links=False)
        try:
            sheet = book.active
            sheet.reset_dimensions()
            rows = sheet.iter_rows(max_col=6)
            if [c.value for c in next(rows)] != [*COLUMNS.values(), None]:
                raise DomainError('HEADERS', 'Используйте заголовки из шаблона без изменений.')
            seen: set[str] = set()
            cards = []
            for n, cells in enumerate(rows, 2):
                if n > 5001:
                    raise DomainError('LIMIT', 'В одном файле допустимо до 5000 строк.')
                if all(c.value is None for c in cells):
                    continue
                if cells[-1].value is not None or any(c.data_type in ('f', 'e') for c in cells):
                    raise DomainError('FORMAT', f'Строка {n}. Уберите формулы, ошибки или лишние столбцы.')
                try:
                    card = Card.model_validate(dict(zip(COLUMNS, (str(c.value or '') for c in cells[:5]), strict=True)))
                except ValidationError as exc:
                    key = exc.errors()[0]['loc'][0]
                    raise DomainError('BAD_ROW', f'Строка {n}. Проверьте поле «{COLUMNS[str(key)]}».') from None
                if card.cas in seen:
                    raise DomainError('DUPLICATE_CAS', f'Строка {n}. Повтор CAS {card.cas}.')
                seen.add(card.cas)
                cards.append(card)
            if not cards:
                raise DomainError('EMPTY', 'Заполните хотя бы одну строку шаблона.')
            return cards
        finally:
            book.close()
    except DomainError:
        raise
    except Exception:
        raise DomainError('BAD_FILE', 'Проверьте формат файла XLSX и размер до 5 МБ.') from None


@router.post('/restrictions/import')
def upload(file: UploadFile, db: DB, user: Actor):
    require_permission(db, user, 'catalog.write')
    return insert(db, user, parse_cards(file.file.read(5_000_001)))


@router.post('/restrictions/{entry_id}')
def edit(entry_id: str, body: Change, db: DB, user: Actor):
    require_permission(db, user, 'catalog.write')
    require_permission(db, user, 'approvals.decide')
    advisory(db, 'restriction-directory')
    row = lock(db, RestrictedSubstance, entry_id)
    check_version(row, body.version)
    before = serialize(row)
    if db.scalar(select(RestrictedSubstance.id).where(RestrictedSubstance.cas == body.cas,
                                                       RestrictedSubstance.id != entry_id)):
        raise DomainError('DUPLICATE_CAS', 'CAS уже есть в списке.', 409)
    for key in COLUMNS:
        setattr(row, key, getattr(body, key))
    row.version += 1
    audit(db, user, 'restricted_substance', row.id, 'update', before, serialize(row))
    return serialize(row)


def restrictions(db: Session, request_id: str):
    modern = select(QuoteItem.id, Nomenclature.cas, RequestItem.cas, QuoteItem.offer_details).select_from(QuoteItem).join(
        QuoteSheet, QuoteSheet.id == QuoteItem.quote_id).join(Nomenclature).outerjoin(
        RequestItem, RequestItem.id == QuoteItem.source_request_item_id).where(
        QuoteSheet.request_id == request_id, ~QuoteSheet.archived, ~QuoteItem.archived)
    legacy = select(Quote.id, Substance.cas, RequestItem.cas).select_from(Quote).join(
        Product, Product.id == Quote.product_id).join(Substance).join(RequestItem, RequestItem.id == Quote.item_id
        ).where(Quote.request_id == request_id)
    numbers = {identifier: {canonical(a), canonical(b), canonical((details or {}).get('cas'))} - {''}
               for identifier, a, b, details in db.execute(modern)}
    numbers.update({identifier: {canonical(a), canonical(b)} - {''} for identifier, a, b in db.execute(legacy)})
    matches = {row.cas: row for row in db.scalars(select(RestrictedSubstance).where(
        RestrictedSubstance.cas.in_(set().union(*numbers.values()))))}
    decision = db.scalar(select(RestrictionDecision).where(RestrictionDecision.request_id == request_id))
    positions, details = {}, {}
    for identifier, codes in numbers.items():
        hits = [matches[c] for c in sorted(codes) if c in matches]
        if hits:
            token = digest(str([(r.id, r.version, r.cas) for r in hits]))
            positions[identifier] = token
            details[identifier] = {'cas': ', '.join(r.cas for r in hits), 'name': ', '.join(r.name for r in hits),
                                   'blocked': not decision or decision.positions.get(identifier) != token}
    return details, positions, decision


def enforce(db: Session, request_id: str, identifiers):
    details, _, _ = restrictions(db, request_id)
    for index, identifier in enumerate(identifiers):
        if (hit := details.get(identifier)) and hit['blocked']:
            raise DomainError('RESTRICTED_CAS', f'CAS {hit["cas"]} в списке запретов. Нужно согласование руководителя.',
                              422, f'selections.{index}.quote_item_id')


def revision(positions, decision):
    return digest(str((sorted(positions.items()), decision.version if decision else 0)))


class Decision(Input):
    approved: bool
    revision: str


@router.post('/requests/{request_id}/restriction-decision')
def decide(request_id: str, body: Decision, db: DB, user: Actor):
    check_request(db, user, request_id)
    require_permission(db, user, 'approvals.decide', request_id)
    advisory(db, f'request-commerce:{request_id}')
    _, positions, decision = restrictions(db, request_id)
    if not positions or body.revision != revision(positions, decision):
        raise DomainError('CHANGED', 'Список позиций изменился. Обновите расчёты и проверьте их заново.', 409)
    before = serialize(decision) if decision else None
    if not decision:
        decision = RestrictionDecision(request_id=request_id)
        db.add(decision)
    else:
        decision.version += 1
    decision.positions = positions if body.approved else {}
    decision.decided_at, decision.reviewer_id = utcnow(), user.id
    db.flush()
    audit(db, user, 'restriction_decision', request_id, 'approve' if body.approved else 'revoke',
          before, serialize(decision))
    return {'approved': body.approved}


def annotate(db, user, request_id, result):
    details, positions, decision = restrictions(db, request_id)
    for item in result['items']:
        if hit := details.get(item['id']):
            item['restriction'] = hit
    if details:
        result['restrictions'] = {'revision': revision(positions, decision), 'items': list(details.values()),
                                  'can_decide': has_request_permission(db, user, request_id, 'approvals.decide')}
