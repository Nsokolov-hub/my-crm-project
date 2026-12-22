"""Permission-scoped CRM facts and deterministic comparison of extracted quotes."""

import re
from collections import defaultdict
from decimal import Decimal, InvalidOperation, localcontext
from typing import Any

from sqlalchemy import distinct, func, or_, select
from sqlalchemy.orm import Session

from app.assistant.access import check_procurement
from app.assistant.lead_time import lead_days
from app.commerce.calculator import UNITS as CONVERSION_UNITS
from app.commerce.calculator import convert
from app.commerce.models import CommercialDocument, Payment, PaymentReversal
from app.commerce.payments import invoice_balance
from app.commerce.rates import in_rubles, profile_rates
from app.core.models import User
from app.core.security import check_client, client_predicate, request_predicate
from app.crm.common import party_ids
from app.crm.models import Counterparty, Currency, Nomenclature, Packing, ProductGroup, Request, RequestItem
from app.crm.table_imports import UNITS as IMPORT_UNITS
from app.crm.text_search import normalize

HISTORY_LIMIT = 25
RECURRING_ITEMS_LIMIT = 12
PAYMENT_TERM_FIELDS = ('prepayment_percent', 'deferred_percent', 'deferred_days', 'deferred_start_event')
PACKING_UNITS = {
    **{unit: canonical for unit, canonical in IMPORT_UNITS.items() if unit not in ('set', 'pack')},
    'gm': 'g', 'gms': 'g', 'гр': 'g', 'грамм': 'g', 'ltr': 'l', 'литр': 'l', 'л': 'l',
    'pc': 'pcs', 'piece': 'pcs', 'pieces': 'pcs', 'уп': 'pcs', 'фл': 'pcs', 'амп': 'pcs',
    'vial': 'pcs', 'vials': 'pcs', 'bottle': 'pcs', 'bottles': 'pcs',
    'мг': 'mg', 'кг': 'kg',
}
PACKING_PATTERN = re.compile(r'([0-9]+(?:[.,][0-9]+)?)\s*([a-zа-яё]+)\.?', re.IGNORECASE)
CAS_DASHES = str.maketrans({'‐': '-', '‑': '-', '–': '-', '—': '-'})
DECIMAL_PATTERN = re.compile(r'[0-9]+(?:[.,][0-9]+)?')


def _recent_terms_and_invoices(
    db: Session, request_ids: list[str]
) -> tuple[dict[str, list[dict]], dict[str, list[dict]]]:
    terms: dict[str, list[dict]] = defaultdict(list)
    invoices: dict[str, list[dict]] = defaultdict(list)
    ranked = select(
        CommercialDocument.id,
        func.row_number().over(
            partition_by=(CommercialDocument.request_id, CommercialDocument.kind),
            order_by=(CommercialDocument.created_at.desc(), CommercialDocument.id.desc()),
        ).label('position'),
    ).where(
        CommercialDocument.request_id.in_(request_ids),
        CommercialDocument.kind.in_(('invoice', 'proposal')),
        CommercialDocument.status != 'cancelled',
    ).subquery()
    documents = db.scalars(
        select(CommercialDocument)
        .join(ranked, ranked.c.id == CommercialDocument.id)
        .where(ranked.c.position <= 2)
        .order_by(CommercialDocument.created_at.desc(), CommercialDocument.id.desc())
    )
    for document in documents:
        snapshot = document.snapshot or {}
        number = snapshot.get('display_number') or document.number
        payment_terms = snapshot.get('payment_terms')
        if isinstance(payment_terms, dict) and payment_terms:
            terms[document.request_id].append({
                'document_id': document.id,
                'document_number': number,
                'document_kind': document.kind,
                **{field: payment_terms.get(field) for field in PAYMENT_TERM_FIELDS},
            })
        if document.kind == 'invoice':
            balance = invoice_balance(db, document)
            invoices[document.request_id].append({
                'id': document.id, 'number': number, 'status': balance['payment_status'],
                'currency': document.currency, 'paid': balance['paid'], 'remaining': balance['remaining'],
            })
    return terms, invoices


def _payment_totals(db: Session, request_ids: list[str]) -> list[dict]:
    refunds = select(
        PaymentReversal.payment_id,
        func.sum(PaymentReversal.amount).label('amount'),
    ).join(Payment, Payment.id == PaymentReversal.payment_id).where(
        Payment.request_id.in_(request_ids),
        PaymentReversal.kind.in_(('refund', 'correction')),
    ).group_by(PaymentReversal.payment_id).subquery()
    rows = db.execute(select(
        Payment.currency, func.sum(Payment.amount - func.coalesce(refunds.c.amount, 0)), func.count(Payment.id),
    ).outerjoin(refunds, refunds.c.payment_id == Payment.id).where(
        Payment.request_id.in_(request_ids), Payment.status == 'confirmed',
    ).group_by(Payment.currency).order_by(Payment.currency))
    return [{'currency': currency, 'confirmed_amount': str(amount), 'count': count} for currency, amount, count in rows]


def client_summary(db: Session, user: User, client_id: str) -> dict[str, Any]:
    """Include only visible requests and apply the financial scope to the payment facts."""
    client = check_client(db, user, client_id)
    visible = list(db.scalars(
        select(Request).where(
            Request.client_id.in_(party_ids(db, client_id)),
            Request.archived.is_(False),
            Request.is_test.is_(False),
            request_predicate(db, user),
        ).order_by(Request.created_at.desc(), Request.id.desc()).limit(HISTORY_LIMIT + 1)
    ))
    requests = visible[:HISTORY_LIMIT]
    request_ids = [request.id for request in requests]
    financial_ids = list(db.scalars(select(Request.id).where(
        Request.id.in_(request_ids), request_predicate(db, user, 'finance.calculations.read'),
    ))) if request_ids else []
    terms, invoices = _recent_terms_and_invoices(db, financial_ids) if financial_ids else ({}, {})

    name = func.coalesce(Nomenclature.name, func.substr(RequestItem.description, 1, 250))
    article = func.coalesce(Nomenclature.article, RequestItem.article)
    cas = func.coalesce(Nomenclature.cas, RequestItem.cas)
    count = func.count(distinct(RequestItem.request_id))
    repeating = db.execute(
        select(name, article, cas, count)
        .outerjoin(Nomenclature, Nomenclature.id == RequestItem.nomenclature_id)
        .where(
            RequestItem.request_id.in_(request_ids),
            RequestItem.archived.is_(False),
            RequestItem.quote_only.is_(False),
        )
        .group_by(RequestItem.nomenclature_id, name, article, cas)
        .having(count > 1)
        .order_by(count.desc(), name, article, cas)
        .limit(RECURRING_ITEMS_LIMIT)
    ) if request_ids else ()
    return {
        'client_name': client.name,
        'history_limited': len(visible) > HISTORY_LIMIT,
        'financial_details_available': bool(financial_ids),
        'requests': [{
            'id': request.id, 'number': request.number, 'title': request.title,
            'stage': request.commercial_stage, 'created_at': request.created_at.isoformat(),
            'payment_terms': terms.get(request.id, []), 'invoice_statuses': invoices.get(request.id, []),
        } for request in requests],
        'recurring_items': [{
            'name': title, 'article': sku, 'cas': registry_number, 'requests_count': request_count,
        } for title, sku, registry_number, request_count in repeating],
        'payments': _payment_totals(db, financial_ids) if financial_ids else [],
    }


def _key(value: str | None) -> str:
    return (value or '').strip().casefold()


def _cas(value: str | None) -> str:
    return ''.join(_key(value).translate(CAS_DASHES).split())


def _decimal(value: str | int | None, *, positive: bool = False) -> Decimal | None:
    """Accept an explicit decimal only. Totals, scientific notation and inferred values need review."""
    text = str(value).strip()
    if len(text) > 25 or not DECIMAL_PATTERN.fullmatch(text):
        return None
    amount = Decimal(text.replace(',', '.'))
    _, digits, exponent = amount.as_tuple()
    places = 6 if positive else 8
    if not isinstance(exponent, int):
        return None
    if len(digits) + exponent > 24 - places or -exponent > places or positive and amount <= 0:
        return None
    return amount


def _catalog_lookup(db: Session, items: list[dict]) -> tuple[dict, dict, dict]:
    names = {(item.get('name') or '').strip() for item in items} - {''}
    articles = {(item.get('article') or '').strip() for item in items} - {''}
    cas_numbers = {_cas(item.get('cas')) for item in items} - {''}
    cas_column = func.replace(func.trim(Nomenclature.cas), ' ', '')
    for dash in CAS_DASHES:
        cas_column = func.replace(cas_column, chr(dash), '-')
    products = list(db.scalars(select(Nomenclature).where(
        Nomenclature.active.is_(True),
        or_(func.trim(Nomenclature.name).in_(names),
            func.lower(func.trim(Nomenclature.name)).in_({_key(name) for name in names}),
            func.trim(Nomenclature.article).in_(articles),
            func.lower(func.trim(Nomenclature.article)).in_({_key(article) for article in articles}),
            cas_column.in_(cas_numbers)),
    ).order_by(Nomenclature.name, Nomenclature.id)))
    keys: dict[tuple[str, str], list[str]] = defaultdict(list)
    for product in products:
        keys['name', _key(product.name)].append(product.id)
        keys['article', _key(product.article)].append(product.id)
        keys['cas', _cas(product.cas)].append(product.id)
    packs: dict[str, list[Packing]] = defaultdict(list)
    for pack in db.scalars(select(Packing).where(
        Packing.nomenclature_id.in_([product.id for product in products]), Packing.active.is_(True),
    ).order_by(Packing.display_name, Packing.id)):
        packs[pack.nomenclature_id].append(pack)
    return {product.id: product for product in products}, keys, packs


def _packing_matches(pack: Packing, raw: str | None) -> bool:
    if not raw:
        return False
    parsed = PACKING_PATTERN.fullmatch(raw.strip())
    if not parsed:
        return _key(pack.display_name) == _key(raw)
    value = _decimal(parsed[1], positive=True)
    unit = PACKING_UNITS.get(_key(parsed[2]))
    if value is None or unit is None or pack.unit not in CONVERSION_UNITS:
        return False
    if CONVERSION_UNITS[unit][0] != CONVERSION_UNITS[pack.unit][0]:
        return False
    return convert(value, unit, pack.unit) == pack.value


def _match_catalog(item: dict, directory: dict, lookup: dict, packings: dict) -> dict:
    article, registry, name = _key(item.get('article')), _cas(item.get('cas')), _key(item.get('name'))
    sku_hits = set(lookup.get(('article', article), [])) if article else set()
    cas_hits = set(lookup.get(('cas', registry), [])) if registry else set()
    name_hits = set(lookup.get(('name', name), [])) if name else set()

    if article and registry:
        agreements = sku_hits & cas_hits
        possibilities = agreements or sku_hits | cas_hits | name_hits
    elif article or registry:
        agreements = sku_hits or cas_hits
        possibilities = agreements or name_hits
    else:
        agreements = possibilities = name_hits

    if len(agreements) == 1:
        product_id = next(iter(agreements))
        matches = [pack for pack in packings.get(product_id, []) if _packing_matches(pack, item.get('packaging'))]
        packing_id = matches[0].id if len(matches) == 1 else None
    else:
        product_id, packing_id = None, None
    ordered = [product for product in directory.values() if product.id in possibilities]
    candidates = [{
        'nomenclature_id': product.id, 'name': product.name, 'article': product.article, 'cas': product.cas,
        'packings': [{'id': pack.id, 'name': pack.display_name} for pack in packings.get(product.id, [])[:20]],
    } for product in ordered[:12]]
    return {
        'match_status': 'matched' if packing_id else 'ambiguous' if candidates else 'missing',
        'nomenclature_id': product_id,
        'packing_id': packing_id,
        'candidates': candidates,
    }


def _suppliers(db: Session, user: User, documents: list[dict]) -> dict[str, list[str]]:
    names = {normalize(document.get('supplier')) for document in documents} - {''}
    matches: dict[str, list[str]] = defaultdict(list)
    if names:
        for identifier, name in db.execute(select(Counterparty.id, Counterparty.name).where(
            Counterparty.kind.in_(('supplier', 'both')), Counterparty.archived.is_(False),
            Counterparty.search_fields['name'].as_string().in_(names), client_predicate(db, user),
        )):
            matches[normalize(name)].append(identifier)
    return matches


def supplier_brand(supplier: Counterparty | None, name: str | None) -> str | None:
    details = (supplier.details or {}) if supplier else {}
    brand = details.get('own_brand')
    if isinstance(brand, str) and brand.strip():
        return brand.strip()
    name = supplier.name if supplier else name or ''
    if re.fullmatch(r'chemicea(?: pharmaceuticals)?(?: (?:pvt|private) (?:ltd|limited))?',
                    ' '.join(name.casefold().replace('.', '').split())):
        return 'Chemicea'
    return None


def prepare_quote_comparison(db: Session, user: User, request_id: str, documents: list[dict]) -> dict[str, Any]:
    """Find exact catalogue matches and compare only explicit, comparable prices on the published rate."""
    check_procurement(db, user, request_id)
    items = [item for document in documents for item in (document.get('items') or [])]
    products, lookup, packing_by_product = _catalog_lookup(db, items)
    group_names = dict(db.execute(select(ProductGroup.id, ProductGroup.name).where(
        ProductGroup.id.in_({p.product_group_id for p in products.values() if p.product_group_id}))).tuples().all())
    names_by_packing = {p.id: p.display_name for packs in packing_by_product.values() for p in packs}
    currency_ids = dict(db.execute(select(Currency.code, Currency.id).where(Currency.active.is_(True))).tuples().all())
    requested_positions: dict[tuple[str, str], list[str]] = defaultdict(list)
    for identifier, product, packing in db.execute(select(
        RequestItem.id, RequestItem.nomenclature_id, RequestItem.packing_id,
    ).where(
        RequestItem.request_id == request_id, RequestItem.archived.is_(False), RequestItem.quote_only.is_(False),
        RequestItem.unit == 'pcs', RequestItem.quantity.is_not(None),
        RequestItem.nomenclature_id.in_(list(products)),
    )):
        if product and packing:
            requested_positions[product, packing].append(identifier)

    suppliers = _suppliers(db, user, documents)
    exchange = profile_rates(db)
    grouped_offers: dict[tuple[str, str], list[dict]] = defaultdict(list)
    result = []
    for document in documents:
        suppliers_by_name = suppliers.get(normalize(document.get('supplier')), [])
        pinned = document.get('supplier_id')
        supplier_id = pinned if isinstance(pinned, str) and pinned else None
        if supplier_id is None and len(suppliers_by_name) == 1:
            supplier_id = suppliers_by_name[0]
        supplier = db.get(Counterparty, supplier_id) if supplier_id else None
        brand = supplier_brand(supplier, document.get('supplier'))
        rows = []
        for index, item in enumerate(document.get('items') or []):
            match = _match_catalog(item, products, lookup, packing_by_product)
            product_id, packing_id = match['nomenclature_id'], match['packing_id']
            source_positions = requested_positions.get((product_id, packing_id), [])
            currency = _key(item.get('currency')).upper()
            price_basis = item.get('price_basis')
            quantity_basis = item.get('quantity_basis')
            price = _decimal(item.get('unit_price')) if price_basis == 'package' else None
            quantity = _decimal(item.get('quantity'), positive=True) if quantity_basis == 'package' else None
            if quantity is not None and quantity != quantity.to_integral_value():
                quantity = None
            currency_id = currency_ids.get(currency)
            price_rub = None
            if product_id and packing_id and currency_id and price is not None and quantity is not None:
                try:
                    with localcontext(prec=64):
                        price_rub = in_rubles(price, currency, exchange['rates'])
                except InvalidOperation:
                    # A rate and a price can each fit their fields while their product is too large.
                    pass
            if price_rub is not None:
                grouped_offers[product_id, packing_id].append({'file_id': document['file_id'], 'item_index': index})
            product = products.get(product_id)
            maker = item.get('manufacturer') or (product.manufacturer if product else None) or brand
            origin = ('document' if item.get('manufacturer') else 'catalog' if product and product.manufacturer
                      else 'supplier' if brand else None)
            rows.append({
                'catalog_hazard': product.transport_hazard if product else None,
                'catalog_group': group_names.get(product.product_group_id) if product else None,
                'catalog_temperature': product.storage_temperature if product else None,
                **item, **match, 'currency_id': currency_id, 'unit_price_rub': price_rub,
                'manufacturer': maker, 'manufacturer_source': origin,
                'delivery_days': lead_days(item.get('lead_time')) or item.get('delivery_days'),
                'quantity_basis': quantity_basis, 'price_basis': price_basis,
                'draft_quantity': str(quantity) if quantity is not None else None,
                'draft_unit_price': str(price) if price is not None else None,
                'source_request_item_id': source_positions[0] if len(source_positions) == 1 else None,
            })
        result.append({
            **document, 'items': rows, 'supplier_id': supplier_id,
        })
    groups = [{
        'title': f'{products[product_id].name} · {names_by_packing[packing_id]}',
        'nomenclature_id': product_id, 'packing_id': packing_id, 'offers': offers,
    } for (product_id, packing_id), offers in grouped_offers.items()]
    return {'documents': result, 'groups': groups, 'rates_profile': exchange['profile']}
