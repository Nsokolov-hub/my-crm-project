import base64
import json
from contextlib import contextmanager
from datetime import timedelta
from hashlib import sha256
from types import SimpleNamespace
from uuid import uuid4

import http_ece
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from sqlalchemy import select

from app.communication import web_push
from app.communication.worker import process_events
from app.core.config import settings
from app.core.db import as_utc, utcnow
from app.core.models import Notification, OutboxEvent, PermissionGrant, PushSubscription
from tests.support.crm import login, post
from tests.support.site import deliver as receive_site_request
from tests.support.site import payload as site_payload

URL = '/api/v1/push/subscription'


def encode(value):
    return base64.urlsafe_b64encode(value).decode().rstrip('=')


def test_push_subscription_delivery_and_logout(site, monkeypatch):
    crm = site
    sender_key = ec.generate_private_key(ec.SECP256R1())
    private_value = sender_key.private_numbers().private_value.to_bytes(32, 'big')
    monkeypatch.setattr(settings, 'crm_push_vapid_private_key', encode(private_value))
    monkeypatch.setattr(settings, 'crm_push_vapid_subject', 'mailto:local-test@example.com')
    receiver_key = ec.generate_private_key(ec.SECP256R1())
    public_key = receiver_key.public_key().public_bytes(
        serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint,
    )
    auth = bytes(range(16))
    endpoint = 'https://fcm.googleapis.com/fcm/send/testing'
    keys = {'p256dh': encode(public_key), 'auth': encode(auth)}

    login(crm)
    client = crm['client']
    status = client.get(URL).json()
    assert status['public_key'] and not status['active']
    assert client.put(URL, json={'endpoint': 'https://127.0.0.1/push', 'keys': keys}).status_code == 422
    saved = client.put(URL, json={'endpoint': endpoint, 'keys': keys})
    assert saved.status_code == 200, saved.text
    assert saved.json()['active']
    fingerprint = sha256(f"{endpoint}\n{keys['p256dh']}\n{keys['auth']}".encode()).hexdigest()
    assert saved.json()['subscription_fingerprint'] == fingerprint
    assert client.get(URL).json()['subscription_fingerprint'] == fingerprint

    sent = []
    @contextmanager
    def provider(method, destination, *, content, headers, **options):
        assert (method, destination) == ('POST', endpoint)
        assert headers['Content-Encoding'] == 'aes128gcm'
        assert headers['Authorization'].startswith('vapid ')
        assert options['follow_redirects'] is False
        payload = http_ece.decrypt(content, private_key=receiver_key, auth_secret=auth, version='aes128gcm')
        sent.append(json.loads(payload))
        yield SimpleNamespace(status_code=201)

    monkeypatch.setattr(web_push.httpx, 'stream', provider)
    incoming = receive_site_request(site, site_payload())
    assert incoming.status_code == 201, incoming.text
    with crm['sessions'].begin() as db:
        push = db.scalar(select(OutboxEvent).where(OutboxEvent.kind == 'web.push'))
        assert push
        assert web_push.deliver_push(db, push) == 'provider_accepted'
    assert len(sent) == 1
    assert sent[0]['body'] == 'В CRM новое уведомление о заявке с сайта'
    assert sent[0]['path'] == '/site-requests?id=' + incoming.json()['id']
    assert 'Пример-Фарма' not in str(sent)

    assert client.post('/api/v1/auth/logout').status_code == 200
    login(crm)
    assert not client.get(URL).json()['active']
    assert client.delete(URL).status_code == 204


def test_message_and_request_assignment_reach_the_worker_once(crm, monkeypatch):
    sender = ec.generate_private_key(ec.SECP256R1()).private_numbers().private_value.to_bytes(32, 'big')
    monkeypatch.setattr(settings, 'crm_push_vapid_private_key', encode(sender))
    monkeypatch.setattr(settings, 'crm_push_vapid_subject', 'mailto:local-test@example.com')
    manager = crm['manager'].id
    with crm['sessions'].begin() as db:
        db.add(PermissionGrant(user_id=manager, code='chats.use', scope='all'))
        db.add(PushSubscription(user_id=manager, endpoint='https://fcm.googleapis.com/fcm/send/testing',
                                p256dh='unused', auth='unused', vapid_key=web_push.vapid_credentials()[1]))
    login(crm)
    client = post(crm, '/counterparties', {'name': 'Покупатель'})
    request_in = {'title': 'Заявка', 'client_id': client['id'], 'owner_id': manager}
    key = str(uuid4())
    assigned = post(crm, '/requests', request_in, key=key)
    assert post(crm, '/requests', request_in, key=key) == assigned
    own = post(crm, '/requests', {'title': 'Своя заявка', 'client_id': client['id']})
    reassigned = crm['client'].patch(f"/api/v1/requests/{own['id']}", json={
        'version': own['version'], 'owner_id': manager, 'reason': 'Передача заявки',
    })
    assert reassigned.status_code == 200, reassigned.text
    chat = post(crm, '/chats', {'title': 'Личный чат', 'kind': 'direct', 'member_ids': [manager]})
    post(crm, f"/chats/{chat['id']}/messages", {'content': 'Содержимое сообщения'})

    sent = []
    monkeypatch.setattr(web_push, 'deliver_push', lambda _db, event: sent.append(event.payload) or 'provider_accepted')
    with crm['sessions'].begin() as db:
        process_events(db)
        process_events(db)
        process_events(db)
        notices = db.scalars(select(Notification).where(Notification.user_id == manager)).all()
        assert sorted(notice.entity_id for notice in notices) == sorted([assigned['id'], own['id'], chat['id']])
        assert {info['notification_id'] for info in sent} == {notice.id for notice in notices}
        assert len(sent) == 3


def test_worker_retries_a_missing_delivery_configuration_instead_of_reporting_success(crm, monkeypatch):
    monkeypatch.setattr(web_push, 'vapid_credentials', lambda: None)
    with crm['sessions'].begin() as db:
        notice = OutboxEvent(event_key='push:test', kind='web.push', payload={})
        db.add(notice)
        db.flush()
        assert process_events(db)['retried'] == 1
        assert notice.status == 'pending' and notice.error == 'PUSH_VAPID_UNAVAILABLE'
        assert as_utc(notice.next_attempt_at) > utcnow()
        notice.created_at = utcnow() - timedelta(hours=2)
        assert web_push.deliver_push(db, notice) == 'expired'
