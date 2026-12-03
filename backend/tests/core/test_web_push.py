import base64
import json
from contextlib import contextmanager
from types import SimpleNamespace
from uuid import uuid4

import http_ece
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from sqlalchemy import select

from app.communication import web_push
from app.core.config import settings
from app.core.models import OutboxEvent
from app.core.service import notify
from tests.support.crm import login

URL = '/api/v1/push/subscription'


def encode(value):
    return base64.urlsafe_b64encode(value).decode().rstrip('=')


def test_push_subscription_delivery_and_logout(crm, monkeypatch):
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
    assert client.get(URL).json()['active']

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
    with crm['sessions'].begin() as db:
        notify(db, crm['admin'].id, 'site-request:' + str(uuid4()), 'Private test title', 'site_request', str(uuid4()))
        push = db.scalar(select(OutboxEvent).where(OutboxEvent.kind == 'web.push'))
        assert push
        web_push.deliver_push(db, push)
    assert len(sent) == 1
    assert sent[0]['body'] == 'В CRM новое рабочее уведомление'
    assert sent[0]['path'] == '/notifications'
    assert 'Private test title' not in str(sent)

    assert client.post('/api/v1/auth/logout').status_code == 200
    login(crm)
    assert not client.get(URL).json()['active']
    assert client.delete(URL).status_code == 204
