from hashlib import sha256

from cryptography.hazmat.primitives.asymmetric import ec
from fastapi import APIRouter, Request, Response
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import select

from app.communication.web_push import (
    DEVICE_COOKIE,
    decode_key,
    endpoint_origin,
    remove_device,
    vapid_credentials,
)
from app.core.config import settings
from app.core.db import DB
from app.core.errors import DomainError
from app.core.models import AuthSession, PushSubscription
from app.core.schemas import Input
from app.core.security import Actor
from app.core.service import advisory

router = APIRouter(prefix='/push', tags=['Пуш-уведомления'])


class PushKeys(Input):
    p256dh: str = Field(min_length=87, max_length=87)
    auth: str = Field(min_length=22, max_length=22)

    @field_validator('p256dh')
    @classmethod
    def validate_public_key(cls, value: str) -> str:
        ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), decode_key(value, 65))
        return value

    @field_validator('auth')
    @classmethod
    def validate_auth_secret(cls, value: str) -> str:
        decode_key(value, 16)
        return value


class PushInput(Input):
    endpoint: str = Field(max_length=2048)
    keys: PushKeys

    @field_validator('endpoint')
    @classmethod
    def validate_endpoint(cls, value: str) -> str:
        endpoint_origin(value)
        return value


class PushStatus(BaseModel):
    active: bool
    public_key: str | None
    subscription_fingerprint: str | None = None


def status_of(public_key: str | None, row: PushSubscription | None) -> PushStatus:
    # A browser can replace its endpoint or encryption keys without changing the existing device cookie.
    fingerprint = sha256(f'{row.endpoint}\n{row.p256dh}\n{row.auth}'.encode()).hexdigest() if row else None
    return PushStatus(active=row is not None, public_key=public_key, subscription_fingerprint=fingerprint)


@router.get('/subscription', response_model=PushStatus)
def push_status(request: Request, user: Actor, db: DB) -> PushStatus:
    credentials = vapid_credentials()
    public_key = credentials[1] if credentials else None
    device_id = request.cookies.get(DEVICE_COOKIE)
    row = None
    if public_key and device_id and len(device_id) == 36:
        row = db.scalar(select(PushSubscription).where(
            PushSubscription.id == device_id, PushSubscription.user_id == user.id,
            PushSubscription.vapid_key == public_key,
        ))
    return status_of(public_key, row)


@router.put('/subscription', response_model=PushStatus)
def save_subscription(body: PushInput, request: Request, response: Response, user: Actor, db: DB) -> PushStatus:
    credentials = vapid_credentials()
    if credentials is None:
        raise DomainError('PUSH_DISABLED', 'На сервере не настроены пуш-уведомления', 503)
    _, public_key = credentials
    # Serialize with logout so a concurrent save cannot attach a device to a revoked session.
    session = db.scalar(select(AuthSession).where(AuthSession.id == request.state.auth_session.id)
                        .with_for_update().execution_options(populate_existing=True))
    if session is None or session.revoked:
        raise DomainError('SESSION_EXPIRED', 'Сеанс завершён. Войдите снова.', 401)

    advisory(db, f'push-endpoint:{sha256(body.endpoint.encode()).hexdigest()}')
    row = db.scalar(select(PushSubscription).where(PushSubscription.endpoint == body.endpoint).with_for_update())
    if row and row.user_id != user.id:
        # A site's browser subscription can outlive an account switch on a shared device.
        if (row.p256dh, row.auth) != (body.keys.p256dh, body.keys.auth):
            raise DomainError('PUSH_SUBSCRIPTION_CONFLICT', 'Обновите подписку в браузере', 409)
        row.user_id = user.id
        row.version += 1
    if row:
        row.p256dh, row.auth, row.vapid_key = body.keys.p256dh, body.keys.auth, public_key
    else:
        row = PushSubscription(user_id=user.id, endpoint=body.endpoint, p256dh=body.keys.p256dh,
                               auth=body.keys.auth, vapid_key=public_key)
        db.add(row)
    device_id = request.cookies.get(DEVICE_COOKIE)
    if device_id != row.id:
        remove_device(db, device_id, user.id)
    db.flush()
    response.set_cookie(DEVICE_COOKIE, row.id, httponly=True, secure=settings.environment == 'production',
                        samesite='strict', max_age=365 * 24 * 3600, path='/')
    return status_of(public_key, row)


@router.delete('/subscription', status_code=204)
def delete_subscription(request: Request, response: Response, user: Actor, db: DB) -> Response:
    remove_device(db, request.cookies.get(DEVICE_COOKIE), user.id)
    response.delete_cookie(DEVICE_COOKIE, path='/')
    response.status_code = 204
    return response
