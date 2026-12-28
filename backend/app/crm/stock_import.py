"""Import selected stock rows into CRM and queue the approved catalogue cards for the site."""

import hmac
import json
import re
import time
from collections import defaultdict
from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal
from itertools import batched
from secrets import token_hex
from typing import Annotated, Any, Literal
from uuid import UUID, uuid4

from fastapi import APIRouter
from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.commerce.models import Manufacturer
from app.core.config import settings
from app.core.db import DB, as_utc, utcnow
from app.core.errors import DomainError
from app.core.models import AuditEvent, OutboxEvent, User
from app.core.security import Actor, require_permission
from app.core.service import advisory, audit, idem, prefetch
from app.crm import manufacturers, stock_catalog
from app.crm.models import Nomenclature, Packing, ProductGroup
from app.integrations import site_events

router = APIRouter(tags=['Каталог наличия'])
MODE = Literal['catalog', 'review']
RowId = Annotated[str, Field(min_length=1, max_length=73, pattern=r'^[A-Za-z0-9_-]+(?::[A-Za-z0-9_-]+)?$')]
_ARTICLE = re.compile(r'[\s.\-–—/_\\,]+')
_GROUPS = {'reference-standards': 'reference_standards', 'reagents': 'reagents', 'chromatography': 'columns'}
_UNITS = {'ug': 'мкг', 'mg': 'мг', 'g': 'г', 'kg': 'кг', 'ul': 'мкл', 'ml': 'мл', 'l': 'л',
          'pcs': 'шт.', 'test': 'тест.', 'kit': 'набор', 'pack': 'упак.', 'vial': 'фл.', 'ampoule': 'амп.',
          'umol': 'мкмоль', 'mmol': 'ммоль', 'mm': 'мм', 'cm': 'см', 'm': 'м', 'iu': 'ЕД'}
_UNIT_ALIASES = {
    **{code: code for code in _UNITS},
    **{label.casefold().rstrip('.'): code for code, label in _UNITS.items()},
    'μg': 'ug', 'mcg': 'ug', 'гр': 'g', 'gm': 'g', 'μl': 'ul', 'each': 'pcs', 'ea': 'pcs',
    'флак': 'vial', 'флакон': 'vial', 'vials': 'vial', 'amp': 'ampoule', 'ampule': 'ampoule',
    'ampoules': 'ampoule', 'ампула': 'ampoule', 'ампулы': 'ampoule', 'упаковка': 'pack', 'ме': 'iu',
}
_PACK_COUNT = re.compile(r'^(.+?)\s*[xх×*]\s*([1-9][0-9]*)$')
_BATCH_ENTITY = 'stock_catalog_batch'
_BATCH_ACTION = 'import_queued'
_EVENT_PREFIX = f'site-event:{site_events.STOCK_PRODUCT_IMPORTED}:'
PackKey = tuple[Decimal, str, int]


class Selection(BaseModel):
    model_config = ConfigDict(extra='forbid')
    mode: MODE
    q: str = Field(default='', max_length=200)
    source: str = Field(default='', max_length=30)
    brand: str = Field(default='', max_length=200)
    as_of: datetime
    selection: Literal['selected', 'all']
    ids: list[RowId] = Field(default_factory=list, max_length=20_000)
    excluded_ids: list[RowId] = Field(default_factory=list, max_length=20_000)

    @model_validator(mode='after')
    def selection_is_consistent(self) -> 'Selection':
        if self.selection == 'selected' and (not self.ids or self.excluded_ids) or self.selection == 'all' and self.ids:
            raise ValueError('Укажите отдельные строки или все результаты по текущим фильтрам')
        return self


class Approval(Selection):
    preview_token: str = Field(min_length=50, max_length=120)


class Issue(BaseModel):
    id: str
    article: str | None = None
    reason: str


class Result(BaseModel):
    selected: int
    eligible: int
    skipped: int
    created: int
    existing: int
    queued: int
    issues: list[Issue]
    preview_token: str | None = None
    batch_id: str | None = None


class BatchStatus(BaseModel):
    pending: int
    published: int
    failed: int


class SitePack(BaseModel):
    key: str = Field(min_length=1, max_length=80)
    amount: Decimal = Field(gt=0, max_digits=18, decimal_places=6)
    unit: str
    label: str = Field(min_length=1, max_length=100)
    article: str | None = Field(default=None, max_length=150)

    def crm_key(self) -> tuple[Decimal, str]:
        count = re.match(r'^([0-9]+)\s*×', self.label)
        unit = _UNITS.get(self.unit, self.unit)
        return self.amount, (f'{unit} × {count[1]}' if count else unit)

    def identity(self) -> PackKey:
        return _packing_key(*self.crm_key())


class Candidate(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)
    brand_id: str
    manufacturer: str = Field(min_length=1, max_length=250)
    crm_manufacturer_id: str | None = None
    article: str = Field(min_length=1, max_length=150)
    identity: str = Field(min_length=1, max_length=150)
    name: str = Field(min_length=1, max_length=250)
    cas: str | None = Field(default=None, max_length=30)
    purity: str | None = Field(default=None, max_length=200)
    product_id: str | None = None
    crm_product_id: str | None = None
    category: str | None = None
    pack: SitePack

    def proof(self) -> list[str | None]:
        return [self.brand_id, self.identity, self.cas, self.pack.key, self.pack.article]


@dataclass
class Group:
    candidates: list[tuple[str, Candidate]]
    maker: Manufacturer | None
    existing: Nomenclature | None
    packings: dict[PackKey, Packing]
    product_group_id: str | None


def _article(value: str | None) -> str:
    return _ARTICLE.sub('', (value or '').casefold().replace('µ', 'u'))


def _packing_key(value: Decimal, unit: str) -> PackKey:
    """Keep package count and unit type, normalizing equivalent CRM spellings."""
    unit = ' '.join(unit.casefold().split())
    multiple = _PACK_COUNT.fullmatch(unit)
    if multiple:
        unit = multiple[1]
    normalized = unit.rstrip('.')
    return value, _UNIT_ALIASES.get(normalized, normalized), int(multiple[2]) if multiple else 1


def _collect(body: Selection) -> tuple[list[stock_catalog.StockItem], list[Issue]]:
    fields = stock_catalog.query_fields(body.mode, body.q, body.source, body.brand, body.as_of)
    fields.update(include_import=True, include_sources=False)
    if body.selection == 'all':
        at, rows = stock_catalog.all_rows(fields)
        if as_utc(at) != as_utc(body.as_of):
            raise DomainError('STOCK_SELECTION_CHANGED', 'Список изменился. Обновите каталог и проверьте выделение', 409)
        excluded = set(body.excluded_ids)
        return [row for row in rows if row.id not in excluded], []
    wanted = sorted(set(body.ids))
    rows = []
    for chunk in batched(wanted, 70):
        page = stock_catalog.ask(**fields, selected_ids=list(chunk), limit=len(chunk))
        returned = {row.id for row in page.items}
        if (page.has_more or as_utc(page.as_of) != as_utc(body.as_of)
                or not returned.issubset(chunk) or len(returned) != len(page.items)):
            raise DomainError('STOCK_SELECTION_CHANGED', 'Список изменился. Обновите каталог и проверьте выделение', 409)
        rows.extend(page.items)
    found = {row.id for row in rows}
    return rows, [Issue(id=row_id, reason='Строка недоступна с текущими фильтрами') for row_id in wanted if row_id not in found]


def _existing(db: Session, inputs: list[tuple[str, Candidate]]) -> list[Nomenclature]:
    numbers = {row.identity for _, row in inputs}
    site_ids = {row.product_id for _, row in inputs if row.product_id}
    crm_ids = {row.crm_product_id for _, row in inputs if row.crm_product_id}
    article = func.lower(Nomenclature.article)
    if db.get_bind().dialect.name == 'postgresql':
        article = func.regexp_replace(article, r'[\s.\-–—/_\\,]+', '', 'g')
    else:
        for separator in ' .-–—/_\\,\t\r\n':
            article = func.replace(article, separator, '')
    article = func.replace(article, 'µ', 'u')
    found: dict[str, Nomenclature] = {}
    for column, values in ((article, numbers), (Nomenclature.site_product_id, site_ids), (Nomenclature.id, crm_ids)):
        for chunk in batched(sorted(values), 500):
            found.update((row.id, row) for row in db.scalars(select(Nomenclature).where(column.in_(chunk))))
    return list(found.values())


def _group_issue(rows: list[tuple[str, Candidate]], reason: str) -> list[Issue]:
    return [Issue(id=row_id, article=candidate.article, reason=reason) for row_id, candidate in rows]


def _saved_packings(db: Session, product_ids: list[str]) -> dict[str, dict[PackKey, list[Packing]]]:
    found: dict[str, dict[PackKey, list[Packing]]] = defaultdict(lambda: defaultdict(list))
    for chunk in batched(product_ids, 500):
        for pack in db.scalars(select(Packing).where(Packing.nomenclature_id.in_(chunk))):
            found[pack.nomenclature_id][_packing_key(pack.value, pack.unit)].append(pack)
    return found


def _plan(db: Session, rows: list[stock_catalog.StockItem], issues: list[Issue]) -> tuple[list[Group], list[Issue]]:
    if any(row.import_candidate is None for row in rows):
        raise DomainError('SITE_IMPORT_UNAVAILABLE', 'Сайт пока не возвращает данные для импорта каталога', 503)
    grouped: dict[tuple[str, str], list[tuple[str, Candidate]]] = defaultdict(list)
    candidates: list[tuple[str, Candidate]] = []
    makers: dict[str, Manufacturer | None] = {}
    maker_keys: dict[str, str] = {}
    names: dict[str, Manufacturer | None] = {}
    for row in rows:
        raw = row.import_candidate or {}
        if raw.get('reason'):
            issues.append(Issue(id=row.id, article=row.article, reason=str(raw['reason'])[:250]))
            continue
        try:
            candidate = Candidate.model_validate(raw)
        except ValidationError:
            issues.append(Issue(id=row.id, article=row.article, reason='Сайт вернул неполные данные товара'))
            continue
        name = manufacturers.normalized(candidate.manufacturer)
        if name not in names:
            names[name] = manufacturers.find_manufacturer(db, candidate.manufacturer)
        known = names[name]
        linked = db.get(Manufacturer, candidate.crm_manufacturer_id) if candidate.crm_manufacturer_id else None
        maker = manufacturers.current(db, linked) if linked else known
        if (candidate.crm_manufacturer_id and linked is None
                or maker and (maker.merged_into_id or known and known.id != maker.id)):
            issues.append(Issue(id=row.id, article=row.article, reason='Связь производителя расходится со справочником CRM'))
            continue
        if (candidate.pack.unit not in _UNITS or len(candidate.pack.crm_key()[1]) > 30
                or _article(candidate.article) != candidate.identity):
            issues.append(Issue(id=row.id, article=row.article, reason='Не подтверждены единица фасовки или артикул'))
            continue
        maker_key = maker.id if maker else name
        if maker_keys.setdefault(candidate.brand_id, maker_key) != maker_key:
            issues.append(Issue(id=row.id, article=row.article, reason='В выбранных строках расходятся производители'))
            continue
        makers[candidate.brand_id] = maker
        candidates.append((row.id, candidate))
        grouped[(maker_key, candidate.identity)].append((row.id, candidate))

    existing = _existing(db, candidates)
    aliases = prefetch(db, Manufacturer, (row.manufacturer_id for row in existing))
    stored_packings = _saved_packings(db, [row.id for row in existing])
    product_groups = dict(db.execute(select(ProductGroup.slug, ProductGroup.id).where(ProductGroup.active))
                          .tuples().all())
    by_article: dict[str, list[Nomenclature]] = defaultdict(list)
    by_site: dict[str, list[Nomenclature]] = defaultdict(list)
    by_id = {row.id: row for row in existing}
    for product in existing:
        by_article[_article(product.article)].append(product)
        if product.site_product_id:
            by_site[product.site_product_id].append(product)

    def maker_agrees(row: Nomenclature, maker: Manufacturer | None, name: str) -> bool:
        own = aliases.get(row.manufacturer_id or '')
        return manufacturers.current(db, own).id == maker.id if own and maker else (
            manufacturers.normalized(row.manufacturer or '') == name)

    groups = []
    for _, batch in sorted(grouped.items()):
        batch.sort(key=lambda pair: pair[0])
        first = batch[0][1]
        maker = makers[first.brand_id]
        name = manufacturers.normalized(first.manufacturer)
        site_ids = {item.product_id for _, item in batch if item.product_id}
        crm_ids = {item.crm_product_id for _, item in batch if item.crm_product_id}
        cases = {item.cas for _, item in batch if item.cas}
        pack_skus: dict[PackKey, set[str]] = defaultdict(set)
        for _, item in batch:
            if item.pack.article:
                pack_skus[item.pack.identity()].add(_article(item.pack.article))
        if len(batch) > 200:
            issues.extend(_group_issue(batch, 'У одной карточки больше 200 выбранных предложений. Уточните фильтры'))
            continue
        if len({item.brand_id for _, item in batch}) != 1 or len(site_ids) > 1 or len(crm_ids) > 1 or \
                len(cases) > 1 or any(len(values) > 1 for values in pack_skus.values()):
            issues.extend(_group_issue(batch, 'В выбранных строках расходятся производитель, CAS или фасовка'))
            continue
        hits = {row.id: row for row in by_article[first.identity] if maker_agrees(row, maker, name)}
        hits.update((row.id, row) for site_id in site_ids for row in by_site[site_id])
        hits.update((key, by_id[key]) for key in crm_ids if key in by_id)
        if len(hits) > 1:
            issues.extend(_group_issue(batch, 'В CRM найдено несколько подходящих карточек'))
            continue
        saved = next(iter(hits.values()), None)
        if crm_ids and not set(hits).issuperset(crm_ids) or saved and (
                not saved.active or not maker_agrees(saved, maker, name) or _article(saved.article) != first.identity or
                bool(saved.site_product_id and site_ids != {saved.site_product_id}) or
                bool(saved.cas and cases and saved.cas not in cases)):
            issues.extend(_group_issue(batch, 'Данные расходятся с существующей номенклатурой CRM'))
            continue
        article_group = _GROUPS.get((first.category or '').split('/', 1)[0], 'other')
        product_group_id = saved.product_group_id if saved else product_groups.get(article_group, product_groups.get('other'))
        if not saved and not product_group_id:
            issues.extend(_group_issue(batch, 'В CRM нет действующей товарной группы для новой карточки'))
            continue
        packings: dict[PackKey, Packing] = {}
        accepted = []
        for row_id, item in batch:
            key = item.pack.identity()
            matches = stored_packings[saved.id][key] if saved else []
            if len(matches) > 1:
                issues.append(Issue(id=row_id, article=item.article, reason='В CRM найдено несколько подходящих фасовок'))
            elif matches and not matches[0].active:
                issues.append(Issue(id=row_id, article=item.article, reason='Совпадающая фасовка в CRM архивирована'))
            else:
                accepted.append((row_id, item))
                if matches:
                    packings[key] = matches[0]
        if accepted:
            groups.append(Group(accepted, maker, saved, packings, product_group_id))
    return groups, issues


def _approval(user: User, body: Selection, groups: list[Group], issues: list[Issue], prefix: str) -> str:
    plan = [([pair[0] for pair in group.candidates], [pair[1].model_dump(mode='json') for pair in group.candidates],
             group.maker.id if group.maker else None,
             (group.existing.id, group.existing.version) if group.existing else None,
             sorted((pack.id, pack.version) for pack in group.packings.values()),
             group.product_group_id) for group in groups]
    payload = [prefix, user.id, body.model_dump(mode='json', exclude={'preview_token'}), plan,
               sorted((issue.id, issue.reason) for issue in issues)]
    digest = hmac.digest(settings.secret_key.encode(), json.dumps(payload, sort_keys=True, ensure_ascii=False,
                         separators=(',', ':')).encode(), 'sha256').hex()
    return prefix + '.' + digest


def _apply(db: Session, user: User, groups: list[Group], mode: MODE, batch_id: str) -> None:
    owners = db.info.setdefault('stock_import_products', set())
    for group in groups:
        first = group.candidates[0][1]
        maker = group.maker or manufacturers.ensure_manufacturer(db, user, first.manufacturer)
        products = {item.product_id for _, item in group.candidates if item.product_id}
        site_id = next(iter(products), None)
        row = group.existing
        if row is None:
            row = Nomenclature(id=str(uuid4()), name=first.name, article=first.article, manufacturer_id=maker.id,
                               manufacturer=maker.name, cas=next((item.cas for _, item in group.candidates if item.cas), None),
                               purity=first.purity, product_group_id=group.product_group_id,
                               publish_to_site=True, site_product_id=site_id)
            owners.add(row.id)
            db.add(row)
            db.flush()
            audit(db, user, 'nomenclature', row.id, 'created', after={'name': row.name, 'article': row.article})
        else:
            owners.add(row.id)
            if not row.publish_to_site or site_id and not row.site_product_id:
                row.publish_to_site = True
                row.site_product_id = site_id or row.site_product_id
                row.version += 1
                row.updated_at = utcnow()
        packed = dict(group.packings)
        for _, candidate in group.candidates:
            key = candidate.pack.identity()
            if key not in packed:
                value, unit = candidate.pack.crm_key()
                packing = Packing(nomenclature_id=row.id, value=value, unit=unit, display_name=candidate.pack.label)
                db.add(packing)
                packed[key] = packing
        db.flush()
        site_events.emit(db, site_events.STOCK_PRODUCT_IMPORTED, f'{batch_id}:{row.id}', {
            'crm_product_id': row.id,
            'crm_identity': {'article': row.article, 'manufacturer_id': row.manufacturer_id, 'cas': row.cas,
                             'site_product_id': row.site_product_id},
            'crm_packings': [{'id': pack.id, 'value': str(pack.value), 'unit': pack.unit} for pack in packed.values()],
            'rows': [{'mode': mode, 'id': row_id, 'identity': candidate.proof()} for row_id, candidate in group.candidates],
        })
        audit(db, user, 'nomenclature', row.id, 'stock_import_approved',
              after={'row_ids': [row_id for row_id, _ in group.candidates], 'site_product_id': site_id,
                     'batch_id': batch_id})


def _prepare(db: Session, user: User, body: Selection, *, apply: bool = False) -> dict[str, Any]:
    if not site_events.enabled():
        raise DomainError('SITE_LINK_DISABLED', 'Связь с сайтом не настроена', 503)
    rows, unavailable = _collect(body)
    if apply:
        advisory(db, 'catalog.article-import')
        advisory(db, manufacturers.REGISTRY_LOCK)
    selected = len(rows) + len(unavailable)
    groups, issues = _plan(db, rows, unavailable)
    existing = sum(group.existing is not None for group in groups)
    eligible = sum(len(group.candidates) for group in groups)
    batch_id = None
    if isinstance(body, Approval):
        prefix, _, _ = body.preview_token.rpartition('.')
        stamp = prefix.partition('-')[0]
        if not stamp.isdigit() or not 0 <= int(time.time()) - int(stamp) <= 900 or not hmac.compare_digest(
                body.preview_token, _approval(user, body, groups, issues, prefix)):
            raise DomainError('STOCK_IMPORT_CHANGED', 'Состав импорта изменился. Проверьте выбор ещё раз', 409)
        if not groups:
            raise DomainError('STOCK_IMPORT_EMPTY', 'В выборе нет готовых к импорту позиций', 422)
        batch_id = str(uuid4())
        _apply(db, user, groups, body.mode, batch_id)
        audit(db, user, _BATCH_ENTITY, batch_id, _BATCH_ACTION,
              after={'queued': len(groups), 'selected': selected, 'eligible': eligible, 'mode': body.mode})
        approval = None
    else:
        approval = _approval(user, body, groups, issues, f'{int(time.time())}-{token_hex(8)}') if groups else None
    return {'selected': selected, 'eligible': eligible, 'skipped': len(issues), 'created': len(groups) - existing,
            'existing': existing, 'queued': len(groups) if apply else 0,
            'issues': [issue.model_dump() for issue in issues[:100]], 'preview_token': approval, 'batch_id': batch_id}


def _authorize(db: Session, user: User) -> None:
    for permission in ('catalog.read', 'catalog.write', 'clients.read'):
        require_permission(db, user, permission)


@router.post('/stock-catalog/import/preview', response_model=Result, response_model_exclude_none=True)
def preview(body: Selection, user: Actor, db: DB) -> dict[str, Any]:
    _authorize(db, user)
    db.rollback()
    return _prepare(db, user, body)


@router.post('/stock-catalog/import', response_model=Result, response_model_exclude_none=True)
def confirm(body: Approval, user: Actor, db: DB) -> dict[str, Any]:
    _authorize(db, user)
    return idem(db, user, body.preview_token, 'stock-catalog:import', body.model_dump(mode='json'),
                lambda: _prepare(db, user, body, apply=True))


@router.get('/stock-catalog/import/{batch_id}')
def batch_status(batch_id: UUID, user: Actor, db: DB) -> BatchStatus:
    _authorize(db, user)
    audit_data = db.scalar(select(AuditEvent.after).where(
        AuditEvent.entity_type == _BATCH_ENTITY, AuditEvent.entity_id == str(batch_id),
        AuditEvent.action == _BATCH_ACTION, AuditEvent.actor_id == user.id))
    if audit_data is None:
        raise DomainError('NOT_FOUND', 'Импорт каталога не найден', 404)
    counts = dict(db.execute(select(OutboxEvent.status, func.count()).where(
        OutboxEvent.kind == site_events.KIND, OutboxEvent.event_key.startswith(f'{_EVENT_PREFIX}{batch_id}:'))
        .group_by(OutboxEvent.status)).tuples().all())
    pending = int(counts.get('pending', 0) + counts.get('running', 0))
    published = int(counts.get('succeeded', 0))
    # A missing queue entry must be visible to the manager, never counted as a publication.
    failed = max(int(counts.get('failed', 0)), int(audit_data['queued']) - pending - published)
    return BatchStatus(pending=pending, published=published, failed=failed)
