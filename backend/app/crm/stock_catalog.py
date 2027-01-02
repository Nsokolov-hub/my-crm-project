"""Stock catalogue over the site's existing signed CRM channel."""

import hashlib
import json
import time
from datetime import datetime
from decimal import Decimal
from typing import Any, Literal

import httpx
from fastapi import APIRouter, Header, Query, Response
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from app.core.config import settings
from app.core.db import DB, as_utc
from app.core.errors import DomainError
from app.core.security import Actor, can, require_permission
from app.core.service import audit, idem
from app.integrations import site_events

from .stock_catalog_exports import ClientCatalogRow, client_workbook, internal_workbook

router = APIRouter(tags=['Каталог наличия'])
MAX_EXPORT_ROWS = 20_000
XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'


class StockOffer(BaseModel):
    source: str
    source_name: str
    offer_id: str
    external_id: str | None = None
    catalog_number: str | None = None
    pack: str | None = None
    site_packaging_id: str | None = None
    match: str = ''
    seen_at: datetime | None = None
    valid_until: datetime | None = None
    quantity: int | str | None = None
    last_quantity: int | None = None
    last_quantity_at: datetime | None = None
    price_amount: Decimal | None = Field(default=None, gt=0)
    price_currency: str | None = Field(default=None, pattern=r"^[A-Z]{3}$")
    price_label: str | None = Field(default=None, max_length=60)
    price_at: datetime | None = None
    url: str | None = None


class StockMatchSuggestion(BaseModel):
    product_id: str
    article: str
    name: str
    cas: str
    score: float = Field(ge=0, le=1)
    pack_match: bool
    packaging: list[str] = Field(default_factory=list, max_length=3)
    requires_review: Literal[True] = True


class StockItem(BaseModel):
    id: str
    product_id: str | None = None
    packaging_id: str | None = None
    name: str
    article: str | None = None
    cas: str | None = None
    manufacturer: str | None = None
    purity: str | None = None
    packaging: str = ''
    availability: Literal['in_stock', 'unknown', 'on_order']
    checked_at: datetime | None = None
    product_url: str | None = None
    origin: str | None = None
    offers: list[StockOffer] = Field(default_factory=list)
    fresh: bool | None = None
    reason: str | None = None
    import_candidate: dict[str, Any] | None = None
    match_suggestions: list[StockMatchSuggestion] = Field(default_factory=list, max_length=5)


class StockSource(BaseModel):
    id: str
    name: str
    status: str
    reason: str = ''
    last_check: dict[str, Any] | None = None
    stock_mode: str | None = None
    stock_enabled: bool | None = None
    url: str | None = None
    integration: str | None = None
    feed_enabled: bool | None = None
    schedule: dict[str, Any] | None = None


class SiteStockPage(BaseModel):
    as_of: datetime
    items: list[StockItem] = Field(max_length=200)
    next_cursor: str | None = None
    has_more: bool
    total: int | None = None
    sources: list[StockSource] = Field(default_factory=list)


class StockCatalogPage(SiteStockPage):
    can_review: bool


class StockMatchPage(BaseModel):
    items: list[StockMatchSuggestion] = Field(max_length=5)


def url() -> str:
    base = settings.site_events_url.rstrip('/')
    return (base[:-len('/events')] if base.endswith('/events') else base) + '/stock'


def http_client() -> httpx.Client:
    return httpx.Client(timeout=httpx.Timeout(20, connect=3))


def ask_json(endpoint: str, **fields: Any) -> Any:
    if not site_events.enabled():
        raise DomainError('SITE_LINK_DISABLED', 'Связь с сайтом не настроена (SITE_EVENTS_URL и SITE_EVENTS_SECRET)',
                          503)
    body = json.dumps(fields, ensure_ascii=False, separators=(',', ':')).encode()
    stamp = str(int(time.time()))
    headers = {'Content-Type': 'application/json', 'X-CRM-Timestamp': stamp,
               'X-CRM-Signature': site_events.sign(stamp, body)}
    try:
        with http_client() as client:
            response = client.post(endpoint, content=body, headers=headers)
    except httpx.HTTPError:
        raise DomainError('SITE_UNREACHABLE', 'Сайт не отвечает. Повторите загрузку каталога', 503) from None
    try:
        data = response.json()
    except ValueError:
        data = {}
    if response.status_code in (401, 403):
        raise DomainError('SITE_LINK_REFUSED', 'Сайт не принял запрос CRM: проверьте ключ связи и разрешённые адреса',
                          503)
    if response.status_code >= 300:
        detail = data if isinstance(data, dict) else {}
        raise DomainError(str(detail.get('code') or 'SITE_UNAVAILABLE'),
                          str(detail.get('message') or 'Каталог сайта временно недоступен'),
                          response.status_code if response.status_code in (409, 422) else 503,
                          detail.get('field'))
    return data


def ask(**fields: Any) -> SiteStockPage:
    try:
        return SiteStockPage.model_validate(ask_json(url(), **fields))
    except ValidationError:
        raise DomainError('SITE_STOCK_INVALID', 'Сайт вернул неполный каталог. Повторите загрузку', 503) from None


def query_fields(mode: str, q: str, source: str, brand: str, as_of: datetime | None) -> dict[str, Any]:
    return {'mode': mode, 'q': q.strip(), 'source': source.strip(), 'brand': brand.strip(),
            **({'as_of': as_utc(as_of).isoformat()} if as_of else {})}


def authorize(db: DB, user: Actor, audience: str, mode: str, source: str) -> None:
    require_permission(db, user, 'catalog.read')
    if audience == 'internal' or mode != 'catalog' or source:
        require_permission(db, user, 'clients.read')
    if audience == 'client' and mode != 'catalog':
        raise DomainError('STOCK_REVIEW_INTERNAL', 'Позиции на проверке доступны только во внутреннем файле', 422)


def public_item(row: StockItem) -> StockItem:
    # Build a new object from canonical public product fields. Supplier evidence is never copied.
    return StockItem(id=row.id, product_id=row.product_id, packaging_id=row.packaging_id,
                     name=row.name, article=row.article, cas=row.cas, manufacturer=row.manufacturer,
                     purity=row.purity, packaging=row.packaging, availability=row.availability,
                     checked_at=row.checked_at, product_url=row.product_url)


def all_rows(fields: dict[str, Any]) -> tuple[datetime, list[StockItem]]:
    """Export every matching page at one as-of time. Never silently truncate an export."""
    rows: list[StockItem] = []
    seen_ids: set[str] = set()
    seen_cursors: set[str] = set()
    cursor = None
    at: datetime | None = None
    while True:
        page = ask(**{**fields, 'include_sources': False}, cursor=cursor, limit=200)
        if at is None:
            at = as_utc(page.as_of)
            fields = {**fields, 'as_of': at.isoformat()}
        elif as_utc(page.as_of) != at:
            raise DomainError('STOCK_VIEW_CHANGED', 'Каталог изменился при выгрузке. Повторите экспорт', 409)
        for row in page.items:
            key = f'{row.product_id}:{row.packaging_id}' if fields['mode'] != 'review' else row.id
            if key in seen_ids:
                raise DomainError('STOCK_PAGE_REPEATED', 'Сайт повторил позиции каталога. Повторите экспорт', 503)
            seen_ids.add(key)
            rows.append(row)
        if len(rows) > MAX_EXPORT_ROWS or len(rows) == MAX_EXPORT_ROWS and page.has_more:
            raise DomainError('STOCK_EXPORT_TOO_LARGE',
                              'Больше 20 000 позиций. Уточните поиск или производителя и повторите выгрузку', 422)
        if not page.has_more:
            return at, rows
        if not page.items or not page.next_cursor or page.next_cursor in seen_cursors:
            raise DomainError('STOCK_PAGE_INVALID', 'Сайт не вернул следующую страницу каталога', 503)
        cursor = page.next_cursor
        seen_cursors.add(cursor)


@router.get('/stock-catalog', response_model=StockCatalogPage, response_model_exclude_none=True)
def listing(
    user: Actor, db: DB, mode: Literal['catalog', 'review', 'recheck'] = 'catalog',
    audience: Literal['client', 'internal'] = 'client', q: str = Query('', max_length=200),
    source: str = Query('', max_length=30), brand: str = Query('', max_length=200),
    cursor: str | None = Query(None, max_length=4096), limit: int = Query(50, ge=1, le=200),
    as_of: datetime | None = None,
) -> StockCatalogPage:
    authorize(db, user, audience, mode, source)
    can_review = can(db, user, 'clients.read')
    db.rollback()  # Return the read connection before waiting for the site's API.
    page = ask(**query_fields(mode, q, source, brand, as_of), cursor=cursor, limit=limit)
    if audience == 'client' and mode == 'catalog':
        page = page.model_copy(update={'items': [public_item(row) for row in page.items], 'sources': []})
    return StockCatalogPage(**page.model_dump(), can_review=can_review)


@router.get('/stock-catalog/match-suggestions', response_model=StockMatchPage)
def match_suggestions(user: Actor, db: DB,
                      offer_id: str = Query(..., pattern=r'^[A-Za-z0-9_-]{1,36}$')) -> StockMatchPage:
    authorize(db, user, 'internal', 'review', '')
    db.rollback()
    page = ask(mode='review', selected_ids=[offer_id], limit=1, include_sources=False, include_suggestions=True)
    row = next((item for item in page.items if item.id == offer_id), None)
    return StockMatchPage(items=row.match_suggestions if row else [])


@router.get('/stock-catalog/export.xlsx')
def export(
    user: Actor, db: DB, audience: Literal['client', 'internal'] = 'client',
    mode: Literal['catalog', 'review', 'recheck'] = 'catalog', q: str = Query('', max_length=200),
    source: str = Query('', max_length=30), brand: str = Query('', max_length=200),
    as_of: datetime | None = None,
) -> Response:
    authorize(db, user, audience, mode, source)
    require_permission(db, user, 'exports.download')
    db.rollback()
    at, rows = all_rows(query_fields(mode, q, source, brand, as_of))
    if mode == 'recheck' and any(row.availability != 'unknown' or row.fresh is not False for row in rows):
        raise DomainError('STOCK_VIEW_CHANGED', 'Данные поставщика изменились. Обновите список', 409)
    if audience == 'client':
        # The generator cannot see source names, URLs, private notes, IDs or procurement data.
        public = [ClientCatalogRow(name=row.name, article=row.article or '', cas=row.cas or '',
                                   manufacturer=row.manufacturer or '', purity=row.purity or '',
                                   packaging=row.packaging)
                  for row in rows if row.availability == 'in_stock']
        content = client_workbook(public, at, q=q.strip(), brand=brand.strip())
    else:
        if sum(max(1, len(row.offers)) for row in rows) > MAX_EXPORT_ROWS:
            raise DomainError('STOCK_EXPORT_TOO_LARGE',
                              'Больше 20 000 строк предложений. Уточните фильтры и повторите выгрузку', 422)
        content = internal_workbook([row.model_dump() for row in rows], at, mode=mode,
                                    q=q.strip(), brand=brand.strip(), source=source.strip())
    audit(db, user, 'stock_catalog', 'export', 'exported',
          after={'audience': audience, 'mode': mode, 'count': len(rows), 'as_of': at.isoformat(),
                 'q': q.strip(), 'brand': brand.strip(), 'source': source.strip()})
    name = f'ogk-stock-{audience}-{at.date().isoformat()}.xlsx'
    return Response(content, media_type=XLSX,
                    headers={'Content-Disposition': f'attachment; filename="{name}"', 'Cache-Control': 'no-store'})


class SourcePolicy(BaseModel):
    model_config = ConfigDict(extra='forbid')
    pause_seconds: float | None = Field(default=None, ge=2, le=60, strict=True, allow_inf_nan=False)
    every_days: float | None = Field(default=None, ge=0.25, le=30, strict=True, allow_inf_nan=False)
    refresh_hours: float | None = Field(default=None, ge=0.5, le=24, strict=True, allow_inf_nan=False)
    priority: int | None = Field(default=None, ge=0, le=10, strict=True)


class QualityPolicy(BaseModel):
    model_config = ConfigDict(extra='forbid')
    quality_min_rows: int = Field(ge=2, le=10_000, strict=True)
    quality_loss_ratio: float = Field(ge=0.05, le=1, strict=True, allow_inf_nan=False)
    quality_price_ratio: float = Field(ge=0.05, le=10, strict=True, allow_inf_nan=False)
    quality_quantity_ratio: float = Field(default=10, ge=2, le=1000, strict=True, allow_inf_nan=False)


class SupplierCommand(BaseModel):
    model_config = ConfigDict(extra='forbid')
    action: Literal['configure', 'run', 'cancel', 'quality', 'review']
    source: str | None = Field(default=None, max_length=30)
    lane: Literal['discovery', 'refresh'] = 'discovery'
    enabled: bool | None = None
    feed_enabled: bool | None = None
    policy: SourcePolicy | None = None
    quality: QualityPolicy | None = None
    issue_id: str | None = Field(default=None, min_length=1, max_length=36)
    approve: bool | None = None


class SupplierManagementPage(BaseModel):
    enabled: bool
    settings: dict[str, Any]
    sources: dict[str, dict[str, Any]]
    sourceState: dict[str, dict[str, Any]]
    runHistory: list[dict[str, Any]]
    running: dict[str, Any] | None = None
    last: dict[str, Any] | None = None
    refresh: dict[str, Any]
    refreshSources: list[str]
    configurableSources: list[str]
    commands: dict[str, dict[str, list[str]]]
    changes: list[dict[str, Any]] = Field(max_length=50)
    issues: list[dict[str, Any]] = Field(max_length=50)


class SupplierCommandResult(BaseModel):
    changed: bool
    review: dict[str, Any] | None = None


@router.get('/stock-catalog/management', response_model=SupplierManagementPage)
def supplier_management(user: Actor, db: DB, source: str | None = Query(None, max_length=30)) -> SupplierManagementPage:
    authorize(db, user, 'internal', 'catalog', '')
    require_permission(db, user, 'admin.settings')
    db.rollback()
    try:
        return SupplierManagementPage.model_validate(ask_json(url() + '-management', source=source))
    except ValidationError:
        raise DomainError('SITE_STOCK_INVALID', 'Сайт вернул неполные данные управления источниками', 503) from None


@router.post('/stock-catalog/management', response_model=SupplierCommandResult)
def supplier_command(body: SupplierCommand, user: Actor, db: DB,
                     idempotency_key: str | None = Header(default=None)) -> dict[str, Any]:
    authorize(db, user, 'internal', 'catalog', '')
    require_permission(db, user, 'admin.settings')
    payload = body.model_dump(mode='json', exclude_unset=True)

    def operation() -> dict[str, Any]:
        request_id = hashlib.sha256(f'supplier-management:{user.id}:{idempotency_key}'.encode()).hexdigest()
        answer = ask_json(url() + '-management', command=payload, actor=user.id, request_id=request_id)
        try:
            result = SupplierCommandResult.model_validate(answer).model_dump(mode='json')
        except ValidationError:
            raise DomainError('SITE_STOCK_INVALID', 'Сайт не подтвердил операцию', 503) from None
        audit(db, user, 'supplier_parser', body.source or body.issue_id or 'all', body.action,
              after={'command': payload, 'changed': result['changed']})
        return result

    return idem(db, user, idempotency_key, 'supplier-management', payload, operation)
