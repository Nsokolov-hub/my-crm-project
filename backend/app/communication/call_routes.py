"""Authenticated direct-chat call signaling. Audio itself travels through WebRTC."""

import base64
import hmac
import re
from datetime import datetime, timedelta
from typing import Annotated, Literal, cast

from fastapi import APIRouter, Header, Query
from pydantic import UUID4, BaseModel, Field, StringConstraints, model_validator
from sqlalchemy import delete, or_, select
from sqlalchemy.orm import Session

from app.communication.access import check_chat
from app.communication.models import ChatCall, ChatCallSignal, ChatMember
from app.core.config import settings
from app.core.db import DB, as_utc, utcnow
from app.core.errors import DomainError
from app.core.events import publish
from app.core.models import User
from app.core.schemas import Input
from app.core.security import Actor, can, require_permission
from app.core.service import advisory

router = APIRouter(tags=['Внутренние звонки'])

RING_TTL = timedelta(seconds=45)
LEG_TTL = timedelta(seconds=40)
HEARTBEAT_INTERVAL = timedelta(seconds=5)
CALL_TTL = timedelta(hours=2)
FINISHED_TTL = timedelta(minutes=3)
MAX_SIGNALS = 256
LIVE = ('ringing', 'accepted')
TURN_URL = re.compile(r'turns?:(?:[A-Za-z0-9.-]+|\[[0-9a-fA-F:]+\])(?::([0-9]{1,5}))?(?:\?transport=(?:udp|tcp))?')

CallStatus = Literal['ringing', 'accepted', 'ended', 'declined', 'cancelled', 'missed', 'failed']
EndReason = Literal['declined', 'cancelled', 'ended', 'failed']
SignalKind = Literal['offer', 'answer', 'ice']


class CallDevice(Input):
    device_id: UUID4


class CallEnd(CallDevice):
    reason: EndReason


class Description(Input):
    type: Literal['offer', 'answer']
    # SDP lines are CRLF-terminated; stripping the last delimiter breaks Chromium negotiation.
    sdp: Annotated[str, StringConstraints(strip_whitespace=False, min_length=1, max_length=16_384)]

    @model_validator(mode='after')
    def audio_only(self):
        lines = self.sdp.splitlines()
        media = [line for line in lines if line.startswith('m=')]
        if (not self.sdp.isascii() or any(ord(char) < 32 and char not in '\r\n' for char in self.sdp)
                or not lines or lines[0] != 'v=0' or len(media) != 1
                or not media[0].startswith('m=audio ')):
            raise ValueError('Разрешено описание одной аудиодорожки')
        return self


class Candidate(Input):
    candidate: str = Field(max_length=2048, pattern=r'^(?:candidate:[ -~]+)?$')
    sdpMid: str | None = Field(default=None, max_length=32, pattern=r'^[A-Za-z0-9_.-]+$')
    sdpMLineIndex: Literal[0] | None = None
    usernameFragment: str | None = Field(default=None, max_length=256, pattern=r'^[A-Za-z0-9+/]+$')


class CallSignal(CallDevice):
    kind: SignalKind
    data: Description | Candidate
    key: UUID4

    @model_validator(mode='after')
    def matches_kind(self):
        if isinstance(self.data, Description) and self.kind == self.data.type:
            return self
        if isinstance(self.data, Candidate) and self.kind == 'ice':
            return self
        raise ValueError('Тип сигнала не соответствует его содержимому')


class CallView(BaseModel):
    id: str
    chat_id: str
    caller_id: str
    callee_id: str
    peer_name: str
    status: CallStatus
    can_control: bool


class IceServer(BaseModel):
    urls: list[str]
    username: str
    credential: str


class SignalView(BaseModel):
    seq: int
    kind: SignalKind
    data: Description | Candidate


class CallActive(BaseModel):
    enabled: bool
    call: CallView | None
    ice_servers: list[IceServer]


class CallDetail(BaseModel):
    call: CallView
    signals: list[SignalView]
    ice_servers: list[IceServer]


class SignalAck(BaseModel):
    seq: int


def turn_urls() -> list[str]:
    urls = [item.strip() for item in settings.crm_turn_urls.split(',') if item.strip()]
    if len(settings.crm_turn_secret) < 32 or not 1 <= len(urls) <= 5:
        return []
    for url in urls:
        match = TURN_URL.fullmatch(url)
        if not match or (match[1] and not 1 <= int(match[1]) <= 65535):
            return []
    return urls


def ice_servers(urls: list[str], row: ChatCall, actor: User, device: str) -> list[IceServer]:
    if not urls or row.status != 'accepted' or not controls(row, actor, device):
        return []
    expires = int((as_utc(row.expires_at) + timedelta(minutes=5)).timestamp())
    username = f'{expires}:{actor.id}'
    password = hmac.digest(settings.crm_turn_secret.encode(), username.encode(), 'sha1')
    return [IceServer(urls=urls, username=username, credential=base64.b64encode(password).decode('ascii'))]


def require_turn() -> None:
    if not turn_urls():
        raise DomainError('CALLS_UNAVAILABLE', 'Внутренние звонки временно недоступны', 503)


def no_call() -> DomainError:
    return DomainError('NOT_FOUND', 'Вызов не найден или недоступен', 404)


def controls(row: ChatCall, actor: User, device: str) -> bool:
    if row.status not in LIVE:
        return False
    if row.caller_id == actor.id:
        return row.caller_device_id == device
    return (row.status == 'ringing' and row.callee_device_id is None) or row.callee_device_id == device


def peer_id(row: ChatCall, actor: User) -> str:
    return row.callee_id if row.caller_id == actor.id else row.caller_id


def view(row: ChatCall, actor: User, peer: User, device: str) -> CallView:
    return CallView(
        id=row.id, chat_id=row.chat_id, caller_id=row.caller_id, callee_id=row.callee_id,
        peer_name=peer.name, status=cast(CallStatus, row.status), can_control=controls(row, actor, device),
    )


def chat_members(db: Session, actor: User, chat_id: str) -> set[str]:
    chat, _ = check_chat(db, actor, chat_id)
    if chat.kind != 'direct':
        raise DomainError('CALL_DIRECT_ONLY', 'Аудиозвонки доступны в личном чате', 422)
    members = set(db.scalars(select(ChatMember.user_id).where(
        ChatMember.chat_id == chat_id, ChatMember.active.is_(True),
    )))
    if len(members) != 2:
        raise DomainError('CALL_DIRECT_ONLY', 'Для звонка нужны два участника личного чата', 422)
    return members


def checked_peer(db: Session, actor: User, row: ChatCall) -> User:
    if chat_members(db, actor, row.chat_id) != {row.caller_id, row.callee_id}:
        raise no_call()
    peer = db.get(User, peer_id(row, actor))
    if peer is None:
        raise no_call()
    if (not peer.active or not can(db, peer, 'chats.use')) and row.status in LIVE:
        finish(db, row, utcnow(), 'failed')
    return peer


def find_call(db: Session, actor: User, call_id: str) -> tuple[ChatCall, User]:
    row = db.scalar(select(ChatCall).where(
        ChatCall.id == call_id, or_(ChatCall.caller_id == actor.id, ChatCall.callee_id == actor.id),
    ).with_for_update())
    if row is None:
        raise no_call()
    return row, checked_peer(db, actor, row)


def announce(db: Session, row: ChatCall) -> None:
    publish(db, 'call', (row.caller_id, row.callee_id), call=row.id)


def finish(db: Session, row: ChatCall, now: datetime, status: CallStatus) -> None:
    row.status = status
    row.finished_at = now
    db.execute(delete(ChatCallSignal).where(ChatCallSignal.call_id == row.id))
    announce(db, row)


def expire(db: Session, row: ChatCall, now: datetime) -> None:
    if row.status == 'ringing' and as_utc(row.expires_at) <= now:
        finish(db, row, now, 'missed')
    elif row.status == 'accepted' and (
        as_utc(row.expires_at) <= now or as_utc(row.caller_seen_at) <= now - LEG_TTL
        or row.callee_seen_at is None or as_utc(row.callee_seen_at) <= now - LEG_TTL
    ):
        finish(db, row, now, 'ended')


def heartbeat(row: ChatCall, actor: User, now: datetime) -> None:
    if row.caller_id == actor.id:
        if as_utc(row.caller_seen_at) <= now - HEARTBEAT_INTERVAL:
            row.caller_seen_at = now
    elif row.callee_seen_at is None or as_utc(row.callee_seen_at) <= now - HEARTBEAT_INTERVAL:
        row.callee_seen_at = now


def active_rows(db: Session, users: set[str]) -> list[ChatCall]:
    return list(db.scalars(select(ChatCall).where(
        ChatCall.status.in_(LIVE), or_(ChatCall.caller_id.in_(users), ChatCall.callee_id.in_(users)),
    ).order_by(ChatCall.id).with_for_update()))


def require_control(row: ChatCall, actor: User, device: str) -> None:
    if not controls(row, actor, device):
        raise DomainError('CALL_OTHER_WINDOW', 'Вызов открыт в другом окне или на другом устройстве', 409)


@router.get('/chat-calls/active')
def active_call(actor: Actor, db: DB, device_id: UUID4) -> CallActive:
    require_permission(db, actor, 'chats.use')
    urls = turn_urls()
    if urls:
        device = str(device_id)
        now = utcnow()
        for row in active_rows(db, {actor.id}):
            expire(db, row, now)
            peer = checked_peer(db, actor, row)
            if row.status in LIVE:
                return CallActive(enabled=True, call=view(row, actor, peer, device),
                                  ice_servers=ice_servers(urls, row, actor, device))
    return CallActive(enabled=bool(urls), call=None, ice_servers=[])


@router.post('/chats/{chat_id}/calls', status_code=201)
def start_call(chat_id: str, body: CallDevice, actor: Actor, db: DB,
               idempotency_key: Annotated[UUID4 | None, Header()] = None) -> CallView:
    require_turn()
    users = chat_members(db, actor, chat_id)
    callee_id = next(iter(users - {actor.id}))
    # Lock participants in the same order across every pending call. A participant can
    # occupy one slot even when two different callers ring at exactly the same time.
    for user_id in sorted(users):
        advisory(db, f'chat-call:user:{user_id}')
    peer = db.get(User, callee_id)
    if peer is None or not peer.active or not can(db, peer, 'chats.use'):
        raise DomainError('CALL_PEER_UNAVAILABLE', 'Сотрудник сейчас недоступен для звонка', 409)

    now = utcnow()
    device = str(body.device_id)
    key = str(idempotency_key) if idempotency_key else None
    if key:
        replay = db.scalar(select(ChatCall).where(
            ChatCall.caller_id == actor.id, ChatCall.start_key == key,
        ).with_for_update())
        if replay:
            if replay.chat_id != chat_id or replay.caller_device_id != device:
                raise DomainError('IDEMPOTENCY_CONFLICT', 'Ключ использован для другого вызова', 409)
            expire(db, replay, now)
            return view(replay, actor, peer, device)
    for row in active_rows(db, users):
        expire(db, row, now)
        if row.status in LIVE:
            if not key and row.chat_id == chat_id and row.caller_id == actor.id and row.caller_device_id == device:
                return view(row, actor, peer, device)
            raise DomainError('CALL_BUSY', 'У одного из участников уже есть активный вызов', 409)

    row = ChatCall(chat_id=chat_id, caller_id=actor.id, callee_id=peer.id, caller_device_id=device,
                   start_key=key, status='ringing', expires_at=now + RING_TTL, caller_seen_at=now)
    db.add(row)
    db.flush()
    announce(db, row)
    return view(row, actor, peer, device)


@router.post('/chat-calls/{call_id}/accept')
def accept_call(call_id: str, body: CallDevice, actor: Actor, db: DB) -> CallView:
    require_turn()
    row, peer = find_call(db, actor, call_id)
    if actor.id != row.callee_id:
        raise DomainError('CALL_ACCEPT_FORBIDDEN', 'Принять вызов может только получатель', 403)
    now = utcnow()
    device = str(body.device_id)
    expire(db, row, now)
    if row.status in LIVE:
        require_control(row, actor, device)
    if row.status == 'ringing':
        row.status = 'accepted'
        row.callee_device_id = device
        row.callee_seen_at = row.caller_seen_at = now
        row.expires_at = now + CALL_TTL
        announce(db, row)
    return view(row, actor, peer, device)


@router.post('/chat-calls/{call_id}/end')
def end_call(call_id: str, body: CallEnd, actor: Actor, db: DB) -> CallView:
    row, peer = find_call(db, actor, call_id)
    device = str(body.device_id)
    now = utcnow()
    expire(db, row, now)
    if row.status in LIVE:
        require_control(row, actor, device)
        before_answer: EndReason = 'cancelled' if row.caller_id == actor.id else 'declined'
        if body.reason not in (before_answer, 'ended', 'failed'):
            raise DomainError('CALL_STATE_CONFLICT', 'Состояние вызова изменилось', 409)
        # The peer may accept between clicking Cancel and getting this request.
        status = before_answer if row.status == 'ringing' else 'ended'
        finish(db, row, now, 'failed' if body.reason == 'failed' else status)
    return view(row, actor, peer, device)


@router.get('/chat-calls/{call_id}')
def read_call(call_id: str, actor: Actor, db: DB, device_id: UUID4,
              after: Annotated[int, Query(ge=0, le=MAX_SIGNALS)] = 0) -> CallDetail:
    row, peer = find_call(db, actor, call_id)
    device = str(device_id)
    now = utcnow()
    expire(db, row, now)
    urls = turn_urls()
    if not urls and row.status in LIVE:
        finish(db, row, now, 'failed')
    records: list[SignalView] = []
    if row.status == 'accepted' and controls(row, actor, device):
        heartbeat(row, actor, now)
        records = [
            SignalView.model_validate({'seq': signal.sequence, 'kind': signal.kind, 'data': signal.data})
            for signal in db.scalars(select(ChatCallSignal).where(
                ChatCallSignal.call_id == row.id, ChatCallSignal.author_id == peer.id,
                ChatCallSignal.sequence > after,
            ).order_by(ChatCallSignal.sequence))
        ]
    return CallDetail(call=view(row, actor, peer, device), signals=records,
                      ice_servers=ice_servers(urls, row, actor, device))


@router.post('/chat-calls/{call_id}/signals', status_code=201)
def send_signal(call_id: str, body: CallSignal, actor: Actor, db: DB) -> SignalAck:
    require_turn()
    row, _ = find_call(db, actor, call_id)
    now = utcnow()
    expire(db, row, now)
    if row.status != 'accepted':
        raise DomainError('CALL_STATE_CONFLICT', 'Вызов уже завершён или ещё не принят', 409)
    require_control(row, actor, str(body.device_id))
    data = body.data.model_dump()
    key = str(body.key)
    prior = db.scalar(select(ChatCallSignal).where(
        ChatCallSignal.call_id == row.id, ChatCallSignal.author_id == actor.id, ChatCallSignal.signal_key == key,
    ))
    if prior:
        if prior.kind != body.kind or prior.data != data:
            raise DomainError('IDEMPOTENCY_CONFLICT', 'Ключ использован для другого сигнала', 409)
        return SignalAck(seq=prior.sequence)

    kinds = set(db.scalars(select(ChatCallSignal.kind).where(
        ChatCallSignal.call_id == row.id, ChatCallSignal.kind != 'ice',
    )).all())
    local_description = 'offer' if actor.id == row.caller_id else 'answer'
    if (body.kind == 'ice' and local_description not in kinds
            or body.kind != 'ice' and (body.kind != local_description or body.kind in kinds)
            or body.kind == 'answer' and 'offer' not in kinds):
        raise DomainError('CALL_SIGNAL_ORDER', 'Порядок сигналов вызова изменился', 409)
    if row.last_sequence == MAX_SIGNALS:
        raise DomainError('CALL_SIGNAL_LIMIT', 'Не удалось завершить подключение', 409)

    row.last_sequence += 1
    db.add(ChatCallSignal(call_id=row.id, author_id=actor.id, signal_key=key,
                          sequence=row.last_sequence, kind=body.kind, data=data))
    heartbeat(row, actor, now)
    # Only the receiving employee needs to poll; other sessions never receive SDP or ICE in SSE.
    publish(db, 'call', (peer_id(row, actor),), call=row.id)
    return SignalAck(seq=row.last_sequence)


def maintain_chat_calls(db: Session) -> None:
    """Expire abandoned calls and remove their signaling and short-lived terminal state."""
    now = utcnow()
    for row in db.scalars(select(ChatCall).where(
        ChatCall.status.in_(LIVE),
        or_(ChatCall.expires_at <= now, (ChatCall.status == 'accepted') & or_(
            ChatCall.caller_seen_at <= now - LEG_TTL, ChatCall.callee_seen_at <= now - LEG_TTL,
        )),
    ).order_by(ChatCall.id).with_for_update(skip_locked=True)):
        expire(db, row, now)
    db.execute(delete(ChatCall).where(ChatCall.finished_at <= now - FINISHED_TTL))
