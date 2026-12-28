import json
from uuid import uuid4

import httpx
from pydantic import SecretStr

from app.assistant import inference, worker
from app.communication.models import FileRecord
from app.core.config import settings
from app.core.models import PermissionGrant
from app.crm.models import Counterparty, Request
from tests.support.crm import login


def test_quote_files_wait_for_scan_and_keep_source_links(crm, monkeypatch):
    monkeypatch.setattr(settings, 'crm_ai_base_url', 'http://127.0.0.1:8080/v1')
    monkeypatch.setattr(settings, 'crm_ai_api_key', SecretStr('test-only'))
    owner, manager = crm['admin'], crm['manager']
    with crm['sessions'].begin() as db:
        client = Counterparty(kind='client', name='Покупатель', owner_id=owner.id)
        db.add(client)
        db.flush()
        request = Request(title='Канцелярия', number='AI-TEST-1', client_id=client.id, owner_id=owner.id)
        db.add(request)
        db.add(PermissionGrant(user_id=manager.id, code='requests.read', scope='all'))
        db.flush()
        request_id = request.id

    login(crm)
    api = crm['client']
    path = f'/api/v1/ai/requests/{request_id}'
    headers = {'Idempotency-Key': str(uuid4())}
    uploads = [('files', ('offer.csv', b'article,price\nP-001,12.34', 'text/csv')),
               ('files', ('another.csv', b'article,price\nP-002,13.50', 'text/csv'))]
    first = api.post(f'{path}/quotes', files=uploads, headers=headers)
    assert first.status_code == 202, first.text
    queued = first.json()
    assert queued['status'] == 'queued'
    assert api.post(f'{path}/quotes', files=uploads, headers=headers).json()['id'] == queued['id']
    assert len(api.get(f'{path}/jobs').json()['items']) == 1
    assert not worker.run_one(crm['sessions'])

    with crm['sessions'].begin() as db:
        for source in queued['files']:
            row = db.get(FileRecord, source['id'])
            assert row.classification == 'purchase' and row.request_id == request_id
            row.status = 'clean' if row.name == 'offer.csv' else 'infected'

    model_calls = []

    def fake_extract(data, filename):
        model_calls.append((data, filename))
        return {'supplier': 'Поставщик', 'payment_terms': 'Предоплата', 'items': [
            {'name': 'Папка', 'article': 'P-001', 'cas': None, 'packaging': '10 шт', 'quantity': '2',
             'unit_price': '12.34', 'currency': 'RUB', 'delivery_days': 5, 'page': None},
        ]}

    monkeypatch.setattr(worker, 'extract_offer', fake_extract)
    assert worker.run_one(crm['sessions'])
    assert worker.run_one(crm['sessions'])
    assert not worker.run_one(crm['sessions'])
    assert model_calls == [(b'article,price\nP-001,12.34', 'offer.csv')]
    detail = api.get(f"{path}/jobs/{queued['id']}")
    assert detail.status_code == 200, detail.text
    result = detail.json()
    assert result['status'] == 'completed'
    assert {source['status'] for source in result['files']} == {'failed', 'completed'}
    document = result['result']['documents'][0]
    assert document['file_id'] == next(source['id'] for source in queued['files'] if source['name'] == 'offer.csv')
    assert document['items'][0]['article'] == 'P-001'

    login(crm, 'manager@example.com')
    assert api.get(f"{path}/jobs/{queued['id']}").status_code == 403
    assert api.get(f"/api/v1/files/{document['file_id']}/download").status_code == 403


def test_model_requires_complete_structured_output(monkeypatch):
    monkeypatch.setattr(settings, 'crm_ai_model', 'kimi-vl')
    sample = inference.SourcePart([{'type': 'text', 'text': 'Пример'}])

    def model(request):
        assert request.url.path == '/v1/chat/completions'
        assert b'json_schema' in request.content
        schema = json.loads(request.content)['response_format']['json_schema']['schema']
        assert {'manufacturer', 'lead_time'} <= set(schema['$defs']['OfferLine']['required'])
        return httpx.Response(200, json={'choices': [{'finish_reason': 'length', 'message': {'content': '{}'}}]})

    with httpx.Client(base_url='http://127.0.0.1:8080/v1/', transport=httpx.MockTransport(model)) as client:
        try:
            inference.read_offer_part(client, sample)
        except inference.DomainError as exc:
            assert exc.code == 'AI_INCOMPLETE'
        else:
            raise AssertionError('The truncated response must not be stored')


def test_quote_uses_explicit_document_delivery_when_model_leaves_it_empty(monkeypatch):
    monkeypatch.setattr(settings, 'crm_ai_base_url', 'http://127.0.0.1:8080/v1')
    monkeypatch.setattr(settings, 'crm_ai_api_key', SecretStr('test-only'))
    first = inference.OfferLine(name='Папка', article='00042', cas=None, packaging='10 шт.',
                                quantity='3', quantity_basis='package', unit_price='120.75', price_basis='package',
                                currency='RUB', delivery_days=None)
    second = first.model_copy(update={'delivery_days': 8})
    third = first.model_copy(update={'lead_time': '3–5 weeks'})
    fourth = first.model_copy(update={'lead_time': 'Ready stock'})
    result = inference.OfferPart(supplier=None, payment_terms=None, document_delivery_days=None,
                                 items=[first, second, third, fourth])
    monkeypatch.setattr(inference, 'read_offer_part', lambda client, part: result)

    def days(source: str) -> list:
        return [row['delivery_days'] for row in inference.extract_offer(source.encode(), 'quote.txt')['items']]

    assert days('Условия оплаты: 30 дней\nСрок поставки: 5 дней.') == [5, 8, 35, None]
    assert days('Срок поставки: 5 дней.\nСрок поставки: 12 дней.') == [None, 8, 35, None]
    assert days('Срок поставки: 5–7 дней.') == [7, 8, 35, None]


def test_grouped_prices_and_lead_time_text_stay_readable():
    line = inference.OfferLine(
        name='Cloprostenol Sodium RS', article='1140666', cas=None, packaging='400 mg*2',
        quantity='2', quantity_basis='package', unit_price='4,53,410', price_basis='package',
        currency='USD', delivery_days=None, lead_time='1 to 2 weeks',
    )
    assert line.unit_price == '453410'
    assert line.lead_time == '1 to 2 weeks'
    western = line.model_validate({**line.model_dump(), 'unit_price': '1,335,500'})
    decimal = line.model_validate({**line.model_dump(), 'unit_price': '120,75'})
    assert western.unit_price == '1335500'
    assert decimal.unit_price == '120.75'


def test_quote_source_preserves_multiple_cas_and_flags_disagreeing_commercial_terms(monkeypatch):
    monkeypatch.setattr(settings, 'crm_ai_base_url', 'http://127.0.0.1:8080/v1')
    monkeypatch.setattr(settings, 'crm_ai_api_key', SecretStr('test-only'))
    monkeypatch.setattr(inference, '_read_metadata', lambda client, text: inference.OfferMetadata(
        supplier=None, payment_terms='45 days', document_delivery_days=None, document_currency='INR'))
    raw = ('Freight: 0 INR\nValidity: 30 days\n'
           'Name\tArticle\tCAS\tPack Size\tQty\tUnit Price (INR)\tAmount (INR)\tLead Time\n'
           'Mixture\t001\t50 - 00 - 0; 64-17-5\t100 mg\t1\t7000\t7000\t2–3 weeks\n'
           'Terms and Conditions:\nShipping Charges: INR 1000\nValidity: 4 weeks\n')
    result = inference.extract_offer(raw.encode(), 'quote.txt')
    item = result['items'][0]
    assert item['cas'] is None and item['cas_numbers'] == ['50-00-0', '64-17-5']
    assert item['cas_raw'] == '50 - 00 - 0; 64-17-5' and item['warnings']
    assert item['lead_time_min_days'] == 14 and item['lead_time_max_days'] == 21
    assert item['delivery_days'] == 21 and item['line_total'] == '7000'
    assert result['payment_terms'] == '45 days'
    assert result['freight'] is None and result['validity'] is None
    assert any('стоимость доставки' in warning for warning in result['warnings'])
    assert any('срок действия КП' in warning for warning in result['warnings'])


def test_native_table_keeps_exact_values_if_metadata_service_is_unavailable(monkeypatch):
    monkeypatch.setattr(settings, 'crm_ai_base_url', 'http://127.0.0.1:8080/v1')
    monkeypatch.setattr(settings, 'crm_ai_api_key', SecretStr('test-only'))

    def unavailable(*_args):
        raise inference.DomainError('AI_SERVER_ERROR', 'Сервис недоступен', 503)

    monkeypatch.setattr(inference, '_read_metadata', unavailable)
    text = 'Name\tCat No\tPacking\tQty (pcs)\tUnit Price (INR/pcs)\nBuffer\t00042\t50 mg\t2\t120.75'
    result = inference.extract_offer(text.encode(), 'offer.txt')
    assert result['warnings'] and result['supplier'] is None
    assert result['items'][0]['article'] == '00042'
    assert result['items'][0]['unit_price'] == '120.75'
    assert result['items'][0]['currency'] == 'INR'


def test_quote_inbox_stores_the_chosen_supplier(crm, monkeypatch):
    monkeypatch.setattr(settings, 'crm_ai_base_url', 'http://127.0.0.1:8080/v1')
    monkeypatch.setattr(settings, 'crm_ai_api_key', SecretStr('test-only'))
    owner = crm['admin']
    with crm['sessions'].begin() as db:
        client = Counterparty(kind='client', name='Покупатель', owner_id=owner.id)
        supplier = Counterparty(kind='supplier', name='Chemicea', owner_id=owner.id)
        db.add_all((client, supplier))
        db.flush()
        request = Request(title='Стандарты', number='AI-INBOX-1', client_id=client.id, owner_id=owner.id)
        db.add(request)
        db.flush()
        request_id, supplier_id = request.id, supplier.id

    login(crm)
    api = crm['client']
    files = [('files', ('offer.csv', b'name,price\nA,10', 'text/csv'))]
    missing = api.post('/api/v1/ai/quotes', data={'request_id': request_id}, files=files)
    assert missing.status_code == 422, missing.text
    created = api.post(
        '/api/v1/ai/quotes',
        data={'request_id': request_id, 'supplier_id': supplier_id},
        files=files,
        headers={'Idempotency-Key': str(uuid4())},
    )
    assert created.status_code == 202, created.text
    inbox = api.get('/api/v1/ai/quotes')
    assert inbox.status_code == 200, inbox.text
    item = next(row for row in inbox.json()['items'] if row['id'] == created.json()['id'])
    assert item['supplier_name'] == 'Chemicea'
    assert item['request_number'] == 'AI-INBOX-1'
