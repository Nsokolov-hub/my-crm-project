from datetime import date
from decimal import Decimal

import pytest
from sqlalchemy.orm import Session

from app.assistant.data import client_summary, prepare_quote_comparison
from app.commerce.models import Calculation, CalculationProfile, CommercialDocument, Payment, PaymentReversal
from app.core.errors import DomainError
from app.core.models import PermissionGrant, User
from app.crm.models import Counterparty, Currency, Nomenclature, Packing, Request, RequestItem, Seller


@pytest.fixture
def history(database_with_foreign_keys):
    with Session(database_with_foreign_keys) as db:
        owner = User(name='Оператор', email='operator@example.org', password_hash='test')
        manager = User(name='Менеджер', email='manager@example.org', password_hash='test')
        db.add_all((owner, manager))
        db.flush()
        db.add_all(PermissionGrant(user_id=owner.id, code=code, scope='all') for code in (
            'requests.read', 'clients.read', 'quotes.write', 'finance.purchase.read', 'finance.calculations.read',
            'catalog.read',
        ))
        db.add_all(PermissionGrant(user_id=manager.id, code=code, scope='own') for code in (
            'requests.read', 'clients.read', 'quotes.write', 'finance.purchase.read',
        ))
        client = Counterparty(name='Заказчик', owner_id=manager.id)
        supplier = Counterparty(name='Поставщик КП', owner_id=owner.id, kind='supplier')
        seller = Seller(name='Продавец', currency='RUB')
        product = Nomenclature(name='Контрольный образец', article='LAB-123', cas='1234-56-7')
        ruble = Currency(code='RUB', name='Рубль')
        dollar = Currency(code='USD', name='Доллар')
        db.add_all((client, supplier, seller, product, ruble, dollar))
        db.flush()
        requests = [Request(
            title=title, number=number, client_id=client.id, owner_id=actor.id, seller_id=seller.id,
        ) for title, number, actor in (('Первая', 'R-1', manager), ('Вторая', 'R-2', owner))]
        pack = Packing(nomenclature_id=product.id, value=Decimal('1'), unit='l', display_name='1 л')
        profile = CalculationProfile(
            name='Курсы', status='published', effective_from=date(2020, 1, 1),
            definition={'methodology': 'itemized_v2',
                        'exchange_rates': [{'currency': 'USD', 'management_per_unit': '90'}]},
            reason='Тест', author_id=owner.id,
        )
        db.add_all([*requests, pack, profile])
        db.flush()
        items = [RequestItem(
            request_id=request.id, description=product.name, nomenclature_id=product.id,
            packing_id=pack.id, unit='pcs', quantity=Decimal('2'),
        ) for request in requests]
        db.add_all(items)
        db.flush()
        yield db, owner, manager, client, supplier, seller, product, pack, requests, items, profile


def test_summary_filters_request_history_and_financial_facts(history):
    db, owner, manager, client, _, seller, _, _, requests, _, profile = history
    own, hidden = requests
    saved_calculation = Calculation(
        request_id=own.id, profile_id=profile.id, snapshot={}, digest='test', reason='Тест', author_id=owner.id,
    )
    db.add(saved_calculation)
    db.flush()
    invoice = CommercialDocument(
        request_id=own.id, seller_id=seller.id, client_id=client.id, kind='invoice', number='S-1',
        calculation_id=saved_calculation.id, currency='RUB', total=Decimal('200'), valid_until=date.today(),
        snapshot={'payment_terms': {'prepayment_percent': '50'}, 'unrelated_secret': 'не показывать'},
        files={}, author_id=owner.id,
    )
    db.add(invoice)
    db.flush()
    receipt = Payment(
        request_id=own.id, client_id=client.id, seller_id=seller.id, amount=Decimal('200'),
        currency='RUB', payment_date=date.today(), number='P-1', declared_by=owner.id, status='confirmed',
    )
    sibling = Payment(
        request_id=hidden.id, client_id=client.id, seller_id=seller.id, amount=Decimal('50'),
        currency='RUB', payment_date=date.today(), number='P-2', declared_by=owner.id, status='declared',
    )
    db.add_all((receipt, sibling))
    db.flush()
    db.add(PaymentReversal(payment_id=receipt.id, amount=Decimal('12.50'), reason='Тест',
                           kind='refund', author_id=owner.id))
    db.flush()

    privileged = client_summary(db, owner, client.id)
    assert {row['id'] for row in privileged['requests']} == {own.id, hidden.id}
    assert privileged['recurring_items'][0]['requests_count'] == 2
    assert privileged['payments'][0]['count'] == 1
    assert Decimal(privileged['payments'][0]['confirmed_amount']) == Decimal('187.50')
    own_summary = next(row for row in privileged['requests'] if row['id'] == own.id)
    assert own_summary['invoice_statuses'][0]['status'] == 'unpaid'
    assert own_summary['payment_terms'][0]['prepayment_percent'] == '50'
    assert 'unrelated_secret' not in own_summary['payment_terms'][0]

    restricted = client_summary(db, manager, client.id)
    assert [row['id'] for row in restricted['requests']] == [own.id]
    assert restricted['requests'][0]['invoice_statuses'] == restricted['requests'][0]['payment_terms'] == []
    assert restricted['payments'] == restricted['recurring_items'] == []


def test_quote_comparison_matches_same_pack_and_rejects_conflicting_identifiers(history):
    db, owner, manager, _, supplier, _, product, pack, requests, items, _ = history
    row = {
        'name': product.name, 'article': 'lab-123', 'cas': '1234‑56‑7', 'packaging': '1000 мл',
        'quantity': '2', 'unit_price': '2,50', 'currency': 'USD', 'delivery_days': 5, 'page': 1,
        'quantity_basis': 'package', 'price_basis': 'package',
    }
    documents = [{
        'file_id': 'file-one', 'filename': 'первый.pdf', 'supplier': supplier.name, 'payment_terms': 'Оплата 50%',
        'items': [row, {**row, 'packaging': None}, {**row, 'cas': '1122-33-4'}, {**row, 'unit_price': 'уточнить'},
                  {**row, 'price_basis': 'volume'}, {**row, 'quantity_basis': 'mass'},
                  {**row, 'quantity': '1.5'}, {key: value for key, value in row.items() if not key.endswith('_basis')}],
    }, {
        'file_id': 'file-two', 'filename': 'второй.pdf', 'supplier': supplier.name, 'payment_terms': None,
        'items': [{**row, 'unit_price': '235', 'currency': 'RUB'}],
    }]
    result = prepare_quote_comparison(db, owner, requests[1].id, documents)
    first, second = result['documents']
    matched, missing_packing, conflict, invalid_price, per_volume, by_mass, fractional, legacy = first['items']
    assert first['supplier_id'] == supplier.id
    assert matched['source_request_item_id'] == items[1].id
    assert matched['packing_id'] == pack.id
    assert matched['unit_price_rub'] == '225.00'
    assert matched['unit_price'] == '2,50'
    assert matched['draft_unit_price'] == '2.50'
    assert matched['draft_quantity'] == '2'
    assert second['items'][0]['unit_price_rub'] == '235.00'
    assert invalid_price['unit_price_rub'] is None
    assert per_volume['unit_price'] == '2,50' and per_volume['draft_unit_price'] is None
    assert by_mass['quantity'] == '2' and by_mass['draft_quantity'] is None
    assert fractional['quantity'] == '1.5' and fractional['draft_quantity'] is None
    assert legacy['draft_quantity'] is legacy['draft_unit_price'] is None
    assert all(line['unit_price_rub'] is None for line in (per_volume, by_mass, fractional, legacy))
    assert missing_packing['match_status'] == conflict['match_status'] == 'ambiguous'
    assert result['groups'][0]['offers'] == [
        {'file_id': 'file-one', 'item_index': 0}, {'file_id': 'file-two', 'item_index': 0},
    ]

    with pytest.raises(DomainError) as error:
        prepare_quote_comparison(db, manager, requests[0].id, documents)
    assert error.value.status == 403


def test_quote_identity_and_demand_checks_require_corroborating_fields(history):
    db, owner, _, _, supplier, _, product, pack, requests, items, _ = history
    product.manufacturer = 'Maker A'
    product.purity = '99%'
    product.storage_temperature = '2-8'
    db.flush()
    raw = {'name': product.name, 'article': product.article, 'cas': product.cas, 'manufacturer': 'Maker A',
           'packaging': '1 l', 'quantity': '1', 'quantity_basis': 'package', 'unit_price': '100',
           'price_basis': 'package', 'currency': 'RUB', 'lead_time': '2–3 weeks'}
    document = {'file_id': 'source', 'supplier': supplier.name, 'items': [
        raw, {**raw, 'article': None}, {**raw, 'manufacturer': 'Maker B'},
        {**raw, 'purity': '20%'}, {**raw, 'packaging': '100 ml'}, {**raw, 'storage_temperature': '-20'},
    ]}
    exact, analogue, maker, purity, smaller, critical = prepare_quote_comparison(
        db, owner, requests[1].id, [document],
    )['documents'][0]['items']
    assert exact['nomenclature_id'] == product.id and exact['packing_id'] == pack.id
    assert exact['source_request_item_id'] == items[1].id and any('не полностью' in w for w in exact['warnings'])
    assert exact['lead_time_min_days'] == 14 and exact['lead_time_max_days'] == 21
    assert analogue['nomenclature_id'] is None and analogue['candidates'][0]['nomenclature_id'] == product.id
    assert maker['nomenclature_id'] is None and any('Производитель' in w for w in maker['match_conflicts'])
    assert purity['nomenclature_id'] is None and any('Чистота' in w for w in purity['match_conflicts'])
    assert smaller['source_request_item_id'] is None and any('отличается от заявки' in w for w in smaller['warnings'])
    assert any('не полностью' in w for w in smaller['warnings'])
    assert critical['field_evidence']['storage_temperature']['status'] == 'conflict'
    assert critical['field_evidence']['storage_temperature']['suggested_value'] is None
