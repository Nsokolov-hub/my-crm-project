import base64
import hmac
from datetime import timedelta
from uuid import uuid4

import pytest
from sqlalchemy import func, select

from app.communication.call_routes import FINISHED_TTL, LEG_TTL, maintain_chat_calls
from app.communication.models import ChatCall, ChatCallSignal
from app.core.config import settings
from app.core.db import utcnow
from app.core.models import PermissionGrant, User
from tests.support.crm import login, post

TURN = 'test-only-unpublished-turn-shared-secret-for-tests'
CANDIDATE = {
    'candidate': 'candidate:1 1 udp 2113937151 192.0.2.1 443 typ host',
    'sdpMid': '0',
    'sdpMLineIndex': 0,
    'usernameFragment': 'nAZ1',
}
CALLS = '/chat-calls'


@pytest.fixture
def setup_calls(crm, monkeypatch):
    monkeypatch.setattr(settings, 'crm_turn_urls', 'turn:relay.example.com:3478?transport=udp,turn:relay.example.com:3478?transport=tcp')
    monkeypatch.setattr(settings, 'crm_turn_secret', TURN)
    manager = crm['manager']
    with crm['sessions'].begin() as db:
        outsider = User(email='outsider@example.com', name='Посторонний', password_hash=crm['admin'].password_hash)
        db.add(outsider)
        db.flush()
        db.add_all([
            PermissionGrant(user_id=manager.id, code='chats.use', scope='all'),
            PermissionGrant(user_id=outsider.id, code='chats.use', scope='all'),
        ])
    login(crm)
    chat_id = post(crm, '/chats', {'title': 'Коллеги', 'kind': 'direct', 'member_ids': [manager.id]})['id']
    return crm, chat_id


def accepted_call(crm, chat_id):
    caller, callee = str(uuid4()), str(uuid4())
    call_id = post(crm, f'/chats/{chat_id}/calls', {'device_id': caller})['id']
    login(crm, 'manager@example.com')
    call = post(crm, f'{CALLS}/{call_id}/accept', {'device_id': callee}, status=200)
    assert call['status'] == 'accepted'
    return call_id, caller, callee


def signal(device, kind='offer', key=None, media='audio'):
    data = CANDIDATE if kind == 'ice' else {'type': kind, 'sdp': f'v=0\r\nm={media} 9 UDP/TLS/RTP/SAVPF 109\r\n'}
    return {'device_id': device, 'kind': kind, 'data': data, 'key': key or str(uuid4())}


def test_call_wait_accept_signal_turn_replay_and_end(setup_calls):
    crm, chat_id = setup_calls
    client = crm['client']
    caller, callee, extra, key = (str(uuid4()) for _ in range(4))
    start = f'/chats/{chat_id}/calls'
    started = post(crm, start, {'device_id': caller}, key=key)
    call_id = started['id']
    path = f'{CALLS}/{call_id}'
    assert started['status'] == 'ringing' and started['can_control']
    assert post(crm, start, {'device_id': caller}, key=key) == started
    assert post(crm, start, {'device_id': extra}, status=409)['code'] == 'CALL_BUSY'
    assert post(crm, path + '/accept', {'device_id': caller}, status=403)['code'] == 'CALL_ACCEPT_FORBIDDEN'
    assert post(crm, path + '/signals', signal(caller), status=409)['code'] == 'CALL_STATE_CONFLICT'

    login(crm, 'manager@example.com')
    active = client.get('/api/v1' + CALLS + '/active', params={'device_id': callee}).json()
    assert active == {'enabled': True, 'call': {
        'id': call_id, 'chat_id': chat_id, 'caller_id': crm['admin'].id, 'callee_id': crm['manager'].id,
        'peer_name': crm['admin'].name, 'status': 'ringing', 'can_control': True,
    }, 'ice_servers': []}
    accepted = post(crm, path + '/accept', {'device_id': callee}, status=200)
    assert accepted['status'] == 'accepted' and accepted['can_control']
    assert post(crm, path + '/accept', {'device_id': callee}, status=200) == accepted
    assert post(crm, path + '/accept', {'device_id': extra}, status=409)['code'] == 'CALL_OTHER_WINDOW'
    assert post(crm, path + '/end', {'device_id': extra, 'reason': 'ended'}, status=409)['code'] == 'CALL_OTHER_WINDOW'
    assert post(crm, path + '/signals', signal(callee, 'answer'), status=409)['code'] == 'CALL_SIGNAL_ORDER'

    detail = client.get('/api/v1' + path, params={'device_id': callee}).json()
    relay = detail['ice_servers'][0]
    assert relay['urls'][0].endswith('3478?transport=udp')
    expiration, username = relay['username'].split(':')
    assert int(expiration) > int(utcnow().timestamp())
    assert username == crm['manager'].id
    assert relay['credential'] == base64.b64encode(hmac.digest(TURN.encode(), relay['username'].encode(), 'sha1')).decode()
    other_window = client.get('/api/v1' + path, params={'device_id': extra}).json()
    assert not other_window['call']['can_control'] and other_window['ice_servers'] == []

    login(crm)
    invalid = signal(caller, media='video')
    assert post(crm, path + '/signals', invalid, status=422)['code'] == 'VALIDATION_ERROR'
    offer = signal(caller)
    assert post(crm, path + '/signals', offer) == {'seq': 1}
    assert post(crm, path + '/signals', offer) == {'seq': 1}
    offer['data']['sdp'] += 'a=sendrecv\r\n'
    assert post(crm, path + '/signals', offer, status=409)['code'] == 'IDEMPOTENCY_CONFLICT'
    assert post(crm, path + '/signals', signal(caller, 'ice')) == {'seq': 2}
    assert client.get('/api/v1' + path, params={'device_id': caller}).json()['signals'] == []

    login(crm, 'manager@example.com')
    page = client.get('/api/v1' + path, params={'device_id': callee}).json()
    assert [(record['seq'], record['kind']) for record in page['signals']] == [(1, 'offer'), (2, 'ice')]
    assert page['signals'][0]['data'] == signal(caller)['data']
    assert client.get('/api/v1' + path, params={'device_id': extra}).json()['signals'] == []
    assert client.get('/api/v1' + path, params={'device_id': callee, 'after': 1}).json()['signals'] == [
        {'seq': 2, 'kind': 'ice', 'data': CANDIDATE},
    ]
    assert post(crm, path + '/signals', signal(callee, 'answer')) == {'seq': 3}
    assert post(crm, path + '/signals', signal(callee, 'ice')) == {'seq': 4}
    finished = post(crm, path + '/end', {'device_id': callee, 'reason': 'ended'}, status=200)
    assert finished['status'] == 'ended'
    with crm['sessions']() as db:
        assert db.scalar(select(func.count()).select_from(ChatCallSignal)) == 0
    login(crm)
    final = client.get('/api/v1' + path, params={'device_id': caller}).json()
    assert final['call']['status'] == 'ended' and final['signals'] == [] and final['ice_servers'] == []


def test_calls_are_limited_to_direct_chat_members(setup_calls):
    crm, chat_id = setup_calls
    client = crm['client']
    caller = str(uuid4())
    group = post(crm, '/chats', {'kind': 'group', 'title': 'Команда', 'member_ids': [crm['manager'].id]})
    assert post(crm, f'/chats/{group["id"]}/calls', {'device_id': caller}, status=422)['code'] == 'CALL_DIRECT_ONLY'
    call_id = post(crm, f'/chats/{chat_id}/calls', {'device_id': caller})['id']
    path = f'{CALLS}/{call_id}'
    login(crm, 'outsider@example.com')
    assert client.get('/api/v1' + CALLS + '/active', params={'device_id': caller}).json()['call'] is None
    assert client.get('/api/v1' + path, params={'device_id': caller}).status_code == 404
    assert post(crm, path + '/accept', {'device_id': caller}, status=404)['code'] == 'NOT_FOUND'
    assert post(crm, path + '/end', {'device_id': caller, 'reason': 'failed'}, status=404)['code'] == 'NOT_FOUND'
    assert post(crm, path + '/signals', signal(caller), status=404)['code'] == 'NOT_FOUND'
    assert post(crm, f'/chats/{chat_id}/calls', {'device_id': caller}, status=404)['code'] == 'NOT_FOUND'


def test_missed_and_abandoned_calls_expire_and_clear_signals(setup_calls):
    crm, chat_id = setup_calls
    client = crm['client']
    device = str(uuid4())
    first = post(crm, f'/chats/{chat_id}/calls', {'device_id': device})
    with crm['sessions'].begin() as db:
        db.get(ChatCall, first['id']).expires_at = utcnow() - timedelta(seconds=1)
    assert client.get('/api/v1' + CALLS + '/active', params={'device_id': device}).json()['call'] is None
    read = client.get('/api/v1' + CALLS + '/' + first['id'], params={'device_id': device}).json()
    assert read['call']['status'] == 'missed'

    second, caller, callee = accepted_call(crm, chat_id)
    login(crm)
    assert post(crm, f'{CALLS}/{second}/signals', signal(caller)) == {'seq': 1}
    with crm['sessions'].begin() as db:
        db.get(ChatCall, second).callee_seen_at = utcnow() - LEG_TTL - timedelta(seconds=1)
        maintain_chat_calls(db)
        assert db.get(ChatCall, second).status == 'ended'
        assert db.scalar(select(func.count()).select_from(ChatCallSignal)) == 0
        db.get(ChatCall, first['id']).finished_at = utcnow() - FINISHED_TTL - timedelta(seconds=1)
        maintain_chat_calls(db)
        assert db.get(ChatCall, first['id']) is None
    final = client.get(f'/api/v1{CALLS}/{second}', params={'device_id': caller}).json()
    assert final['call']['status'] == 'ended'
    assert final['ice_servers'] == []


def test_calls_disabled_without_turn(setup_calls, monkeypatch):
    crm, chat_id = setup_calls
    monkeypatch.setattr(settings, 'crm_turn_secret', '')
    device = str(uuid4())
    assert crm['client'].get('/api/v1' + CALLS + '/active', params={'device_id': device}).json() == {
        'enabled': False, 'call': None, 'ice_servers': [],
    }
    result = post(crm, f'/chats/{chat_id}/calls', {'device_id': device}, status=503)
    assert result['code'] == 'CALLS_UNAVAILABLE'



def test_cancelling_at_the_same_time_the_recipient_answers_releases_the_call(setup_calls):
    crm, chat_id = setup_calls
    call_id, caller, _ = accepted_call(crm, chat_id)
    login(crm)
    result = post(crm, f'{CALLS}/{call_id}/end', {'device_id': caller, 'reason': 'cancelled'}, status=200)
    assert result['status'] == 'ended'
