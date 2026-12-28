"""Shared quote choices, and explicit catalogue operations performed only when a review posts."""

from typing import TYPE_CHECKING, Literal
from uuid import uuid4

from fastapi import APIRouter
from pydantic import Field, ValidationError
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.assistant.data import _packing_matches, parse_packaging
from app.assistant.inference import OfferLine
from app.assistant.models import QuoteTransportValue
from app.core.db import DB
from app.core.errors import DomainError
from app.core.models import User
from app.core.schemas import Input
from app.core.security import Actor, require_permission
from app.core.service import advisory, audit, lock
from app.crm.catalogue import (
    add_nomenclature,
    add_packing,
    add_product_group,
    require_catalog_create,
    require_packing,
)
from app.crm.models import Nomenclature, Packing, ProductGroup, Request, RequestItem
from app.crm.quotes import requested_packings
from app.crm.requests import update_request_item
from app.crm.schemas import ItemPatch, NomenclatureInput, PackingInput, ProductGroupInput
from app.crm.transport import storage_temperature, transport_hazard

if TYPE_CHECKING:
    from app.assistant.review import Review, ReviewItem

router = APIRouter()
TRANSPORT = {'storage_temperature': storage_temperature, 'transport_hazard': transport_hazard}


class Choice(Input):
    kind: Literal['product_group', 'storage_temperature', 'transport_hazard']
    value: str = Field(min_length=1, max_length=150)


@router.get('/quote-choices')
def choices(db: DB, user: Actor):
    require_permission(db, user, 'catalog.read')
    groups = list(db.scalars(select(ProductGroup.name).where(ProductGroup.active).order_by(ProductGroup.name)))
    result = {'product_group': groups}
    for key, default in [('storage_temperature', {'2-8', '15-25', '-20', '-70'}), ('transport_hazard', {'Не опасный', 'UN'})]:
        column = getattr(Nomenclature, key)
        default.update(db.scalars(select(column).where(Nomenclature.active, column.is_not(None)).distinct()))
        default.update(db.scalars(select(QuoteTransportValue.value).where(QuoteTransportValue.kind == key)))
        result[key] = sorted(default)
    return result


@router.post('/quote-choices')
def add_choice(body: Choice, db: DB, user: Actor):
    require_permission(db, user, 'catalog.read')
    require_permission(db, user, 'catalog.write')
    if body.kind == 'product_group':
        advisory(db, 'catalog.product_groups')
        groups = db.scalars(select(ProductGroup).where(ProductGroup.active))
        for group in groups:
            if group.name.casefold() == body.value.casefold():
                return {'value': group.name}
        add_product_group(ProductGroupInput(name=body.value, slug='group_' + uuid4().hex), user, db)
        return {'value': body.value}
    try:
        value = TRANSPORT[body.kind](body.value)
    except ValueError as error:
        raise DomainError('QUOTE_CHOICE', str(error)) from None
    if not value:
        raise DomainError('QUOTE_CHOICE', 'Укажите значение.')
    advisory(db, 'quote-transport:' + body.kind + ':' + value)
    if not db.get(QuoteTransportValue, (body.kind, value)):
        db.add(QuoteTransportValue(kind=body.kind, value=value))
        audit(db, user, 'quote_transport', body.kind, 'created', after={'value': value})
        db.flush()
    return {'value': value}


def packing_input(text: str) -> PackingInput:
    parsed = parse_packaging(text)
    if not parsed:
        raise DomainError('REVIEW_PACK', 'Укажите размер и единицу фасовки, например 100 mg, 0,5 л или 1 pcs.')
    value, unit = parsed
    return PackingInput(value=value, unit=unit)


def attach_pack(db: Session, user: User, row: 'ReviewItem', pack: PackingInput):
    existing = list(db.scalars(select(Packing).where(Packing.nomenclature_id == row.nomenclature_id)))
    hits = [p for p in existing if p.active and _packing_matches(p, row.details.packaging)]
    if not hits and any(_packing_matches(p, row.details.packaging) for p in existing):
        raise DomainError('PACKING_ARCHIVED', 'Эквивалентная фасовка отключена; восстановите её в справочнике.', 409)
    if len(hits) > 1:
        raise DomainError('REVIEW_PACK', 'Найдено несколько эквивалентных фасовок. Выберите одну из списка.')
    row.packing_id = hits[0].id if hits else add_packing(row.nomenclature_id, pack, user, db)['id']


def resolve_product(db: Session, user: User, row: 'ReviewItem', group: str | None, created: dict):
    require_catalog_create(db, user)
    details = row.details
    pack = packing_input(details.packaging)
    if row.packing_id:
        raise DomainError('REVIEW_PACK', 'Уже выбрана фасовка. Проверьте действие с каталогом.')
    if row.catalog_action == 'packing':
        if not row.nomenclature_id:
            raise DomainError('REVIEW_PRODUCT', 'Сначала выберите номенклатуру для новой фасовки.')
        attach_pack(db, user, row, pack)
        return
    if row.nomenclature_id or not details.article or not details.name:
        raise DomainError('REVIEW_PRODUCT', 'Для новой номенклатуры укажите название и артикул без привязки к товару.')
    if details.product_group and not group:
        raise DomainError('REVIEW_GROUP', 'Выберите группу из списка или добавьте её кнопкой «+».')
    if details.cas:
        cas = OfferLine.valid_cas(details.cas)
        if not cas:
            raise DomainError('REVIEW_CAS', 'Проверьте номер CAS и его контрольную цифру.')
        details.cas = cas
    item = NomenclatureInput(name=details.name, article=details.article, manufacturer=details.manufacturer or None,
                             cas=details.cas or None, purity=details.purity or None, product_group_id=group, packings=[pack],
                             storage_temperature=details.storage_temperature or None,
                             transport_hazard=details.transport_hazard or None)
    key = details.article.casefold()
    definition = item.model_dump(exclude={'packings', 'article'})
    if key in created:
        row.nomenclature_id, previous = created[key]
        if previous != definition:
            raise DomainError('REVIEW_MISMATCH', 'У одного артикула разные характеристики. Сверьте строки.')
        attach_pack(db, user, row, pack)
        return
    if db.scalar(select(Nomenclature.id).where(func.lower(func.trim(Nomenclature.article)) == details.article.lower())):
        raise DomainError('REVIEW_EXISTS', 'Артикул уже есть в каталоге. Выберите товар или проверьте архив.', 409)
    result = add_nomenclature(item, user, db)
    row.nomenclature_id = result['id']
    row.packing_id = result['packings'][0]['id']
    created[key] = (row.nomenclature_id, definition)


def link_source(db: Session, user: User, request_id: str, row: 'ReviewItem'):
    require_permission(db, user, 'requests.write', request_id)
    source = lock(db, RequestItem, row.source_request_item_id)
    if (source.request_id != request_id or source.archived or source.quote_only
            or (source.nomenclature_id and source.packing_id and source.quantity and source.unit == 'pcs')):
        raise DomainError('REVIEW_SOURCE', 'Позиция заявки изменилась. Выберите её заново.', 409)
    pack = require_packing(db, row.packing_id, row.nomenclature_id)
    quantity = requested_packings(db, source, pack) if source.quantity else row.quantity
    if not quantity or not row.source_version:
        raise DomainError('REVIEW_SOURCE', 'Проверьте количество и единицы в позиции заявки.')
    patch = ItemPatch.model_validate(dict(version=row.source_version, nomenclature_id=row.nomenclature_id,
                                         packing_id=row.packing_id, quantity=quantity, unit='pcs',
                                         reason='Уточнение позиции при проведении КП'))
    update_request_item(source.id, patch, user, db)


def prepare_catalog(db: Session, user: User, request_id: str, draft: 'Review') -> list[dict[str, str]]:
    advisory(db, f'request-commerce:{request_id}')
    if lock(db, Request, request_id).archived:
        raise DomainError('REQUEST_ARCHIVED', 'Заявка в архиве.', 409)
    if any(row.catalog_action for row in draft.rows):
        advisory(db, 'catalog.article-import')
    groups = {g.name: g.id for g in db.scalars(select(ProductGroup).where(ProductGroup.active))}
    created: dict = {}
    offers = []
    for index, row in enumerate(draft.rows):
        try:
            details = row.details
            details.storage_temperature = storage_temperature(details.storage_temperature) or ''
            details.transport_hazard = transport_hazard(details.transport_hazard) or ''
            group = groups.get(details.product_group)
            if row.catalog_action:
                resolve_product(db, user, row, group, created)
            if row.source_version is not None:
                link_source(db, user, request_id, row)
            offer = details.model_dump()
            if group:
                offer['product_group_id'] = group
            offers.append(offer)
        except (ValueError, DomainError) as exc:
            status, code = (exc.status, exc.code) if isinstance(exc, DomainError) else (422, 'REVIEW_CATALOG')
            message = str(exc)
            if isinstance(exc, ValidationError):
                message = 'Проверьте поля карточки, длину названия (до 250 знаков), артикул и размер фасовки.'
            raise DomainError(code, f'Строка {index+1}. {message}', status, f'items.{index}') from None
    return offers
