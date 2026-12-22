from io import BytesIO

from openpyxl import load_workbook

from app.crm.models import Nomenclature, QuoteItem, RequestItem
from tests.support.business import cmd, structured
from tests.support.crm import login, post


def test_atomic_import_and_template(crm):
    login(crm)
    client = crm['client']
    base = '/api/v1/restrictions'
    workbook = load_workbook(BytesIO(client.get(base+'/template').content))
    rows = workbook.active
    rows.append(['Тест', '7732–18–5', 'H2O', 'Вода', 'Учебная позиция'])
    rows.append(['Тест 2', '7732-18-0'])

    def send():
        stream = BytesIO()
        workbook.save(stream)
        return client.post(base+'/import', files={'file': ('template.xlsx', stream.getvalue())})

    assert send().status_code == 422
    assert client.get(base).json()['total'] == 0
    rows['B3'] = '7732185'
    assert send().status_code == 422
    rows['B3'] = '64-17-5'
    assert send().json() == {'added': 2}
    assert send().status_code == 409
    assert client.get(base+'?q=H2O').json()['items'][0]['cas'] == '7732-18-5'
    login(crm, 'manager@example.com')
    assert send().status_code == 403


def test_restriction_scope_and_revocation(crm):
    req, data, _, _ = structured(crm, owner=crm['manager'].id)
    path = '/requests/'+req['id']
    with crm['sessions'].begin() as db:
        quote = db.get(QuoteItem, data['selections'][0]['quote_item_id'])
        db.get(Nomenclature, quote.nomenclature_id).cas = '7732 – 18 – 5'
        db.get(RequestItem, quote.source_request_item_id).cas = '64-17-5'

    def review():
        return crm['client'].get('/api/v1'+path+'/quote-items?all=true').json()['restrictions']

    def blocked():
        for suffix in ('/calculations', '/calculations/preview'):
            assert cmd(crm, path+suffix, data, status=422)['code'] == 'RESTRICTED_CAS'

    post(crm, '/restrictions', {'name': 'Test', 'cas': '7732-18-5'}, 200)
    blocked()
    decision = {'approved': True, 'revision': review()['revision']}
    login(crm, 'manager@example.com')
    post(crm, path+'/restriction-decision', decision, 403)
    login(crm)
    post(crm, path+'/restriction-decision', decision, 200)
    assert not review()['items'][0]['blocked']
    cmd(crm, path+'/calculations/preview', data)
    post(crm, '/restrictions', {'name': 'Second', 'cas': '64-17-5'}, 200)
    blocked()
    post(crm, path+'/restriction-decision', decision, 409)
    post(crm, path+'/restriction-decision', {'approved': True, 'revision': review()['revision']}, 200)
    cmd(crm, path+'/calculations/preview', data)
    post(crm, path+'/restriction-decision', {'approved': False, 'revision': review()['revision']}, 200)
    blocked()
