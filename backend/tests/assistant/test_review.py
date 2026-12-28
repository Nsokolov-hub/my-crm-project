from uuid import uuid4

from sqlalchemy import func, select

from app.assistant.models import QuoteAnalysis, QuoteAnalysisFile
from app.communication.models import FileRecord
from app.core.db import utcnow
from app.crm.models import Nomenclature, QuoteItem, QuoteSheet
from tests.support.business import structured
from tests.support.crm import login, post


def test_quote_review_can_pause_and_post_once(crm):
    req, data, _, _ = structured(crm, owner=crm['manager'].id)
    request = req['id']
    api = crm['client']
    with crm['sessions'].begin() as db:
        initial = db.get(QuoteItem, data['selections'][0]['quote_item_id'])
        count = db.scalar(select(func.count()).select_from(QuoteSheet))
        previous = db.get(Nomenclature, initial.nomenclature_id).manufacturer
        owner = crm['admin'].id
        job = QuoteAnalysis(request_id=request, author_id=owner)
        file = FileRecord(name='source.pdf', media_type='application/pdf', size=123, sha256='a'*64,
                          storage_key='review/test', author_id=owner, classification='purchase',
                          request_id=request, status='clean')
        db.add_all([file, job])
        db.flush()
        db.add(QuoteAnalysisFile(
            analysis_id=job.id, file_id=file.id, status='completed', available_at=utcnow(),
            result={'items': [{'name': 'sample', 'article': '001', 'unit_price': None}]}))
        path = f'/api/v1/ai/requests/{request}/jobs/{job.id}'
        endpoint = f'{path}/files/{file.id}/review'
        row = dict(source_index=0, details=dict(article='0001', manufacturer='USP', cas='7732-18-5',
                                               storage_temperature='2–8', product_group='Тест'))
        fields = dict(nomenclature_id=initial.nomenclature_id, packing_id=initial.packing_id,
                      quantity='1', currency_id=initial.currency_id, delivery_days='0', unit_price='25,45')
        supplier = initial.supplier_id

    body = {'version': 1, 'action': 'save', 'draft': {'rows': [row, {}]}}
    login(crm, 'manager@example.com')
    assert api.post(endpoint, json=body).status_code == 403
    login(crm)
    saved = api.post(endpoint, json=body)
    assert saved.status_code == 200, saved.text
    inbox = '/api/v1/ai/quotes?drafts=true'
    assert api.get(inbox).json()['items'][0]['files'][0]['review_status'] == 'draft'
    assert not api.get(inbox+'&page=2').json()['items']
    assert api.post(endpoint, json=body).status_code == 409
    doc = api.get(path).json()['result']['documents'][0]
    assert doc['review_version'] == 2 and len(doc['review']['draft']['rows']) == 2
    assert doc['review']['draft']['rows'][0]['details']['manufacturer'] == 'USP'
    assert doc['review']['field_decisions'][0]['manufacturer']['draft_value'] == 'USP'
    assert doc['review']['field_decisions'][0]['manufacturer']['confirmed_value'] is None
    assert doc['items'][0]['article'] == '001' and doc['items'][0]['unit_price'] is None
    body.update(version=2, action='post', draft={'supplier_id': supplier, 'rows': [row]})
    assert api.post(endpoint, json=body).status_code == 422
    with crm['sessions'].begin() as db:
        assert db.scalar(select(func.count()).select_from(QuoteSheet)) == count
    row.update(fields)
    headers = {'Idempotency-Key': str(uuid4())}
    result = api.post(endpoint, json=body, headers=headers)
    assert result.status_code == 200, result.text
    assert api.post(endpoint, json=body, headers=headers).json() == result.json()
    assert api.post(endpoint, json=body).status_code == 409
    assert not api.get(inbox).json()['items']
    receipt = result.json()
    reviewed = api.get(path).json()['result']['documents'][0]['review']['field_decisions'][0]
    assert reviewed['article']['original_value'] == '001'
    assert reviewed['article']['confirmed_value'] == '0001'
    assert reviewed['article']['final_value'] == '0001'
    item = api.get('/api/v1/quote-sheets/'+receipt['quote_id']).json()['items'][0]
    assert item['manufacturer'] == 'USP' and item['article'] == '0001'
    assert item['delivery_days'] == 0 and float(item['unit_price']) == 25.45
    assert item['offer_details']['product_group'] == 'Тест'
    with crm['sessions'].begin() as db:
        assert db.get(Nomenclature, fields['nomenclature_id']).manufacturer == previous
        assert db.scalar(select(func.count()).select_from(QuoteSheet)) == count+1
    post(crm, '/restrictions', {'name': 'Test', 'cas': '7732-18-5'}, 200)
    res = api.get(f'/api/v1/requests/{request}/quote-items?all=true').json()
    assert any(r['id'] == item['id'] and r['restriction']['blocked'] for r in res['items'])
