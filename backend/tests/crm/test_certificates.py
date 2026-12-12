from io import BytesIO
from uuid import uuid4
from zipfile import ZipFile

import pytest
from sqlalchemy import select

from app.communication import worker
from app.communication.certificates import certificate_attachments
from app.communication.models import FileRecord
from app.core.errors import DomainError
from app.core.models import OutboxEvent
from app.crm.models import Currency, QuoteItem, Request
from tests.support.business import request, structured
from tests.support.crm import login, post

PDF = b'%PDF-1.4\n%%EOF\n'


def upload(crm, names, expected_status, key=None):
    response = crm['client'].post('/api/v1/certificates/batch',
        files=[('files', (name, data, 'application/pdf')) for name, data in names],
        headers={'Idempotency-Key': key or str(uuid4())})
    assert response.status_code == expected_status, response.text
    return response.json()


def test_certificate_batches_and_request_scope(crm, monkeypatch):
    req, calc, _, _ = structured(crm)
    other_request = request(crm)
    post(crm, '/nomenclatures', {'name': 'Ещё один товар', 'article': 'A12',
                                 'packings': [{'value': '1', 'unit': 'pcs'}]})
    supplier = post(crm, '/counterparties', {'name': 'Второй поставщик', 'kind': 'supplier'})
    with crm['sessions']() as db:
        previous = db.get(QuoteItem, calc['selections'][0]['quote_item_id'])
        currency_id = db.scalar(select(Currency.id).where(Currency.code == 'RUB'))
        quote_line = {'nomenclature_id': previous.nomenclature_id, 'packing_id': previous.packing_id,
                      'quantity': '1', 'unit_price': '200', 'currency_id': currency_id, 'delivery_days': 14}
    post(crm, f"/requests/{req['id']}/quote-sheets", {'supplier_id': supplier['id'], 'items': [quote_line]})

    name = 'Сертификат_a123 (редакция).PDF'
    invalid = upload(crm, [(name, PDF), ('Нет артикула.pdf', PDF), ('A123_A12.pdf', PDF)], 422)
    assert 'артикул не найден' in str(invalid) and 'несколько артикулов' in str(invalid)
    invalid_pdf = upload(crm, [(name, PDF), ('A12.pdf', b'not a PDF')], 422)
    assert 'A12.pdf' in str(invalid_pdf)
    with crm['sessions']() as db:
        assert db.scalars(select(FileRecord)).all() == []
        assert db.scalars(select(OutboxEvent).where(OutboxEvent.kind == 'file.scan')).all() == []

    files = [(name, PDF), ('A12.pdf', PDF), ('A123.pdf', PDF + b'\n')]
    key = str(uuid4())
    result = upload(crm, files, 201, key=key)
    assert result['added'] == 3 and result['duplicates'] == 0
    assert upload(crm, files, 201, key=key) == result
    assert upload(crm, [(name, PDF)], 201)['duplicates'] == 1
    match, unrelated, second = result['items']
    assert match['article'] == 'A123' and match['status'] == 'quarantined'
    assert 'storage_key' not in match
    client = crm['client']
    path = f"/api/v1/requests/{req['id']}/certificates"
    assert {row['id'] for row in client.get(path).json()['items']} == {match['id'], second['id']}
    assert client.get('/api/v1/certificates', params={'q': 'a123'}).json()['total'] == 2
    assert client.get(f"{path}/{match['id']}/download").status_code == 409
    assert client.get(f"{path}/{unrelated['id']}/download").status_code == 404
    assert client.get(f"/api/v1/requests/{other_request['id']}/certificates").json() == {'items': []}

    monkeypatch.setattr(worker, 'scan_content', lambda _: True)
    with crm['sessions'].begin() as db:
        for event in db.scalars(select(OutboxEvent).where(OutboxEvent.kind == 'file.scan')).all():
            worker.dispatch(db, event)
        user = crm['admin']
        assert certificate_attachments(db, user, req['id'], [match['id']]) == [(name, PDF)]
        with pytest.raises(DomainError, match='Сертификат не относится'):
            certificate_attachments(db, user, req['id'], [unrelated['id']])
        db.get(Request, req['id']).owner_id = crm['manager'].id

    assert client.get(f"{path}/{match['id']}/download").content == PDF
    archive = client.get(f'{path}/archive')
    assert archive.status_code == 200
    with ZipFile(BytesIO(archive.content)) as zipped:
        assert set(zipped.namelist()) == {name, 'A123.pdf'}
        assert zipped.read(name) == PDF

    login(crm, 'manager@example.com')
    assert client.get('/api/v1/certificates').status_code == 403
    assert client.get(f'{path}/archive').status_code == 403
    assert client.get(f'/api/v1/files/{match["id"]}/download').status_code == 403
