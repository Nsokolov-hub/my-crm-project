"""Permission-scoped CRM facts and deterministic comparison of extracted quotes."""

import re
from collections import defaultdict
from decimal import Decimal, InvalidOperation, localcontext
from typing import Any

from sqlalchemy import distinct, func, or_, select
from sqlalchemy.orm import Session

from app.assistant.access import check_procurement
from app.assistant.lead_time import lead_days, lead_range
from app.commerce.calculator import UNITS as CONVERSION_UNITS
from app.commerce.calculator import convert
from app.commerce.models import CommercialDocument, Payment, PaymentReversal, SupplierRequest
from app.commerce.payments import invoice_balance
from app.commerce.rates import in_rubles, profile_rates
from app.core.models import User
from app.core.security import check_client, client_predicate, request_predicate
from app.crm.common import party_ids
from app.crm.manufacturers import find_manufacturer
from app.crm.models import Counterparty, Currency, Nomenclature, Packing, ProductGroup, Request, RequestItem
from app.crm.quotes import requested_packings
from app.crm.table_imports import UNITS as IMPORT_UNITS
from app.crm.text_search import normalize
from app.crm.transport import storage_temperature, transport_hazard

HISTORY_LIMIT = 25
RECURRING_ITEMS_LIMIT = 12
PAYMENT_TERM_FIELDS = ('prepayment_percent', 'deferred_percent', 'deferred_days', 'deferred_start_event')
PACKING_UNITS = {
    **{unit: canonical for unit, canonical in IMPORT_UNITS.items() if unit not in ('set', 'pack')},
    'gm': 'g', 'gms': 'g', 'ltr': 'l', 'pc': 'pcs', 'мг': 'mg', 'кг': 'kg', 'л': 'l', 'литр': 'l',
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


def catalog_packaging(raw: str | None) -> str:
    """A plain piece unit denotes one piece per selling unit, independent of Qty."""
    text = (raw or '').strip()
    if PACKING_UNITS.get(text.casefold().rstrip('.')) == 'pcs':
        return '1 pcs'
    return text


def parse_packaging(raw: str | None) -> tuple[Decimal, str] | None:
    match = PACKING_PATTERN.fullmatch(catalog_packaging(raw))
    if not match:
        return None
    value = _decimal(match[1], positive=True)
    unit = PACKING_UNITS.get(_key(match[2]))
    if value is None or unit is None:
        return None
    return value, unit


def _catalog_lookup(db: Session, items: list[dict]) -> tuple[dict, dict, dict, set[str]]:
    names = {(item.get(key) or '').strip() for item in items for key in ('name', 'name_ru')} - {''}
    articles = {(item.get('article') or '').strip() for item in items} - {''}
    cas_numbers = {_cas(item.get('cas')) for item in items} - {''}
    cas_numbers.update(_cas(number) for item in items for number in (item.get('cas_numbers') or []))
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
        Packing.nomenclature_id.in_([product.id for product in products]),
    ).order_by(Packing.display_name, Packing.id)):
        packs[pack.nomenclature_id].append(pack)
    archived = set(db.scalars(select(func.lower(func.trim(Nomenclature.article))).where(
        Nomenclature.active.is_(False),
        func.lower(func.trim(Nomenclature.article)).in_({_key(article) for article in articles}),
    )))
    return {product.id: product for product in products}, keys, packs, archived


def _packing_matches(pack: Packing, raw: str | None) -> bool:
    if not raw:
        return False
    parsed = parse_packaging(raw)
    if not parsed:
        return _key(pack.display_name) == _key(raw)
    value, unit = parsed
    if pack.unit not in CONVERSION_UNITS:
        return False
    if CONVERSION_UNITS[unit][0] != CONVERSION_UNITS[pack.unit][0]:
        return False
    return convert(value, unit, pack.unit) == pack.value


def _match_catalog(item: dict, directory: dict, lookup: dict, packings: dict) -> dict:
    article, registry, name = _key(item.get('article')), _cas(item.get('cas')), _key(item.get('name'))
    sku_hits = set(lookup.get(('article', article), [])) if article else set()
    cas_hits = set(lookup.get(('cas', registry), [])) if registry else set()
    name_hits = set(lookup.get(('name', name), [])) if name else set()
    russian_name = _key(item.get('name_ru'))
    russian_name_hits = set(lookup.get(('name', russian_name), [])) if russian_name else set()

    possibilities = sku_hits | cas_hits | name_hits | russian_name_hits
    for candidate_cas in item.get('cas_numbers') or []:
        possibilities.update(lookup.get(('cas', _cas(candidate_cas)), []))
    agreements = set()
    conflicts = []
    maker = _key(item.get('manufacturer') or item.get('brand'))
    purity = _key(item.get('purity'))
    if item.get('cas_raw') and not registry:
        conflicts.append('Исходное значение CAS неоднозначно или не прошло проверку контрольной цифры.')
    # CAS identifies a substance, not the manufacturer's actual product and formulation.
    # An article has to be independently corroborated; incompatible printed attributes block matching.
    for identifier in sku_hits:
        product = directory[identifier]
        if registry and _cas(product.cas) and registry != _cas(product.cas):
            conflicts.append('CAS по КП отличается от CAS каталога у того же артикула.')
            continue
        same_maker = bool(maker and (maker == _key(product.manufacturer) or (
            item.get('manufacturer_id') and item['manufacturer_id'] == product.manufacturer_id)))
        if maker and product.manufacturer and not same_maker:
            conflicts.append('Производитель по КП отличается от производителя каталога у того же артикула.')
            continue
        if purity and product.purity and purity != _key(product.purity):
            conflicts.append('Чистота или концентрация по КП отличается от каталога у того же артикула.')
            continue
        if identifier in cas_hits or identifier in name_hits or same_maker:
            agreements.add(identifier)
    if item.get('cas_raw') and not registry:
        agreements.clear()

    if len(agreements) == 1:
        product_id = next(iter(agreements))
        matches = [pack for pack in packings.get(product_id, []) if pack.active and _packing_matches(pack, item.get('packaging'))]
        packing_id = matches[0].id if len(matches) == 1 else None
    else:
        product_id, packing_id = None, None
    ordered = [product for product in directory.values() if product.id in possibilities]
    candidates = [{
        'nomenclature_id': product.id, 'name': product.name, 'article': product.article, 'cas': product.cas,
        'manufacturer': product.manufacturer, 'manufacturer_id': product.manufacturer_id, 'purity': product.purity,
        'packings': [{'id': pack.id, 'name': pack.display_name} for pack in
                     [p for p in packings.get(product.id, []) if p.active][:20]],
    } for product in ordered[:12]]
    return {
        'match_status': 'matched' if packing_id else 'ambiguous' if candidates else 'missing',
        'nomenclature_id': product_id,
        'packing_id': packing_id,
        'candidates': candidates,
        'match_conflicts': list(dict.fromkeys(conflicts)),
    }


def catalog_suggestion(item: dict, match: dict, product: Nomenclature | None, packings: list[Packing],
                       archived_articles: set[str], maker: str | None,
                       maker_id: str | None = None) -> tuple[str, str | None]:
    """Plan new catalogue records only where the source provides reliable identity and pack size."""
    if match['packing_id']:
        return '', None
    if match.get('match_conflicts'):
        return '', 'Сначала разрешите противоречия идентификации товара.'
    article = _key(item.get('article'))
    if article in archived_articles and not product:
        return '', 'Артикул есть в архиве. Проверьте номенклатуру.'
    if not parse_packaging(item.get('packaging')):
        return '', None
    if product:
        if not article or article != _key(product.article):
            return '', None
        if (maker and product.manufacturer and _key(maker) != _key(product.manufacturer)
                and (not maker_id or maker_id != product.manufacturer_id)):
            return '', 'Проверьте производителя найденного товара.'
        if any(_packing_matches(p, item.get('packaging')) for p in packings):
            return '', 'Есть эквивалентные фасовки. Проверьте каталог.'
        return 'packing', None
    name = (item.get('name') or '').strip()
    distinct_analogue = bool(maker and match['candidates'] and all(
        candidate['article'] and _key(candidate['article']) != article and candidate.get('manufacturer')
        and _key(candidate['manufacturer']) != _key(maker) and (not maker_id or maker_id != candidate.get('manufacturer_id'))
        for candidate in match['candidates']))
    if ((match['match_status'] == 'missing' or distinct_analogue) and article not in {'', '-', '—', 'n/a', 'na', 'unknown', 'нет'}
            and 0 < len(article) <= 150 and 0 < len(name) <= 250
            and name.casefold() not in {'-', '—', 'n/a', 'na', 'unknown', 'нет'}
            and len(maker or '') <= 250):
        return 'product', 'В каталоге есть аналоги других производителей; предлагается отдельная карточка.' if distinct_analogue else None
    return '', None


def _request_match(db: Session, item: dict, product_id: str | None, packing: Packing | None,
                   positions: dict[tuple[str, str], list[RequestItem]],
                   quantity: Decimal | None) -> tuple[str | None, list[dict], list[str]]:
    keys = (('product', product_id), ('article', _key(item.get('article'))),
            ('name', _key(item.get('name'))), ('cas', _cas(item.get('cas'))))
    candidates = list({position.id: position for kind, key in keys if key
                       for position in positions.get((kind, key), [])}.values())
    exact = [position for position in candidates if product_id and packing and position.nomenclature_id == product_id
             and position.packing_id == packing.id and position.unit == 'pcs' and position.quantity is not None]
    warnings = []
    if len(exact) == 1 and packing is not None:
        required = requested_packings(db, exact[0], packing)
        if required is not None and quantity is not None and quantity < required:
            warnings.append(f'Предложено {quantity} фасовок, требуется {required}. Потребность не полностью обеспечена.')
    elif len(candidates) == 1:
        position = candidates[0]
        asked = db.get(Packing, position.packing_id) if position.packing_id else None
        desired_packaging = asked.display_name if asked else position.packaging
        if desired_packaging and item.get('packaging') and not (
            asked and _packing_matches(asked, item['packaging'])
            or not asked and _key(desired_packaging) == _key(item['packaging'])
        ):
            warnings.append(f'Фасовка по КП ({item["packaging"]}) отличается от заявки ({desired_packaging}).')
        comparison_packing = packing
        if comparison_packing is None and (parsed := parse_packaging(item.get('packaging'))):
            value, unit = parsed
            comparison_packing = Packing(nomenclature_id=product_id or '', value=value, unit=unit,
                                         display_name=item['packaging'])
        same_product = bool(product_id and position.nomenclature_id == product_id)
        same_article = bool(_key(item.get('article')) and _key(item.get('article')) == _key(position.article))
        if comparison_packing and (same_product or same_article):
            required = requested_packings(db, position, comparison_packing)
            if required is not None and quantity is not None and quantity < required:
                warnings.append(f'Предложено {quantity} фасовок, требуется {required}. Потребность не полностью обеспечена.')
        warnings.append('Проверьте соответствие позиции потребности клиента.')
    elif candidates and len(exact) != 1:
        warnings.append('Найдено несколько возможных позиций заявки, выберите нужную вручную.')
    return exact[0].id if len(exact) == 1 else None, [
        {'id': position.id, 'description': position.description, 'packaging': position.packaging}
        for position in candidates[:12]], warnings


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
    products, lookup, packing_by_product, archived_articles = _catalog_lookup(db, items)
    group_names = dict(db.execute(select(ProductGroup.id, ProductGroup.name).where(ProductGroup.active.is_(True))).tuples().all())
    groups_by_name = {_key(name): name for name in group_names.values()}
    names_by_packing = {p.id: p.display_name for packs in packing_by_product.values() for p in packs}
    currency_ids = dict(db.execute(select(Currency.code, Currency.id).where(Currency.active.is_(True))).tuples().all())
    requested_positions: dict[tuple[str, str], list[RequestItem]] = defaultdict(list)
    request_items = list(db.scalars(select(RequestItem).where(
        RequestItem.request_id == request_id, RequestItem.archived.is_(False), RequestItem.quote_only.is_(False),
    ).order_by(RequestItem.created_at, RequestItem.id)))
    for position in request_items:
        for kind, value in (('product', position.nomenclature_id), ('article', _key(position.article)),
                            ('name', _key(position.description)), ('cas', _cas(position.cas))):
            if value:
                requested_positions[kind, value].append(position)
    by_id = {p.id: p for packs in packing_by_product.values() for p in packs}

    suppliers = _suppliers(db, user, documents)
    rfq_by_supplier: dict[str, list[str]] = defaultdict(list)
    for identifier, supplier_id in db.execute(select(SupplierRequest.id, SupplierRequest.supplier_id).where(
        SupplierRequest.request_id == request_id, SupplierRequest.supplier_id.is_not(None),
        SupplierRequest.sent_at.is_not(None),
    )):
        if supplier_id:
            rfq_by_supplier[supplier_id].append(identifier)
    exchange = profile_rates(db)
    grouped_offers: dict[tuple[str, str], list[dict]] = defaultdict(list)
    manufacturer_ids: dict[str, str | None] = {}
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
            printed_maker = item.get('manufacturer') or item.get('brand') or brand
            if printed_maker and printed_maker not in manufacturer_ids:
                found_maker = (find_manufacturer(db, printed_maker)
                               if not printed_maker.isdigit() or len(printed_maker) <= 9 else None)
                manufacturer_ids[printed_maker] = found_maker.id if found_maker else None
            match = _match_catalog({**item, 'manufacturer': printed_maker,
                                    'manufacturer_id': manufacturer_ids.get(printed_maker or '')},
                                   products, lookup, packing_by_product)
            product_id, packing_id = match['nomenclature_id'], match['packing_id']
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
            maker = item.get('manufacturer') or item.get('brand') or (product.manufacturer if product else None) or brand
            origin = ('document' if item.get('manufacturer') or item.get('brand') else 'catalog' if product and product.manufacturer
                      else 'supplier' if brand else None)
            suggestion, review_reason = catalog_suggestion(
                item, match, product, packing_by_product.get(product_id, []), archived_articles, maker,
                manufacturer_ids.get(printed_maker or ''),
            )
            source_id, source_candidates, source_warnings = _request_match(
                db, item, product_id, by_id.get(packing_id), requested_positions, quantity,
            )
            catalog_values = {
                'product_group': group_names.get(product.product_group_id) if product else None,
                'storage_temperature': product.storage_temperature if product else None,
                'transport_hazard': product.transport_hazard if product else None,
            }
            field_evidence = {}
            source_fields = ('name', 'name_ru', 'article', 'supplier_article', 'brand', 'cas', 'packaging',
                             'purity', 'quantity', 'unit_price', 'currency', 'line_total', 'lead_time', 'notes')
            for key in source_fields:
                original = item.get(key)
                translated = key == 'name_ru' and original and item.get('name_ru_source') != 'document'
                field_evidence[key] = {
                    'status': 'suggested' if translated else 'extracted' if original is not None else 'not_found',
                    'original_value': item.get('name') if translated else original, 'suggested_value': original,
                    'source': 'model' if translated else 'document' if original is not None else None,
                    'source_id': document['file_id'] if original is not None else None,
                    'page': item.get('page'), 'sheet': item.get('sheet'), 'row': item.get('row'),
                }
            for key, commercial_value in (('quantity', quantity), ('unit_price', price)):
                field_evidence[key]['suggested_value'] = str(commercial_value) if commercial_value is not None else None
                if item.get(key) is not None and commercial_value is None:
                    field_evidence[key]['status'] = 'conflict'
            field_evidence['currency_id'] = {**field_evidence['currency'], 'suggested_value': currency_id}
            field_evidence['delivery_days'] = {
                **field_evidence['lead_time'], 'original_value': item.get('lead_time') or item.get('delivery_days'),
                'suggested_value': lead_days(item.get('lead_time')) or item.get('delivery_days'),
            }
            for key, value in (('nomenclature_id', product_id), ('packing_id', packing_id), ('source_request_item_id', source_id)):
                field_evidence[key] = {'status': 'verified' if value else 'not_found',
                                       'suggested_value': value,
                                       'source': ('crm' if key == 'source_request_item_id' else 'catalog') if value else None,
                                       'source_id': value}
            field_evidence['manufacturer'] = {
                'status': 'extracted' if origin == 'document' else 'verified' if maker else 'not_found',
                'original_value': item.get('manufacturer'), 'suggested_value': maker, 'source': origin,
                'source_id': document['file_id'] if origin == 'document' else product_id if origin == 'catalog' else supplier_id,
                'page': item.get('page'), 'sheet': item.get('sheet'), 'row': item.get('row'),
            }
            labels = {'product_group': 'группа товара', 'storage_temperature': 'температура хранения',
                      'transport_hazard': 'транспортная опасность'}
            for key, catalog_value in catalog_values.items():
                original = item.get(key)
                suggested = groups_by_name.get(_key(original)) if key == 'product_group' else original
                if key != 'product_group':
                    validator = storage_temperature if key == 'storage_temperature' else transport_hazard
                    try:
                        suggested = validator(original)
                    except ValueError:
                        suggested = None
                    try:
                        catalog_value = validator(catalog_value)
                    except ValueError:
                        catalog_value = None
                if original and (not suggested or (catalog_value and _key(suggested) != _key(catalog_value))):
                    source_warnings.append(f'Противоречие ({labels[key]}): значение по КП {original}, в каталоге {catalog_value}.'
                                           if catalog_value else f'Требуется проверка ({labels[key]}): {original} по КП.')
                    field_evidence[key] = {'status': 'conflict', 'original_value': original,
                                           'suggested_value': None, 'catalog_value': catalog_value,
                                           'source': 'document', 'source_id': document['file_id'],
                                           'catalog_source_id': product_id, 'page': item.get('page'),
                                           'sheet': item.get('sheet'), 'row': item.get('row')}
                else:
                    field_evidence[key] = {
                        'status': 'extracted' if original else 'verified' if catalog_value else (
                            'not_found' if key == 'product_group' else 'requires_document'),
                        'original_value': original, 'suggested_value': suggested or catalog_value,
                        'source': 'document' if original else 'catalog' if catalog_value else None,
                        'source_id': document['file_id'] if original else product_id if catalog_value else None,
                        'page': item.get('page'), 'sheet': item.get('sheet'), 'row': item.get('row'),
                    }
            if bounds := lead_range(item.get('lead_time')):
                item = {**item, 'lead_time_min_days': bounds[0], 'lead_time_max_days': bounds[1]}
            rows.append({
                'catalog_action_suggested': suggestion,
                'catalog_review_reason': review_reason,
                'catalog_packaging': catalog_packaging(item.get('packaging')),
                'catalog_hazard': catalog_values['transport_hazard'],
                'catalog_group': catalog_values['product_group'],
                'catalog_temperature': catalog_values['storage_temperature'],
                **item, **match, 'currency_id': currency_id, 'unit_price_rub': price_rub,
                'manufacturer': maker, 'manufacturer_source': origin,
                'delivery_days': lead_days(item.get('lead_time')) or item.get('delivery_days'),
                'quantity_basis': quantity_basis, 'price_basis': price_basis,
                'draft_quantity': str(quantity) if quantity is not None else None,
                'draft_unit_price': str(price) if price is not None else None,
                'source_request_item_id': source_id, 'request_candidates': source_candidates,
                'warnings': [*(item.get('warnings') or []), *match['match_conflicts'], *source_warnings],
                'field_evidence': field_evidence,
            })
        freight = _decimal(document.get('freight_amount'), positive=True)
        freight_currency = currency_ids.get(document.get('freight_currency') or '')
        rfqs = rfq_by_supplier.get(supplier_id or '', [])
        result.append({
            **document, 'items': rows, 'supplier_id': supplier_id,
            'rfq_id_suggested': rfqs[0] if len(rfqs) == 1 else None,
            'freight_suggested': {'enabled': True, 'amount': str(freight), 'currency_id': freight_currency,
                                  'comment': 'По исходному КП: ' + str(document.get('freight') or '')[:950]}
                                 if freight is not None and freight_currency else None,
        })
    groups = [{
        'title': f'{products[product_id].name} · {names_by_packing[packing_id]}',
        'nomenclature_id': product_id, 'packing_id': packing_id, 'offers': offers,
    } for (product_id, packing_id), offers in grouped_offers.items()]
    return {'documents': result, 'groups': groups, 'rates_profile': exchange['profile']}
