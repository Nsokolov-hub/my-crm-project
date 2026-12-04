"""Events of the CRM to the site (flow F2, TZ of the site 9.3).

The site never reads the CRM: what it must know comes as signed events through the outbox and its worker, with
retries. A change is noticed where it is written to the database (``before_flush``), so every path that moves a
request between stages or edits a manufacturer emits its event without being taught to:

- ``site_request.assigned`` / ``converted`` / ``rejected`` — the fate of a site request;
- ``request.stage_changed`` / ``request.closed`` — stages of a CRM request made from a site request; the site
  turns them into offline conversions of Yandex Metrika and GA4 (F3); ``sale_confirmed`` carries the revenue;
- ``request.payment_received`` / ``request.payment_refunded`` — confirmed money facts, separate from a sale;
- ``product.upserted`` — a nomenclature marked «Публиковать на сайте» (F4): the site makes a draft card;
- ``manufacturer.upserted`` / ``manufacturer.merged`` — the registry changed (F5 without waiting for the night).

Clients, contacts and line prices never leave the CRM: events carry ids, stages, catalogue fields and aggregate
sale/payment amounts only. Each event is POSTed to SITE_EVENTS_URL with ``X-CRM-Event-Id``, ``X-CRM-Timestamp`` and
``X-CRM-Signature: sha256=HMAC(SITE_EVENTS_SECRET, "<timestamp>.<body>")``.
"""

import hashlib
import hmac
import json
import time
from decimal import Decimal, InvalidOperation
from typing import Any
from uuid import uuid4

import httpx
from sqlalchemy import event, inspect, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.db import as_utc, utcnow
from app.core.errors import DomainError
from app.core.models import OutboxEvent

KIND = 'site.event'
STOCK_PRODUCT_IMPORTED = 'stock.product_imported'
# Fields of a nomenclature the site's card is made of; the site's own id coming back changes nothing to send.
PRODUCT_FIELDS = ('name', 'article', 'manufacturer_id', 'manufacturer', 'purity', 'cas', 'active', 'publish_to_site')
SITE_REQUEST_EVENTS = {'in_work': 'site_request.assigned', 'converted': 'site_request.converted',
                       'rejected': 'site_request.rejected'}


def enabled() -> bool:
    return bool(settings.site_events_url and settings.site_events_secret)


def emit(session: Session, kind: str, key: str, data: dict[str, Any]) -> None:
    """Queue one event; the key makes a repeat of the same change one event."""
    if not enabled():
        return
    # One transaction can flush the same fact several times: approving fulfillment sets the
    # sale timestamp before recalculation moves the commercial stage. Keep the first event,
    # including when a concurrent transaction has already queued the same fact.
    connection = session.connection()
    insert = pg_insert if connection.dialect.name == 'postgresql' else sqlite_insert
    connection.execute(insert(OutboxEvent).values(
        event_key=f'site-event:{kind}:{key}'[:200], kind=KIND,
        payload={'id': str(uuid4()), 'type': kind, 'occurred_at': utcnow().isoformat(), 'data': data},
    ).on_conflict_do_nothing(index_elements=[OutboxEvent.event_key]))


def changed(row: Any, field: str) -> bool:
    return bool(inspect(row).attrs[field].history.has_changes())


def revenue(session: Session, request_id: str) -> dict[str, Any] | None:
    """The sum of the request's current invoice (or, without one, of its latest proposal)."""
    from app.commerce.models import CommercialDocument

    for kind in ('invoice', 'proposal'):
        doc = session.scalar(select(CommercialDocument).where(
            CommercialDocument.request_id == request_id, CommercialDocument.kind == kind,
            CommercialDocument.status.not_in(('cancelled', 'superseded', 'replaced')))
            .order_by(CommercialDocument.created_at.desc()).limit(1))
        if doc is not None:
            return {'amount': str(Decimal(doc.total).quantize(Decimal('0.01'))), 'currency': doc.currency}
    return None


@event.listens_for(Session, 'before_flush')
def _collect(session: Session, _context: Any, _instances: Any) -> None:
    if not enabled():
        return
    from app.commerce.models import Manufacturer, Payment, PaymentReversal
    from app.crm.models import Nomenclature, Packing
    from app.crm.models import Request as CRMRequest
    from app.integrations.models import SiteRequest

    touched_nomenclatures: set[str] = set()
    for row in [*session.new, *session.dirty]:
        if isinstance(row, SiteRequest) and (row in session.new or changed(row, 'status')):
            kind = SITE_REQUEST_EVENTS.get(row.status)
            if kind:
                emit(session, kind, f'{row.id}:{row.status}', {
                    'site_request_id': row.site_request_id, 'crm_site_request_id': row.id, 'status': row.status,
                    'crm_request_id': row.request_id})
        elif isinstance(row, CRMRequest) and row not in session.new:
            if changed(row, 'commercial_stage') or changed(row, 'sale_confirmed_at') or changed(row, 'closed_at'):
                _request_events(session, row)
        elif isinstance(row, Payment) and row.status == 'confirmed':
            if row in session.new or changed(row, 'status'):
                payment_event(session, row)
        elif isinstance(row, PaymentReversal) and row in session.new and row.kind in ('refund', 'correction'):
            payment = session.get(Payment, row.payment_id)
            if payment is not None and payment.status == 'confirmed':
                payment_event(session, payment, refund=row)
        elif isinstance(row, Nomenclature):
            if row in session.new or any(changed(row, field) for field in PRODUCT_FIELDS):
                touched_nomenclatures.add(row.id)
        elif isinstance(row, Packing):
            touched_nomenclatures.add(row.nomenclature_id)
        elif isinstance(row, Manufacturer) and row not in session.new:
            if changed(row, 'merged_into_id') and row.merged_into_id:
                emit(session, 'manufacturer.merged', f'{row.id}:{row.merged_into_id}',
                     {'id': row.id, 'merged_into_id': row.merged_into_id})
            elif session.is_modified(row, include_collections=False):
                emit(session, 'manufacturer.upserted', f'{row.id}:{utcnow().timestamp()}', {'id': row.id})
    for nomenclature_id in touched_nomenclatures:
        if nomenclature_id in session.info.get('stock_import_products', ()):
            continue  # The explicitly approved stock event carries exact pack SKUs and source references.
        row = session.get(Nomenclature, nomenclature_id) if nomenclature_id else None
        if row is not None and (row.publish_to_site or (row not in session.new and changed(row, 'publish_to_site'))):
            emit(session, 'product.upserted', f'{row.id}:{utcnow().timestamp()}', product_payload(session, row))


def request_origin(session: Session, request_id: str) -> Any:
    from app.integrations.models import SiteRequest

    return session.scalar(select(SiteRequest).where(SiteRequest.request_id == request_id)
                          .order_by(SiteRequest.submitted_at, SiteRequest.id).limit(1))


def _request_events(session: Session, row: Any) -> None:
    origin = request_origin(session, row.id)
    if origin is None:
        return
    base = {'site_request_id': origin.site_request_id, 'crm_request_id': row.id, 'crm_request_number': row.number}
    if row.closed_at is not None and changed(row, 'closed_at'):
        emit(session, 'request.closed', f'{row.id}:closed:{row.closed_at.isoformat()}',
             {**base, 'stage': row.commercial_stage, 'lost': bool(row.loss_reason)})
        return
    stage = 'sale_confirmed' if row.sale_confirmed_at is not None and changed(row, 'sale_confirmed_at') \
        else row.commercial_stage
    data: dict[str, Any] = {**base, 'stage': stage}
    if stage == 'sale_confirmed':
        data['revenue'] = revenue(session, row.id)
    # The timestamp identifies a sale across flushes. Ordinary stages may be reached again
    # after a return for revision, so each request revision gets its own stage event.
    revision = as_utc(row.sale_confirmed_at).isoformat() if stage == 'sale_confirmed' and row.sale_confirmed_at else row.version
    emit(session, 'request.stage_changed', f'{row.id}:{stage}:{revision}', data)


def payment_event(session: Session, payment: Any, *, refund: Any = None) -> None:
    """Confirmed money registered against a request, independently from its sale stage/allocations."""
    from app.crm.models import Request

    origin = request_origin(session, payment.request_id)
    request = session.get(Request, payment.request_id)
    if origin is None or request is None or not payment.confirmed_at:
        return
    base = {'site_request_id': origin.site_request_id, 'crm_request_id': request.id,
            'crm_request_number': request.number}
    if refund is not None:
        # New Entity defaults are normally assigned by flush; the immutable fact needs its ID already.
        if not refund.id:
            refund.id = str(uuid4())
        if not refund.created_at:
            refund.created_at = utcnow()
        emit(session, 'request.payment_refunded', refund.id, {**base, 'refund': {
            'id': refund.id, 'payment_id': payment.id, 'amount': format(refund.amount, 'f'),
            'currency': payment.currency, 'kind': refund.kind,
            'refunded_at': as_utc(refund.created_at).isoformat()}})
    else:
        if not payment.id:
            payment.id = str(uuid4())
        emit(session, 'request.payment_received', payment.id, {**base, 'payment': {
            'id': payment.id, 'amount': format(payment.amount, 'f'), 'currency': payment.currency,
            'confirmed_at': as_utc(payment.confirmed_at).isoformat()}})


def product_payload(session: Session, row: Any) -> dict[str, Any]:
    """The catalogue fields of a position, without prices, suppliers or clients."""
    from app.commerce.models import Manufacturer
    from app.crm.models import Packing

    maker = session.get(Manufacturer, row.manufacturer_id) if row.manufacturer_id else None
    packings = [p.display_name for p in session.scalars(
        select(Packing).where(Packing.nomenclature_id == row.id, Packing.active.is_(True))
        .order_by(Packing.value))]
    return {'crm_product_id': row.id, 'site_product_id': row.site_product_id, 'publish': bool(row.publish_to_site),
            'active': bool(row.active), 'brand': maker.name if maker else row.manufacturer,
            'crm_manufacturer_id': row.manufacturer_id, 'catalog_number': row.article, 'name': row.name,
            'cas': row.cas, 'purity': row.purity, 'packagings': packings}


def sign(timestamp: str, body: bytes) -> str:
    return 'sha256=' + hmac.new(settings.site_events_secret.encode(), timestamp.encode() + b'.' + body,
                                hashlib.sha256).hexdigest()


def http_client() -> httpx.Client:
    """Replaced in tests with a client on a mock transport."""
    return httpx.Client(timeout=15)


def stock_target(session: Session, data: dict[str, Any]) -> Any:
    """Lock the approved CRM identity while the site applies its own source checks."""
    from app.crm.models import Nomenclature, Packing

    expected, expected_packs = data.get('crm_identity'), data.get('crm_packings')
    row = session.scalar(select(Nomenclature).where(Nomenclature.id == data.get('crm_product_id')).with_for_update()
                         .execution_options(populate_existing=True))
    changed = DomainError('STOCK_IMPORT_CRM_CHANGED', 'Номенклатура или фасовка изменилась после подтверждения', 422)
    if not row or not row.active or not row.publish_to_site or not isinstance(expected, dict) or any(
            expected.get(key) != getattr(row, key) for key in ('article', 'cas', 'manufacturer_id', 'site_product_id')):
        raise changed
    if not isinstance(expected_packs, list) or not 1 <= len(expected_packs) <= 200:
        raise changed
    try:
        agreed = {pack['id']: (Decimal(pack['value']), pack['unit']) for pack in expected_packs}
    except (InvalidOperation, KeyError, TypeError, ValueError):
        raise changed from None
    if not all(isinstance(key, str) for key in agreed) or len(agreed) != len(expected_packs):
        raise changed
    packings = session.scalars(select(Packing).where(Packing.id.in_(agreed), Packing.nomenclature_id == row.id,
                               Packing.active.is_(True)).order_by(Packing.id).with_for_update()
                               .execution_options(populate_existing=True))
    if agreed != {pack.id: (pack.value, pack.unit) for pack in packings}:
        raise changed
    return row


def deliver(session: Session, outbox: OutboxEvent) -> None:
    """POST the event to the site; 2xx — done; 400/404/410/422 — the event is wrong (no retry); else a retry."""
    if not enabled():
        raise DomainError('SITE_EVENTS_DISABLED', 'Отправка событий на сайт выключена', 503)
    event_type = outbox.payload.get('type')
    stock = stock_target(session, outbox.payload['data']) if event_type == STOCK_PRODUCT_IMPORTED else None
    body = json.dumps(outbox.payload, ensure_ascii=False, separators=(',', ':')).encode()
    stamp = str(int(time.time()))
    headers = {'Content-Type': 'application/json', 'X-CRM-Event-Id': str(outbox.payload.get('id')),
               'X-CRM-Timestamp': stamp, 'X-CRM-Signature': sign(stamp, body)}
    try:
        with http_client() as client:
            response = client.post(settings.site_events_url, content=body, headers=headers)
    except httpx.HTTPError:
        raise DomainError('SITE_UNREACHABLE', 'Сайт не отвечает', 503) from None
    if response.status_code < 300:
        answer = response.json() if response.content else {}
        site_product_id = answer.get('site_product_id') if isinstance(answer, dict) else None
        if event_type == STOCK_PRODUCT_IMPORTED and not site_product_id:
            raise DomainError('SITE_IMPORT_NOT_CONFIRMED', 'Сайт не подтвердил импорт карточки', 503)
        if stock is not None:
            if not isinstance(site_product_id, str) or not 1 <= len(site_product_id) <= 100 or \
                    stock.site_product_id not in (None, site_product_id):
                raise DomainError('SITE_IMPORT_LINK_CONFLICT', 'Сайт вернул карточку с другой связью', 422)
            stock.site_product_id = site_product_id
        elif event_type == 'product.upserted' and site_product_id:
            remember_site_product(session, str(outbox.payload['data'].get('crm_product_id')), str(site_product_id))
        return
    if response.status_code in (400, 404, 410, 422):
        raise DomainError('SITE_REFUSED', f'Сайт отклонил событие: {response.status_code}', 422)
    # 401/403: the key or the address list differs between the two sides — retried, so fixing the settings heals it.
    raise DomainError('SITE_UNAVAILABLE', f'Сайт ответил {response.status_code}', 503)


def remember_site_product(session: Session, nomenclature_id: str, site_product_id: str) -> None:
    """The site's card of the position, so the next event and the request items point to it."""
    from app.crm.models import Nomenclature

    row = session.get(Nomenclature, nomenclature_id)
    if row is not None and row.site_product_id != site_product_id:
        row.site_product_id = site_product_id
