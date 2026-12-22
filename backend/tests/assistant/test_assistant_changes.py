import io
from uuid import uuid4

import pytest
from openpyxl import Workbook
from sqlalchemy import func, select

from app.assistant import cas_lookup
from app.assistant.lead_time import lead_days
from app.assistant.models import QuoteAnalysis, QuoteAnalysisFile
from app.assistant.quote_station_adapter import explicit_workbook_items
from app.communication.models import FileRecord
from app.core.config import settings
from app.core.db import utcnow
from app.core.models import AuditEvent, User
from app.crm.models import Counterparty, Currency, Nomenclature, Packing, QuoteItem, RequestItem
from tests.support.business import structured
from tests.support.crm import login, post


def test_assistant_grants_are_individual_protected_and_immediately_revocable(crm, monkeypatch):
    api = crm['client']
    admin, employee = crm['admin'], crm['manager']
    monkeypatch.setattr(settings, 'crm_ai_manager_ids', admin.id)
    access = '/api/v1/ai/access'
    path = access + '/' + employee.id
    chat = '/api/v1/ai/history'
    ref = {'scope': 'desk', 'context_id': employee.id}
    assert 'ai.use' not in login(crm, employee.email)['permissions']
    for url in (access, '/api/v1/ai/quotes', '/api/v1/ai/quote-choices', '/api/v1/ai/cas/6035-47-8'):
        assert api.get(url).status_code == 403
    assert api.post(chat, json=ref).status_code == 403
    assert api.post(path, json={'version': 1, 'enabled': True}).status_code == 403
    assert 'ai.manage' in login(crm)['permissions']
    assert len(api.get(access).json()['items']) == 2
    assert api.post(access + '/' + admin.id, json={'version': 1, 'enabled': False}).status_code == 403
    response = api.post(path, json={'version': 1, 'enabled': True})
    assert response.status_code == 200 and response.json()['enabled']
    assert api.post(path, json={'version': 1, 'enabled': False}).status_code == 409
    grants = login(crm, employee.email)['permissions']
    assert 'ai.use' in grants and 'ai.manage' not in grants
    assert api.post(chat, json=ref).status_code == 200
    assert api.get('/api/v1/ai/quotes').status_code == 403
    assert api.get(access).status_code == 403
    assert api.post(path, json={'version': 2, 'enabled': False}).status_code == 403
    employee_session = api.cookies.get('crm_session')
    csrf = api.headers['X-CSRF-Token']
    login(crm)
    assert api.post(path, json={'version': 2, 'enabled': False}).status_code == 200
    api.cookies.clear()
    api.cookies.set('crm_session', employee_session)
    api.headers['X-CSRF-Token'] = csrf
    assert api.post(chat, json=ref).status_code == 403
    with crm['sessions']() as db:
        assert db.scalar(select(func.count()).select_from(AuditEvent).where(AuditEvent.action == 'assistant_access')) == 2
        assert not db.get(User, employee.id).ai_enabled


@pytest.mark.parametrize(('raw', 'expected'), [
    ('2-3 weeks', 21), ('1 to 2 weeks', 14), ('2 недели', 14), ('от 7 до 14 дней', 14),
    ('3–5 дн.', 5), ('5−7 календарных дней', 7), ('2-3 business days', None),
    ('2 days + 1 week', None), ('5-2 days', None), ('2 weeks after payment', None),
    ('Payment term: 45 Days', None), ('01.01.2027', None), ('599 weeks', None), ('от 7 дней', None),
])
def test_calendar_periods(raw, expected):
    assert lead_days(raw) == expected


def test_cas_sources_are_grounded_and_do_not_guess_transport(crm, monkeypatch):
    login(crm)
    post(crm, '/product-groups', {'name': 'Реактивы', 'slug': 'reagents'})
    api = crm['client']
    calls = []

    def read(_client, url):
        calls.append(url)
        if 'chemicalbook' in url:
            return ('<script>[CAS] 7777-77-7</script>[CAS] 6035-47-8 [Uses] a versatile reagent '
                    '[storage temp.] 2-8°C [Melting point] 65°C [Symbol] GHS08').encode()
        if 'synonyms' in url:
            return b'{"InformationList":{"Information":[{"CID":42,"Synonym":["6035-47-8"]}]}}'
        return b'{"Record":{"RecordNumber":42,"Section":[{"TOCHeading":"UN Number","Information":[{"Value":{"StringWithMarkup":[{"String":"1234"}]}}]}]}}'

    monkeypatch.setattr(cas_lookup, 'read', read)
    cas_lookup.lookup.cache_clear()
    assert api.get('/api/v1/ai/cas/6035-47-9').status_code == 422 and not calls
    result = api.get('/api/v1/ai/cas/6035-47-8').json()
    assert result['product_group'] == 'Реактивы' and result['storage_temperature'] == '2-8'
    assert result['transport_hazard'] == 'UN1234' and result['book'] and result['pubchem']
    assert api.get('/api/v1/ai/cas/6035-47-8').json() == result and len(calls) == 3
    assert not cas_lookup.chemical_book('[CAS] 64-17-5 [storage temp.] 2-8°C', '6035-47-8')
    assert 'storage_temperature' not in cas_lookup.chemical_book('[CAS] 6035-47-8 [storage temp.] Below 30°C', '6035-47-8')
    assert 'transport_hazard' not in cas_lookup.chemical_book('[CAS] 6035-47-8 [Hazard Codes] GHS08', '6035-47-8')
    cas_lookup.lookup.cache_clear()


def test_excel_new_product_and_packings_commit_together_once(crm):
    req, _, _, _ = structured(crm)
    api = crm['client']
    position = post(crm, f"/requests/{req['id']}/items", {'description': 'Новая позиция', 'quantity': '2', 'unit': 'g'})
    book = Workbook()
    book.active.append(['Description', 'CAT No', 'CAS', 'Packsize', 'Qty', 'Price (INR)', 'Time Line'])
    book.active.append(['Test hydrate', 'CP-CS7029', '6035-47-8', '100 mg', 1, '7,000', '2-3 weeks'])
    stream = io.BytesIO()
    book.save(stream)
    book.close()
    items = explicit_workbook_items(stream.getvalue())
    assert items[0]['delivery_days'] == 21 and items[0]['unit_price'] == '7000'
    assert items[0]['price_basis'] == items[0]['quantity_basis'] == 'package'
    # Old recognitions kept the printed period only.
    items[0]['delivery_days'] = None
    with crm['sessions'].begin() as db:
        owner = crm['admin'].id
        supplier = Counterparty(name='CHEMICEA PHARMACEUTICALS PRIVATE LIMITED', kind='supplier', owner_id=owner)
        db.add(supplier)
        currency = db.scalar(select(Currency).where(Currency.code == 'INR'))
        if not currency:
            currency = Currency(code='INR', name='Рупия')
            db.add(currency)
        db.flush()
        job = QuoteAnalysis(request_id=req['id'], author_id=owner, supplier_id=supplier.id)
        file = FileRecord(name='offer.xlsx', media_type='application/octet-stream', size=123, sha256='a'*64,
                          storage_key='review/test', author_id=owner, classification='purchase',
                          request_id=req['id'], status='clean')
        db.add_all([job, file])
        db.flush()
        db.add(QuoteAnalysisFile(analysis_id=job.id, file_id=file.id, status='completed', available_at=utcnow(),
                                 result={'items': [*items, {**items[0], 'manufacturer': 'Explicit'}]}))
        path = f"/api/v1/ai/requests/{req['id']}/jobs/{job.id}"
        endpoint = f'{path}/files/{file.id}/review'

    document = api.get(path).json()['result']['documents'][0]
    row, explicit = document['items']
    assert row['manufacturer'] == 'Chemicea' and row['manufacturer_source'] == 'supplier'
    assert explicit['manufacturer'] == 'Explicit' and row['delivery_days'] == 21
    with crm['sessions'].begin() as db:
        db.get(Counterparty, supplier.id).details = {'own_brand': 'House Brand'}
    assert api.get(path).json()['result']['documents'][0]['items'][0]['manufacturer'] == 'House Brand'
    choices = '/api/v1/ai/quote-choices'
    for key, value, expected in (('product_group', 'Новая группа', 'Новая группа'),
                                 ('storage_temperature', '4–9°C', '4-9'), ('transport_hazard', 'UN 1234', 'UN1234')):
        assert api.post(choices, json={'kind': key, 'value': value}).json()['value'] == expected
        assert expected in api.get(choices).json()[key]
    assert api.post(choices, json={'kind': 'transport_hazard', 'value': 'GHS08'}).status_code == 422
    details = dict(article=row['article'], manufacturer=row['manufacturer'], name=row['name'], cas=row['cas'],
                   packaging=row['packaging'], product_group='Новая группа', storage_temperature='4-9', transport_hazard='UN1234')
    new = dict(source_index=0, catalog_action='product', details=details, quantity=row['draft_quantity'],
               unit_price=row['draft_unit_price'], delivery_days='21', currency_id=row['currency_id'])
    other = {**new, 'details': {**details, 'packaging': '250 mg'}, 'unit_price': ''}
    new.update(source_request_item_id=position['id'], source_version=position['version'])
    body = {'version': 1, 'action': 'save', 'draft': {'supplier_id': supplier.id, 'rows': [new, other]}}
    assert api.post(endpoint, json=body).status_code == 200
    body.update(action='post', version=2)
    assert api.post(endpoint, json=body).status_code == 422
    with crm['sessions']() as db:
        assert not db.scalar(select(Nomenclature.id).where(Nomenclature.article == 'CP-CS7029'))
        assert not db.get(RequestItem, position['id']).nomenclature_id
    other['unit_price'] = '15000'
    headers = {'Idempotency-Key': str(uuid4())}
    result = api.post(endpoint, json=body, headers=headers)
    assert result.status_code == 200, result.text
    assert api.post(endpoint, json=body, headers=headers).json() == result.json()
    with crm['sessions']() as db:
        product = db.scalars(select(Nomenclature).where(Nomenclature.article == 'CP-CS7029')).one()
        assert product.manufacturer == 'Chemicea' and product.transport_hazard == 'UN1234'
        assert product.storage_temperature == '4-9'
        assert {p.value for p in db.scalars(select(Packing).where(Packing.nomenclature_id == product.id))} == {100, 250}
        source = db.get(RequestItem, position['id'])
        assert source.nomenclature_id == product.id and source.quantity == 20 and source.unit == 'pcs'
        assert len(list(db.scalars(select(QuoteItem).where(QuoteItem.nomenclature_id == product.id)))) == 2


def test_crm_template_keeps_unit_price_for_multiple_packs():
    from app.crm.table_imports import QUOTE_COLUMNS

    book = Workbook()
    book.active.append(list(QUOTE_COLUMNS.values()))
    values = dict(supplier_code='3', article='CP-CS7029', name='Test', packing_value=100,
                  packing_unit='мг', quantity=3, unit_price=7000, currency='INR', delivery_days=21)
    book.active.append([values.get(field) for field in QUOTE_COLUMNS])
    stream = io.BytesIO()
    book.save(stream)
    items = explicit_workbook_items(stream.getvalue())
    assert items and items[0]['packaging'] == '100 мг'
    assert items[0]['quantity'] == '3' and items[0]['price_basis'] == items[0]['quantity_basis'] == 'package'
    assert items[0]['unit_price'] == '7000' and items[0]['delivery_days'] == 21
