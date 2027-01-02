"""Administrative access, HMAC proxying and source command replay."""

import hashlib
import hmac
import json

import httpx

from app.core.config import settings
from app.core.models import PermissionGrant
from app.crm import stock_catalog
from tests.support.crm import login

PATH = '/api/v1/stock-catalog/management'
SECRET = 'supplier-management-site-secret'


def test_management_permission_hmac_audit_and_replay(crm, monkeypatch):
    calls = []

    def reply(request):
        assert str(request.url) == 'https://site.test/api/v1/crm/stock-management'
        stamp = request.headers['X-CRM-Timestamp']
        expected = 'sha256=' + hmac.new(SECRET.encode(), stamp.encode() + b'.' + request.content,
                                         hashlib.sha256).hexdigest()
        assert request.headers['X-CRM-Signature'] == expected
        body = json.loads(request.content)
        calls.append(body)
        if 'command' in body:
            assert len(body['request_id']) == 64
            assert body['actor'] == crm['admin'].id
            return httpx.Response(200, json={'changed': True})
        return httpx.Response(200, json={'enabled': True, 'settings': {}, 'sources': {'chimmed': {}},
                                        'sourceState': {}, 'runHistory': [], 'running': None, 'refresh': {},
                                        'refreshSources': [], 'configurableSources': ['chimmed'], 'commands': {},
                                        'changes': [], 'issues': []})

    monkeypatch.setattr(settings, 'site_events_url', 'https://site.test/api/v1/crm/events')
    monkeypatch.setattr(settings, 'site_events_secret', SECRET)
    monkeypatch.setattr(stock_catalog, 'http_client', lambda: httpx.Client(transport=httpx.MockTransport(reply)))
    client = crm['client']
    login(crm, email='manager@example.com')
    with crm['sessions'].begin() as db:
        db.add(PermissionGrant(user_id=crm['manager'].id, code='catalog.read', scope='all'))
    assert client.get(PATH).status_code == 403
    assert client.post(PATH, json={'action': 'run'}, headers={'Idempotency-Key': 'cmd-123'}).status_code == 403
    assert calls == []
    login(crm)
    assert client.get(PATH, params={'source': 'chimmed'}).status_code == 200
    assert calls[-1] == {'source': 'chimmed'}
    payload = {'action': 'run', 'source': 'chimmed', 'lane': 'refresh'}
    assert client.post(PATH, json=payload).status_code == 422
    headers = {'Idempotency-Key': 'cmd-123'}
    assert client.post(PATH, json=payload, headers=headers).status_code == 200
    assert client.post(PATH, json=payload, headers=headers).status_code == 200
    assert len(calls) == 2
    assert client.post(PATH, json={**payload, 'source': 'diam'}, headers=headers).status_code == 409
    assert calls[-1]['command'] == payload
