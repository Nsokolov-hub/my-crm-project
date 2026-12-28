import io
from uuid import uuid4
from xml.etree.ElementTree import fromstring
from zipfile import ZipFile

from openpyxl import Workbook, load_workbook
from sqlalchemy import select

from app.core.models import PermissionGrant, User
from app.customs import worker
from app.customs.data import parse_file
from app.customs.models import CustomsRow
from tests.support.crm import login

BASE = '/api/v1/ai/customs'


def excel_rows() -> bytes:
    book = Workbook()
    sheet = book.active
    sheet.append(['№', 'Наименование на русском', 'Наименование на английском', 'Производитель или бренд',
                  'Фасовка', 'Количество', 'Артикул / CAS', 'Описание', 'Примечания'])
    for number in range(2, 97):
        sheet.append([number, f'Продукт {number}', f'Product {number}', 'Manufacturer',
                      '2' if number == 32 else '100 mg', 2, '' if number == 49 else '64-17-5',
                      'Описание', 'Уточнение' if number == 76 else ''])
    stream = io.BytesIO()
    book.save(stream)
    book.close()
    return stream.getvalue()


def test_order_preserved_for_95_items_and_missing_identifiers():
    rows = parse_file(excel_rows(), 'source.xlsx')
    assert len(rows) == 95
    assert [row['fields']['row_number'] for row in rows] == [str(n) for n in range(2, 97)]
    assert rows[47]['fields']['name_ru'] == 'Продукт 49' and 'cas' not in rows[47]['fields']
    assert rows[30]['fields']['packaging'] == '2'
    assert rows[-1]['original']['values'][0] == '96'


def test_background_import_search_review_and_exports(crm, monkeypatch):
    login(crm)
    client = crm['client']
    monkeypatch.setattr(worker, 'scan_content', lambda _content: True)
    key = str(uuid4())
    upload = {'file': ('source.xlsx', excel_rows(), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')}
    # XLSX serialization can vary; same bytes replay the same batch.
    result = client.post(BASE + '/import', data={'title': '95 строк'}, files=upload, headers={'Idempotency-Key': key})
    assert result.status_code == 200, result.text
    batch_id = result.json()['id']
    assert result.json()['status'] == 'processing'
    assert client.post(BASE + '/import', data={'title': '95 строк'}, files=upload, headers={'Idempotency-Key': key}).json()['id'] == batch_id
    assert worker.run_one(crm['sessions'])
    path = BASE + '/' + batch_id
    batch = client.get(path).json()
    assert batch['total'] == 95 and batch['rows'][30]['issues'][0]['code'] == 'PACK_UNCLEAR'
    target = batch['rows'][0]
    created = client.post(path + '/command', json={'version': batch['version'], 'action': 'check', 'row_ids': [target['id']], 'external_search': False})
    assert created.status_code == 200, created.text
    monkeypatch.setattr(worker, 'external_check', lambda *_: (_ for _ in ()).throw(AssertionError('Unexpected public search')))
    assert worker.run_one(crm['sessions'])
    batch = client.get(path).json()
    assert batch['rows'][0]['check_status'] == 'completed' and batch['rows'][1]['check_status'] == 'idle'
    assert batch['rows'][0]['fields']['cas'] == '64-17-5'
    ready = client.post(path + '/command', json={'version': batch['version'], 'action': 'ready'})
    assert ready.status_code == 409
    result = client.get(path + '/export/xlsx')
    assert result.status_code == 200
    book = load_workbook(io.BytesIO(result.content))
    assert book.sheetnames == ['Товары', 'Источники', 'Ошибки и противоречия', 'Недостающие сведения', 'Информация о проверке', 'Исходные строки']
    assert book['Товары'].max_row == 96 and book['Товары']['A96'].value == '96'
    assert 'ЧЕРНОВИК' in str(book['Товары'].cell(2, book['Товары'].max_column - 1).value)
    book.close()
    response = client.get(path + '/export/docx')
    assert response.status_code == 200
    with ZipFile(io.BytesIO(response.content)) as archive:
        doc = fromstring(archive.read('word/document.xml'))
    text = ' '.join(doc.itertext())
    assert 'Продукт 96' in text and 'Продукт 49' in text


def test_review_reopen_and_owner_permissions(crm):
    login(crm)
    client = crm['client']
    body = {'title': 'Досье', 'rows': [{'name_ru': 'Этанол', 'manufacturer': 'A', 'cas': '64-17-5',
            'article': 'X-1', 'packaging': '100 мл', 'quantity': '2', 'description': 'Реактив', 'sds': 'SDS-1'}]}
    created = client.post(BASE, json=body)
    assert created.status_code == 200, created.text
    batch = created.json()
    detail = BASE + '/' + batch['id']
    row = batch['rows'][0]
    path = detail + '/rows/' + row['id']
    invalid = client.post(path, json={'version': row['version'], 'fields': {'cas': '64-17-6'}, 'action': 'review'})
    assert invalid.status_code == 422
    review = client.post(path, json={'version': row['version'], 'action': 'review'})
    assert review.status_code == 200, review.text
    assert review.json()['review_status'] == 'reviewed'
    assert client.post(path, json={'version': review.json()['version'], 'fields': {'description': 'Changed'}}).status_code == 409
    batch = client.get(detail).json()
    ready = client.post(detail + '/command', json={'version': batch['version'], 'action': 'ready'})
    assert ready.json()['stage'] == 'ready'
    sent = client.post(detail + '/command', json={'version': ready.json()['version'], 'action': 'sent'})
    assert sent.json()['stage'] == 'sent'
    rework = client.post(detail + '/command', json={'version': sent.json()['version'], 'action': 'rework', 'reason': 'Новый документ'})
    assert rework.json()['stage'] == 'rework'
    reopened = client.post(path, json={'version': review.json()['version'], 'action': 'reopen'})
    assert reopened.status_code == 200 and reopened.json()['review_status'] == 'draft'
    with crm['sessions'].begin() as db:
        employee = db.get(User, crm['manager'].id)
        employee.ai_enabled = True
        db.add(PermissionGrant(user_id=employee.id, code='catalog.read', scope='all'))
        db.add(PermissionGrant(user_id=employee.id, code='exports.download', scope='all'))
        saved = db.scalar(select(CustomsRow).where(CustomsRow.id == row['id']))
        assert saved.original['fields']['cas'] == '64-17-5' and len(saved.history) == 2
    login(crm, crm['manager'].email)
    assert client.get(BASE).json()['items'] == []
    assert client.get(detail).status_code == 404
    assert client.get(detail + '/export/xlsx').status_code == 404


def test_product_photo_is_embedded_only_after_employee_review(monkeypatch):
    import base64

    from PIL import Image

    from app.customs import checks
    from app.customs.exports import word
    from app.customs.models import CustomsBatch

    data = io.BytesIO()
    Image.new('RGB', (32, 32), 'white').save(data, format='JPEG')
    image_url = 'https://www.sigmaaldrich.com/product/photo.jpg'
    page_url = 'https://www.sigmaaldrich.com/product/abc123'
    monkeypatch.setattr(checks, 'cached_results', lambda query: [(page_url, (1, 'Product ABC123', 'ABC123', 'sigmaaldrich.com'))])
    monkeypatch.setattr(checks, 'official_page', lambda *_: ('ABC123 technical catalogue', image_url))
    monkeypatch.setattr(checks, 'product_image', lambda *_: data.getvalue())
    suggestions, _, _ = checks.external_check({'article': 'ABC123', 'manufacturer': 'Sigma Aldrich'})
    photo = next(suggestion for suggestion in suggestions if suggestion['field'] == 'image')
    assert photo['value'] == image_url and photo['source']['scope'] == 'unverified'
    assert base64.b64decode(photo['source']['image_jpeg']) == data.getvalue()
    batch = CustomsBatch(title='Тест фото', columns=['row_number', 'name_ru'], stage='draft')
    row = CustomsRow(position=1, fields={'row_number': '1', 'name_ru': 'Товар', 'image': image_url},
                    sources=[{**photo['source'], 'kind': 'accepted_image_candidate'}], issues=[], review_status='draft')
    with ZipFile(io.BytesIO(word(batch, [row]))) as archive:
        assert not any(path.startswith('word/media/') for path in archive.namelist())
    row.review_status = 'reviewed'
    with ZipFile(io.BytesIO(word(batch, [row]))) as archive:
        assert archive.read('word/media/image1.jpg') == data.getvalue()
        assert 'word/_rels/document.xml.rels' in archive.namelist()
        fromstring(archive.read('word/document.xml'))


def test_bulk_accept_only_unambiguous_missing_crm_values_and_questions(crm):
    login(crm)
    client = crm['client']
    response = client.post(BASE, json={'title': 'Подсказки', 'source_kind': 'manual', 'rows': [
        {'name_ru': 'Товар', 'article': 'X123', 'manufacturer': 'Maker'}]})
    assert response.status_code == 200, response.text
    batch = response.json()
    path = BASE + '/' + batch['id']
    row_id = client.get(path).json()['rows'][0]['id']
    with crm['sessions'].begin() as db:
        row = db.get(CustomsRow, row_id)
        row.check_status = 'completed'
        row.suggestions = [
            {'field': 'formula', 'value': 'H2O', 'source': {'kind': 'crm', 'scope': 'product', 'fields': ['formula']}},
            {'field': 'storage', 'value': '2-8', 'source': {'kind': 'crm', 'scope': 'product', 'fields': ['storage']}},
            {'field': 'storage', 'value': '-20', 'source': {'kind': 'reviewed', 'scope': 'product', 'fields': ['storage']}},
            {'field': 'image', 'value': 'https://example.org/analogue.jpg', 'source': {'kind': 'image_candidate', 'scope': 'unverified', 'fields': ['image']}},
        ]
    response = client.post(path + '/command', json={'version': batch['version'], 'action': 'accept_confirmed'})
    assert response.status_code == 200, response.text
    row = response.json()['rows'][0]
    assert row['fields']['formula'] == 'H2O' and not row['fields'].get('storage') and not row['fields'].get('image')
    questions = client.get(path + '/questions').json()
    assert questions['positions'] == 1 and 'X123' in questions['text'] and 'Фасовка' in questions['text']
