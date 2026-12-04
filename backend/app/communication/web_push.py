"""Opt-in browser delivery for new CRM notifications."""

import base64
import json
import re
from functools import lru_cache
from urllib.parse import urlsplit

import http_ece
import httpx
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from py_vapid import Vapid
from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from app.communication.notifications import notice_category, notification_scope
from app.core.config import settings
from app.core.db import as_utc, utcnow
from app.core.errors import DomainError
from app.core.models import Notification, OutboxEvent, PushSubscription, User

DEVICE_COOKIE = 'crm_push_device'
PUSH_TTL = 60 * 60
PUSH_PROVIDERS = {'android.googleapis.com', 'fcm.googleapis.com'}
PUSH_PROVIDER_SUFFIXES = ('.notify.windows.com', '.push.apple.com', '.push.services.mozilla.com')
CHAT_NOTICES = {'message', 'mention', 'call'}


def decode_key(value: str, length: int) -> bytes:
    if not re.fullmatch(r'[A-Za-z0-9_-]+', value):
        raise ValueError('Некорректный ключ')
    raw = base64.urlsafe_b64decode(value + '=' * (-len(value) % 4))
    if len(raw) != length or base64.urlsafe_b64encode(raw).decode().rstrip('=') != value:
        raise ValueError('Некорректный ключ')
    return raw


def endpoint_origin(endpoint: str) -> str:
    # Allow dedicated browser push services. Never use a caller-supplied host or follow redirects.
    if not endpoint.isascii() or any(char.isspace() or ord(char) < 32 or ord(char) == 127 for char in endpoint):
        raise ValueError('Некорректный адрес подписки')
    url = urlsplit(endpoint)
    host = url.hostname or ''
    if (url.scheme != 'https' or url.netloc.lower() != host or not url.path.startswith('/')
            or url.fragment or not (host in PUSH_PROVIDERS or host.endswith(PUSH_PROVIDER_SUFFIXES))):
        raise ValueError('Сервис доставки пуш-уведомлений не поддерживается')
    return f'https://{host}'


@lru_cache(maxsize=2)
def vapid_key(raw: str) -> tuple[Vapid, str] | None:
    try:
        decode_key(raw, 32)
        vapid = Vapid.from_raw(raw.encode())
        public = vapid.public_key.public_bytes(
            serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint,
        )
        return vapid, base64.urlsafe_b64encode(public).decode().rstrip('=')
    except ValueError:
        return None


def vapid_credentials() -> tuple[Vapid, str] | None:
    if not re.fullmatch(r'mailto:[^\s@]+@[^\s@]+\.[^\s@]+', settings.crm_push_vapid_subject):
        return None
    return vapid_key(settings.crm_push_vapid_private_key)


def remove_device(db: Session, device_id: str | None, user_id: str, *, other_user: bool = False) -> None:
    if device_id and len(device_id) == 36:
        owner = PushSubscription.user_id != user_id if other_user else PushSubscription.user_id == user_id
        db.execute(delete(PushSubscription).where(PushSubscription.id == device_id, owner))


def queue_push(db: Session, notification: Notification) -> None:
    credentials = vapid_credentials()
    if credentials is None:
        return
    kind = notification.event_key.split(':', 1)[0]
    if notice_category(notification.event_key) == 'system' and kind not in CHAT_NOTICES:
        return
    subscription_ids = db.scalars(select(PushSubscription.id).where(
        PushSubscription.user_id == notification.user_id, PushSubscription.vapid_key == credentials[1]))
    for subscription_id in subscription_ids:
        db.add(OutboxEvent(
            event_key=f'push:{notification.id}:{subscription_id}',
            kind='web.push',
            payload={'notification_id': notification.id, 'subscription_id': subscription_id},
        ))


def push_payload(notification: Notification) -> str:
    kind = notification.event_key.split(':', 1)[0]
    entity_id = notification.entity_id
    valid_id = re.fullmatch(r'[\w-]{1,36}', entity_id, re.ASCII)
    if notification.entity_type == 'chat' and valid_id:
        body = 'Новое уведомление о звонке' if kind == 'call' else 'Новое сообщение в чате'
        path = f'/chats?chat={entity_id}'
    elif notification.entity_type == 'request' and valid_id:
        body = 'В CRM новое уведомление о заявке'
        path = f'/requests/{entity_id}'
    elif notification.entity_type == 'site_request' and valid_id:
        body = 'В CRM новое уведомление о заявке с сайта'
        path = f'/site-requests?id={entity_id}'
    else:
        body = 'В CRM новое рабочее уведомление'
        path = '/notifications'
    # Notification text can be visible on a locked or shared device.
    return json.dumps({'body': body, 'path': path, 'tag': f'crm-{notification.id}'}, ensure_ascii=False)


def deliver_push(db: Session, event: OutboxEvent) -> str:
    credentials = vapid_credentials()
    ttl = int(PUSH_TTL - (utcnow() - as_utc(event.created_at)).total_seconds())
    if ttl <= 0:
        return 'expired'
    if credentials is None:
        raise DomainError('PUSH_VAPID_UNAVAILABLE', 'Рабочий обработчик не настроен для отправки пушей', 503)
    vapid, public_key = credentials
    subscription = db.get(PushSubscription, event.payload['subscription_id'])
    if subscription is None or subscription.vapid_key != public_key:
        return 'subscription_inactive'

    user = db.get(User, subscription.user_id)
    if user is None or not user.active:
        return 'recipient_inactive'
    notification = db.scalar(select(Notification).where(
        Notification.id == event.payload['notification_id'], Notification.user_id == user.id,
        Notification.read.is_(False), *notification_scope(db, user)))
    if notification is None:
        return 'notification_unavailable'
    if notification.entity_type in ('chat', 'site_request'):
        from app.communication.access import check_chat
        from app.integrations.site_requests import check_site_request

        try:
            check = check_chat if notification.entity_type == 'chat' else check_site_request
            check(db, user, notification.entity_id)
        except DomainError as exc:
            if exc.status in (403, 404):
                return 'notification_unavailable'
            raise

    try:
        origin = endpoint_origin(subscription.endpoint)
        encrypted = http_ece.encrypt(
            push_payload(notification).encode(), private_key=ec.generate_private_key(ec.SECP256R1()),
            dh=decode_key(subscription.p256dh, 65), auth_secret=decode_key(subscription.auth, 16),
            version='aes128gcm',
        )
    except ValueError:
        raise DomainError('PUSH_SUBSCRIPTION_INVALID', 'Подписка на пуш-уведомления повреждена', 422) from None
    headers = {
        **vapid.sign({'aud': origin, 'sub': settings.crm_push_vapid_subject}),
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        'TTL': str(ttl),
        'Topic': notification.id.replace('-', ''),
    }
    try:
        with httpx.stream('POST', subscription.endpoint, content=encrypted, headers=headers,
                          timeout=5, follow_redirects=False) as response:
            status = response.status_code
    except httpx.RequestError:
        raise DomainError('PUSH_PROVIDER_UNAVAILABLE', 'Сервис доставки пуш-уведомлений недоступен', 503) from None
    if status in (404, 410):
        db.delete(subscription)
        return 'subscription_expired'
    elif status in (408, 429) or status >= 500:
        raise DomainError('PUSH_PROVIDER_UNAVAILABLE', 'Сервис доставки пуш-уведомлений недоступен', 503)
    elif not 200 <= status < 300:
        raise DomainError('PUSH_DELIVERY_REJECTED', 'Сервис доставки отклонил пуш-уведомление', 422)
    return 'provider_accepted'
