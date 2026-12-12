from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, File, Form, Header, Query, UploadFile
from fastapi.responses import Response, StreamingResponse
from pydantic import Field, model_validator
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from app.communication.access import (
    ENTITY_COLUMNS,
    FILE_PERMISSIONS,
    check_chat,
    check_chat_audit,
    check_chat_entity,
    check_entity,
    check_file,
    file_view,
    file_visibility,
    require_chat_audit,
)
from app.communication.attachments import (
    attach_file,
    file_download,
    files_archive,
    upload_maximum,
    voice_playback,
)
from app.communication.models import Chat, ChatMember, FileRecord, Message, MessageFile
from app.communication.notifications import notice_category, notification_scope, system_notice
from app.communication.voice import VOICE_MEDIA_TYPES
from app.core.db import as_utc, get_db, utcnow
from app.core.errors import DomainError
from app.core.events import publish
from app.core.models import Notification, OutboxEvent, User
from app.core.schemas import Input
from app.core.security import (
    can,
    current_user,
    request_predicate,
    require_permission,
    scope_for,
)
from app.core.service import advisory, audit, check_version, idem, replayable, serialize
from app.core.service import page as paginate

router = APIRouter(tags=['Общение и файлы'])


class ChatInput(Input):
    title: str = Field(min_length=1, max_length=250)
    description: str = Field(default='', max_length=2000)
    kind: Literal['direct', 'group', 'request', 'wave']
    member_ids: list[str] = Field(default_factory=list, max_length=100)
    entity_id: str | None = None

    @model_validator(mode='after')
    def valid_entity(self):
        if (self.kind in ('request', 'wave')) != bool(self.entity_id):
            raise ValueError('Связанный объект обязателен только для чата заявки или волны')
        if len(set(self.member_ids)) != len(self.member_ids):
            raise ValueError('Участники не должны повторяться')
        return self


class MemberInput(Input):
    user_id: str
    version: int = Field(ge=1)
    history_acknowledged: bool = False


class ChatPatch(Input):
    title: str = Field(min_length=1, max_length=250)
    version: int = Field(ge=1)


class DocumentRef(Input):
    kind: Literal['document', 'quote', 'calculation']
    id: str


class MessageInput(Input):
    content: str = Field(default='', max_length=20000)
    file_ids: list[str] = Field(default_factory=list, max_length=20)
    mention_ids: list[str] = Field(default_factory=list, max_length=100)
    document_refs: list[DocumentRef] = Field(default_factory=list, max_length=20)

    @model_validator(mode='after')
    def not_empty(self):
        if not self.content and not self.file_ids and not self.document_refs:
            raise ValueError('Введите сообщение или добавьте вложение')
        if len(self.file_ids) != len(set(self.file_ids)) or len(self.mention_ids) != len(set(self.mention_ids)):
            raise ValueError('Вложения и упоминания не должны повторяться')
        return self


class ReadInput(Input):
    through: int | None = Field(default=None, ge=0)


def chat_unread(db: Session, member: ChatMember) -> int:
    return db.scalar(select(func.count()).select_from(Message).where(
        Message.chat_id == member.chat_id, Message.sequence > member.read_sequence,
        Message.author_id != member.user_id, Message.deleted_at.is_(None))) or 0


def chat_view(db: Session, chat: Chat, member: ChatMember | None = None) -> dict[str, Any]:
    data = serialize(chat)
    data.pop('direct_key', None)
    data['entity_id'] = chat.request_id or chat.wave_id
    rows = db.execute(select(ChatMember, User.name).join(User, User.id == ChatMember.user_id)
                      .where(ChatMember.chat_id == chat.id, ChatMember.active.is_(True)).order_by(User.name)).all()
    data['members'] = [{'id': row.user_id, 'name': name} for row, name in rows]
    data['member_ids'] = [row.user_id for row, _ in rows]
    data['read_sequence'] = member.read_sequence if member else 0
    data['unread'] = chat_unread(db, member) if member else 0
    return data


def validate_member(db: Session, user_id: str, chat: Chat) -> User:
    target = db.get(User, user_id)
    if target is None or not target.active or not can(db, target, 'chats.use'):
        raise DomainError('MEMBER_UNAVAILABLE', 'Сотрудник не найден или у него нет доступа к общению', 422, 'member_ids')
    try:
        check_chat_entity(db, target, chat)
    except DomainError:
        raise DomainError('MEMBER_NO_ACCESS', 'У сотрудника нет доступа к связанному объекту', 422, 'member_ids') from None
    return target


@router.post('/chats', status_code=201)
def create_chat(body: ChatInput, user: User = Depends(current_user), db: Session = Depends(get_db, scope="function"),
                idempotency_key: Annotated[str | None, Header()] = None) -> dict:
    require_permission(db, user, 'chats.use')
    if body.entity_id:
        check_entity(db, user, body.kind, body.entity_id)

    def operation():
        member_ids = sorted(set(body.member_ids + [user.id]))
        if body.kind == 'direct' and len(member_ids) != 2:
            raise DomainError('DIRECT_MEMBERS_INVALID', 'Личный чат должен содержать двух сотрудников', 422, 'member_ids')
        direct_key = ':'.join(member_ids) if body.kind == 'direct' else None
        if direct_key:
            advisory(db, f'direct-chat:{direct_key}')
            previous = db.scalar(select(Chat).where(Chat.direct_key == direct_key))
            if previous:
                existing, member = check_chat(db, user, previous.id)
                return chat_view(db, existing, member)
        row = Chat(title=body.title, description=body.description, kind=body.kind,
                   owner_id=user.id, direct_key=direct_key,
                   request_id=body.entity_id if body.kind == 'request' else None,
                   wave_id=body.entity_id if body.kind == 'wave' else None)
        for member_id in member_ids:
            validate_member(db, member_id, row)
        db.add(row)
        db.flush()
        for member_id in member_ids:
            db.add(ChatMember(chat_id=row.id, user_id=member_id))
        db.flush()
        audit(db, user, 'chat', row.id, 'created', after={'kind': row.kind, 'member_ids': member_ids})
        return chat_view(db, row, db.scalar(select(ChatMember).where(ChatMember.chat_id == row.id,
                                                                   ChatMember.user_id == user.id)))
    return idem(db, user, idempotency_key, 'chat:create', body.model_dump(), operation)


@router.get('/chats')
def chats(page: int = 1, page_size: int = 25, q: str = '', entity_id: str | None = None,
          scope: Literal['mine', 'other'] = 'mine',
          user: User = Depends(current_user), db: Session = Depends(get_db, scope="function")) -> dict:
    from app.commerce.models import Wave
    from app.crm.models import Request as CRMRequest
    if scope == 'other':
        require_chat_audit(user)
    else:
        require_permission(db, user, 'chats.use')
    mine = select(Chat.id).where(Chat.id.in_(select(ChatMember.chat_id).where(
        ChatMember.user_id == user.id, ChatMember.active.is_(True))))
    mine = mine.where(or_(Chat.request_id.is_(None), Chat.request_id.in_(
        select(CRMRequest.id).where(request_predicate(db, user)))))
    if scope_for(db, user, 'waves.write') != 'all' and scope_for(db, user, 'requests.read') != 'all':
        mine = mine.where(or_(Chat.wave_id.is_(None), Chat.wave_id.in_(select(Wave.id).where(Wave.owner_id == user.id))))
    statement = select(Chat).where(Chat.id.not_in(mine) if scope == 'other' else Chat.id.in_(mine))
    if entity_id:
        statement = statement.where(or_(Chat.request_id == entity_id, Chat.wave_id == entity_id))
    if q:
        statement = statement.where(Chat.title.ilike(f'%{q[:200]}%'))
    last_message_at = (
        select(Message.created_at)
        .where(Message.chat_id == Chat.id, Message.deleted_at.is_(None))
        .order_by(Message.sequence.desc())
        .limit(1)
        .scalar_subquery()
    )
    activity_at = func.coalesce(last_message_at, Chat.created_at)
    result = paginate(db, statement.order_by(activity_at.desc(), Chat.created_at.desc(), Chat.id), page, page_size)
    result['items'] = [
        chat_view(db, db.get(Chat, item['id'])) if scope == 'other' else chat_view(db, *check_chat(db, user, item['id']))
        for item in result['items']
    ]
    return result


@router.get('/chats/unread-count')
def unread_chat_count(user: User = Depends(current_user), db: Session = Depends(get_db, scope="function")) -> dict[str, int]:
    from app.commerce.models import Wave
    from app.crm.models import Request as CRMRequest

    require_permission(db, user, 'chats.use')
    statement = (
        select(func.count(Message.id))
        .select_from(Message)
        .join(ChatMember, ChatMember.chat_id == Message.chat_id)
        .join(Chat, Chat.id == Message.chat_id)
        .where(
            ChatMember.user_id == user.id,
            ChatMember.active.is_(True),
            Message.sequence > ChatMember.read_sequence,
            Message.author_id != user.id,
            Message.deleted_at.is_(None),
            or_(Chat.request_id.is_(None), Chat.request_id.in_(
                select(CRMRequest.id).where(request_predicate(db, user))
            )),
        )
    )
    if scope_for(db, user, 'waves.write') != 'all' and scope_for(db, user, 'requests.read') != 'all':
        statement = statement.where(or_(
            Chat.wave_id.is_(None),
            Chat.wave_id.in_(select(Wave.id).where(Wave.owner_id == user.id)),
        ))
    return {'unread': db.scalar(statement) or 0}


@router.get('/chats/{entity_id}')
def get_chat(entity_id: str, scope: Literal['mine', 'other'] = 'mine',
             user: User = Depends(current_user), db: Session = Depends(get_db, scope="function")) -> dict:
    if scope == 'other':
        return chat_view(db, check_chat_audit(db, user, entity_id))
    return chat_view(db, *check_chat(db, user, entity_id))


@router.patch('/chats/{entity_id}')
def edit_chat(entity_id: str, body: ChatPatch, user: User = Depends(current_user), db: Session = Depends(get_db, scope="function")) -> dict:
    row, member = check_chat(db, user, entity_id, for_update=True)
    if row.owner_id != user.id:
        raise DomainError('CHAT_OWNER_REQUIRED', 'Изменить чат может его создатель', 403)
    check_version(row, body.version)
    old_title = row.title
    row.title = body.title
    row.version += 1
    audit(db, user, 'chat', row.id, 'renamed', before={'title': old_title}, after={'title': row.title})
    return chat_view(db, row, member)


@router.post('/chats/{entity_id}/members')
def add_member(entity_id: str, body: MemberInput, user: User = Depends(current_user), db: Session = Depends(get_db, scope="function")) -> dict:
    row, member = check_chat(db, user, entity_id, for_update=True)
    if row.owner_id != user.id or row.kind == 'direct':
        raise DomainError('CHAT_MEMBERS_FORBIDDEN', 'Состав группы изменяет её создатель; состав личного чата неизменяем', 403)
    check_version(row, body.version)
    if not body.history_acknowledged:
        raise DomainError('HISTORY_ACK_REQUIRED', 'Новый участник увидит всю историю группы. Подтвердите добавление.', 422, 'history_acknowledged')
    validate_member(db, body.user_id, row)
    target = db.scalar(select(ChatMember).where(ChatMember.chat_id == row.id, ChatMember.user_id == body.user_id))
    if target and target.active:
        raise DomainError('MEMBER_ALREADY_EXISTS', 'Сотрудник уже участвует в группе', 409)
    if target:
        target.active = True
        target.removed_at = None
        target.version += 1
    else:
        db.add(ChatMember(chat_id=row.id, user_id=body.user_id))
    row.version += 1
    db.flush()
    audit(db, user, 'chat', row.id, 'member_added', after={'user_id': body.user_id, 'history_acknowledged': True})
    return chat_view(db, row, member)


@router.delete('/chats/{entity_id}/members/{member_id}')
def remove_member(entity_id: str, member_id: str, version: int = Query(ge=1),
                  user: User = Depends(current_user), db: Session = Depends(get_db, scope="function")) -> dict:
    row, member = check_chat(db, user, entity_id, for_update=True)
    if row.kind == 'direct' or row.owner_id != user.id:
        raise DomainError('CHAT_MEMBERS_FORBIDDEN', 'Состав группы изменяет её создатель', 403)
    check_version(row, version)
    if member_id == row.owner_id:
        raise DomainError('CHAT_OWNER_REQUIRED', 'Создатель должен оставаться в группе', 422)
    target = db.scalar(select(ChatMember).where(ChatMember.chat_id == row.id, ChatMember.user_id == member_id,
                                               ChatMember.active.is_(True)))
    if target is None:
        raise DomainError('NOT_FOUND', 'Участник не найден', 404)
    target.active = False
    target.removed_at = utcnow()
    target.version += 1
    row.version += 1
    audit(db, user, 'chat', row.id, 'member_removed', before={'user_id': member_id})
    return chat_view(db, row, member)


def message_view(db: Session, user: User, row: Message, *, audit_chat_id: str | None = None) -> dict:
    result = serialize(row)
    if row.deleted_at:
        result['deleted_at'] = as_utc(row.deleted_at).isoformat()
    result['author_name'] = db.get(User, row.author_id).name
    result['files'] = []
    for file_id in db.scalars(select(MessageFile.file_id).where(MessageFile.message_id == row.id)):
        try:
            result['files'].append(file_view(check_file(db, user, file_id, audit_chat_id=audit_chat_id)))
        except DomainError as exc:
            if exc.status not in (403, 404):
                raise
    result['document_refs'] = []
    for reference in row.document_refs:
        try:
            check_entity(db, user, reference['kind'], reference['id'])
            result['document_refs'].append(reference)
        except DomainError as exc:
            if exc.status not in (403, 404):
                raise
    return result


@router.post('/chats/{entity_id}/messages', status_code=201)
def send_message(entity_id: str, body: MessageInput, user: User = Depends(current_user), db: Session = Depends(get_db, scope="function"),
                 idempotency_key: Annotated[str | None, Header()] = None) -> dict:
    check_chat(db, user, entity_id)

    def operation():
        chat, member = check_chat(db, user, entity_id, for_update=True)
        members = db.scalars(select(ChatMember).where(ChatMember.chat_id == chat.id, ChatMember.active.is_(True))).all()
        if not set(body.mention_ids).issubset({m.user_id for m in members}):
            raise DomainError('MENTION_INVALID', 'Упоминать можно только действующих участников чата', 422, 'mention_ids')
        for file_id in body.file_ids:
            attachment = check_file(db, user, file_id)
            if attachment.status != 'clean':
                raise DomainError('FILE_NOT_READY', 'Вложение ещё не прошло проверку или заблокировано', 409, 'file_ids')
            # Standalone chat uploads cannot be forwarded across groups and silently broaden access.
            if attachment.chat_id and attachment.chat_id != chat.id:
                raise DomainError('FILE_CHAT_MISMATCH', 'Вложение другого чата нельзя перенести; используйте исходную ссылку', 422, 'file_ids')
        for reference in body.document_refs:
            check_entity(db, user, reference.kind, reference.id)
        chat.last_sequence += 1
        row = Message(chat_id=chat.id, author_id=user.id, sequence=chat.last_sequence,
                      content=body.content, mention_ids=body.mention_ids,
                      document_refs=[r.model_dump() for r in body.document_refs])
        db.add(row)
        db.flush()
        for file_id in body.file_ids:
            db.add(MessageFile(message_id=row.id, file_id=file_id))
        for target in members:
            if target.user_id != user.id:
                db.add(OutboxEvent(event_key=f"{'mention' if target.user_id in body.mention_ids else 'message'}:{row.id}:{target.user_id}", kind='notification',
                                   payload={'user_id': target.user_id,
                                            'title': 'Вас упомянули в обсуждении' if target.user_id in body.mention_ids else 'Новое сообщение в чате',
                                            'entity_type': 'chat', 'entity_id': chat.id}))
        # Sending does not implicitly mark older messages as read.
        db.flush()
        publish(db, 'chat', [target.user_id for target in members], chat=chat.id)
        audit(db, user, 'chat', chat.id, 'message_sent', after={'message_id': row.id, 'sequence': row.sequence})
        return message_view(db, user, row)

    saved = idem(db, user, idempotency_key, f'chat:{entity_id}:send', body.model_dump(), operation)
    # Re-evaluate permissions and deletion state even for an idempotent replay.
    sent = db.get(Message, saved['id'])
    if sent.deleted_at and not can(db, user, 'admin.users'):
        raise DomainError('NOT_FOUND', 'Сообщение удалено', 404)
    return message_view(db, user, sent, audit_chat_id=sent.chat_id if sent.deleted_at else None)


@router.get('/chats/{entity_id}/messages')
def messages(entity_id: str, after: str | None = None, limit: int = Query(default=50, ge=1, le=100),
             scope: Literal['mine', 'other'] = 'mine', deleted_after: int | None = Query(default=None, ge=0),
             user: User = Depends(current_user), db: Session = Depends(get_db, scope="function")) -> dict:
    if scope == 'other':
        chat = check_chat_audit(db, user, entity_id)
        member = None
        if deleted_after is None and (not after or after == '0'):
            audit(db, user, 'chat', chat.id, 'history_viewed')
    else:
        chat, member = check_chat(db, user, entity_id)
    can_view_deleted = scope == 'other' or can(db, user, 'admin.users')
    cursor = 0
    if after:
        if after.isascii() and after.isdigit():
            cursor = int(after)
        else:
            previous = db.scalar(select(Message).where(Message.id == after, Message.chat_id == chat.id))
            if previous is None:
                raise DomainError('CURSOR_INVALID', 'Курсор не относится к этому чату', 422, 'after')
            cursor = previous.sequence
        if cursor > chat.last_sequence:
            raise DomainError('CURSOR_INVALID', 'Курсор превышает последнее сообщение', 422, 'after')
    rows = db.scalars(select(Message).where(Message.chat_id == chat.id, Message.sequence > cursor)
                      .order_by(Message.sequence).limit(limit + 1)).all()
    selected = rows[:limit]
    deleted = []
    if deleted_after is not None and deleted_after < chat.last_deletion:
        deleted = [dict(id=id_, deleted_at=as_utc(when).isoformat() if can_view_deleted else None)
                   for id_, when in db.execute(select(Message.id, Message.deleted_at).where(
                       Message.chat_id == chat.id, Message.deletion_sequence > deleted_after,
                       Message.deletion_sequence <= chat.last_deletion))]
    read_receipts = dict(db.execute(select(ChatMember.user_id, ChatMember.read_sequence).where(
        ChatMember.chat_id == chat.id, ChatMember.active.is_(True))).all())
    return {
        'items': [message_view(db, user, row, audit_chat_id=chat.id if scope == 'other' or row.deleted_at else None)
                  for row in selected if can_view_deleted or not row.deleted_at],
        'has_more': len(rows) > limit,
        'next_cursor': selected[-1].sequence if selected else cursor,
        'last_sequence': chat.last_sequence,
        'last_deletion': chat.last_deletion,
        'deleted_messages': deleted,
        'read_receipts': read_receipts,
        'read_sequence': member.read_sequence if member else 0,
        'unread': chat_unread(db, member) if member else 0,
    }


@router.delete('/chats/{entity_id}/messages/{message_id}')
def delete_message(entity_id: str, message_id: str, user: User = Depends(current_user),
                   db: Session = Depends(get_db, scope="function")) -> dict:
    chat, _ = check_chat(db, user, entity_id, for_update=True)
    row = db.scalar(select(Message).where(Message.id == message_id, Message.chat_id == chat.id))
    if row is None:
        raise DomainError('NOT_FOUND', 'Сообщение не найдено', 404)
    if row.author_id != user.id:
        raise DomainError('MESSAGE_AUTHOR_REQUIRED', 'Удалить сообщение может только его автор', 403)
    if row.deleted_at is None:
        chat.last_deletion += 1
        row.deleted_at = utcnow()
        row.deletion_sequence = chat.last_deletion
        row.version += 1
        audience = db.scalars(select(ChatMember.user_id).where(ChatMember.chat_id == chat.id,
                                                              ChatMember.active.is_(True)))
        publish(db, 'chat', audience, chat=chat.id)
        audit(db, user, 'chat', chat.id, 'message_deleted', after={'message_id': row.id, 'sequence': row.sequence})
    return {'id': row.id, 'deleted_at': as_utc(row.deleted_at).isoformat()}


@router.post('/chats/{entity_id}/read')
def read_chat(entity_id: str, body: ReadInput, user: User = Depends(current_user), db: Session = Depends(get_db, scope="function")) -> dict:
    chat, member = check_chat(db, user, entity_id, for_update=True)
    through = chat.last_sequence if body.through is None else body.through
    if through > chat.last_sequence:
        raise DomainError('READ_CURSOR_INVALID', 'Нельзя прочитать ещё не существующие сообщения', 422, 'through')
    if through > member.read_sequence:
        member.read_sequence = through
        member.version += 1
        audience = db.scalars(select(ChatMember.user_id).where(ChatMember.chat_id == chat.id,
                                                              ChatMember.active.is_(True)))
        publish(db, 'chat', audience, chat=chat.id)
    return chat_view(db, chat, member)


@router.get('/notifications')
def notifications(read: bool | None = None, page: int = 1, page_size: int = 25,
                  category: Literal['work', 'system'] | None = None,
                  user: User = Depends(current_user), db: Session = Depends(get_db, scope="function")) -> dict:
    """Notices of the user. `unread` counts only «Рабочие»: system notices do not ring the bell."""
    guards = notification_scope(db, user)
    statement = select(Notification).where(Notification.user_id == user.id, *guards)
    if read is not None:
        statement = statement.where(Notification.read.is_(read))
    if category:
        statement = statement.where(system_notice() if category == 'system' else ~system_notice())
    result = paginate(db, statement.order_by(Notification.created_at.desc(), Notification.id), page, page_size)
    for item in result['items']:
        item['category'] = notice_category(item['event_key'])
    unread = select(func.count()).select_from(Notification).where(
        Notification.user_id == user.id, Notification.read.is_(False), *guards)
    result['unread_system'] = db.scalar(unread.where(system_notice())) or 0
    result['unread'] = result['unread_work'] = db.scalar(unread.where(~system_notice())) or 0
    return result


class ReadAllIn(Input):
    category: Literal['work', 'system'] | None = None


@router.post('/notifications/read-all')
def read_all_notifications(body: ReadAllIn, user: User = Depends(current_user),
                           db: Session = Depends(get_db, scope="function"),
                           idempotency_key: Annotated[str | None, Header()] = None) -> dict:
    """Marks every visible unread notice of the user (of one category, if given) as read."""
    def operation() -> dict:
        statement = select(Notification).where(
            Notification.user_id == user.id, Notification.read.is_(False), *notification_scope(db, user)
        )
        if body.category:
            statement = statement.where(system_notice() if body.category == 'system' else ~system_notice())
        rows = list(db.scalars(statement.order_by(Notification.id).with_for_update()))
        for row in rows:
            row.read = True
        if rows:
            publish(db, 'notification', [user.id])
        return {'count': len(rows)}

    return replayable(db, user, idempotency_key, 'notifications.read-all', body.model_dump(), operation)


@router.post('/notifications/{entity_id}/read')
def read_notification(entity_id: str, user: User = Depends(current_user),
                      db: Session = Depends(get_db, scope="function"),
                      idempotency_key: Annotated[str | None, Header()] = None) -> dict:
    statement = select(Notification).where(
        Notification.id == entity_id, Notification.user_id == user.id, *notification_scope(db, user)
    )
    if db.scalar(statement) is None:
        raise DomainError('NOT_FOUND', 'Уведомление не найдено', 404)

    def operation() -> dict:
        row = db.scalar(statement.with_for_update().execution_options(populate_existing=True))
        if row is None:
            raise DomainError('NOT_FOUND', 'Уведомление не найдено', 404)
        if not row.read:
            row.read = True
            publish(db, 'notification', [user.id])
        return serialize(row)

    return replayable(db, user, idempotency_key, f'notifications.read:{entity_id}', {}, operation)


@router.post('/files', status_code=201)
def upload_file(file: Annotated[UploadFile, File()], entity_type: Annotated[str, Form()],
                entity_id: Annotated[str, Form()], classification: Annotated[str, Form()] = 'general',
                voice_duration_seconds: Annotated[int | None, Form(ge=1, le=120)] = None,
                user: User = Depends(current_user), db: Session = Depends(get_db, scope="function"),
                idempotency_key: Annotated[str | None, Header()] = None) -> dict:
    return attach_file(db, user, file, entity_type, entity_id, classification, idempotency_key,
                       voice_duration_seconds=voice_duration_seconds)



@router.get('/files')
def files(entity_type: str, entity_id: str, page: int = 1, page_size: int = 25,
          user: User = Depends(current_user), db: Session = Depends(get_db, scope="function")) -> dict:
    source = check_entity(db, user, entity_type, entity_id)
    request_id = entity_id if entity_type == 'request' else getattr(source, 'request_id', None)
    allowed = ['general']
    for category, permission in FILE_PERMISSIONS.items():
        try:
            require_permission(db, user, permission, request_id)
            allowed.append(category)
        except DomainError as exc:
            if exc.status not in (403, 404):
                raise
    result = paginate(db, select(FileRecord).where(getattr(FileRecord, ENTITY_COLUMNS[entity_type]) == entity_id,
                      FileRecord.classification.in_(allowed), file_visibility(user))
                      .order_by(FileRecord.created_at.desc()), page, page_size)
    result['items'] = [file_view(check_file(db, user, row['id'])) for row in result['items']]
    result['upload'] = None
    if can(db, user, 'files.upload'):
        mandatory = {'quote': 'purchase', 'calculation': 'calculation'}.get(entity_type)
        result['upload'] = {
            'max_size': upload_maximum(db),
            'classifications': [value for value in allowed if not mandatory or value == mandatory],
        }
    return result


@router.get('/files/archive')
def download_archive(ids: str, name: str = 'Вложения', user: User = Depends(current_user),
                     db: Session = Depends(get_db, scope="function")) -> StreamingResponse:
    """Selected files as one zip archive (comma-separated ids), e.g. certificates for a client."""
    return files_archive(db, user, ids.split(','), name)


@router.get('/files/{entity_id}')
def get_file(entity_id: str, user: User = Depends(current_user), db: Session = Depends(get_db, scope="function")) -> dict:
    return file_view(check_file(db, user, entity_id))


_VOICE_CONTENT = {
    media: {'schema': {'type': 'string', 'format': 'binary'}} for media in sorted(VOICE_MEDIA_TYPES)
}


@router.get('/files/{entity_id}/audio', response_class=Response, responses={
    200: {'content': _VOICE_CONTENT},
    206: {'description': 'Часть записи', 'content': _VOICE_CONTENT},
    416: {'description': 'Некорректный диапазон'},
})
def play_voice(entity_id: str, range_header: Annotated[str | None, Header(alias='Range')] = None,
               audit_chat_id: str | None = None,
               user: User = Depends(current_user), db: Session = Depends(get_db, scope="function")) -> Response:
    return voice_playback(db, user, entity_id, range_header, audit_chat_id=audit_chat_id)


@router.get('/files/{entity_id}/download')
def download_file(entity_id: str, audit_chat_id: str | None = None,
                  user: User = Depends(current_user), db: Session = Depends(get_db, scope="function")) -> StreamingResponse:
    return file_download(db, user, entity_id, audit_chat_id=audit_chat_id)
