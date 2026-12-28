"""Per-user history. Do not reuse saved answers after changing the user's access scope."""

import json
from uuid import uuid4

from cryptography.fernet import InvalidToken
from sqlalchemy import delete, func, or_, select

from app.assistant.chat import AssistantChatInput, _quote_context
from app.assistant.models import AssistantDocument, AssistantTurn
from app.core.errors import DomainError
from app.core.models import AuditEvent
from app.core.security import (
    check_client,
    check_request,
    cipher,
    digest,
    effective_scopes,
    require_permission,
)
from app.crm.models import Nomenclature


def history_key(db, user, body):
    if body.scope in ('desk', 'general') and body.context_id != user.id:
        raise DomainError('NOT_FOUND', 'Диалог не найден', 404)
    # General chats contain no CRM projections, so they survive a change in CRM role.
    if body.scope == 'general':
        return digest(json.dumps([body.scope, user.id]))
    if body.scope == 'request':
        check_request(db, user, body.context_id)
    if body.scope == 'client':
        check_client(db, user, body.context_id)
    if body.scope == 'product':
        require_permission(db, user, 'catalog.read')
        if db.get(Nomenclature, body.context_id) is None:
            raise DomainError('NOT_FOUND', 'Товар не найден', 404)
    if body.scope == 'supplier':
        supplier = check_client(db, user, body.context_id)
        if supplier.kind not in ('supplier', 'both'):
            raise DomainError('NOT_FOUND', 'Поставщик не найден', 404)
    if body.scope == 'quote':
        _quote_context(db, user, body.request_id, body.context_id, body.file_id)
    scopes = effective_scopes(db, user.id)
    identity = [body.scope, body.context_id, body.request_id, body.file_id, user.own_requests_only, scopes]
    # A reassignment or sharing change can revoke access without changing a user's role.
    # Invalidate protected CRM history on such ACL changes, including aggregates and previous answers.
    if user.own_requests_only or any(scope != 'all' for scope in scopes.values()):
        before_owner = AuditEvent.before['owner_id'].as_string()
        after_owner = AuditEvent.after['owner_id'].as_string()
        access_changed = db.scalar(select(func.max(AuditEvent.created_at)).where(
            AuditEvent.entity_type.in_(('request', 'counterparty', 'task', 'wave')),
            or_(AuditEvent.action == 'access_changed',
                (before_owner.is_not(None) & after_owner.is_not(None) & (before_owner != after_owner)))))
        if access_changed:
            identity.append(access_changed.isoformat())
    return digest(json.dumps(identity, sort_keys=True))


def remember(db, owner, key, body: AssistantChatInput, reply):
    thread_id = body.thread_id or str(uuid4())
    data = json.dumps([{**body.messages[-1].model_dump(), 'web_search': bool(body.web_search),
                        'web_query': body.web_query},
                       {'role': 'assistant', 'content': reply.answer,
                        'sources': [s.model_dump() for s in reply.sources]}], ensure_ascii=False)
    db.add(AssistantTurn(owner_id=owner, context_key=key, thread_id=thread_id,
                         encrypted=cipher().encrypt(data.encode()).decode()))
    reply.thread_id = thread_id
    return reply


def history(db, user, body, remove=False):
    key = history_key(db, user, body)
    conditions = [AssistantTurn.owner_id == user.id, AssistantTurn.context_key == key]
    if body.thread_id:
        conditions.append(AssistantTurn.thread_id == body.thread_id)
    if remove:
        if not body.thread_id:
            raise DomainError('THREAD_ID', 'Выберите диалог')
        db.execute(delete(AssistantTurn).where(*conditions))
        for document in db.scalars(select(AssistantDocument).where(AssistantDocument.owner_id == user.id,
                AssistantDocument.context_key == key, AssistantDocument.thread_id == body.thread_id,
                AssistantDocument.published_at.is_(None))):
            document.status = 'removed'
            document.encrypted_fragments = None
            document.encrypted_search_index = None
            document.search_index_version = None
            document.version += 1
        return {'deleted': True}
    threads: dict = {}
    codec = cipher()
    rows = db.scalars(select(AssistantTurn).where(*conditions).order_by(
        AssistantTurn.created_at.desc(), AssistantTurn.id.desc()).limit(201)).all()
    for row in rows[:200]:
        try:
            pair = json.loads(codec.decrypt(row.encrypted.encode()))
        except InvalidToken:
            continue
        thread = threads.setdefault(row.thread_id, {'id': row.thread_id, 'date': row.created_at, 'messages': []})
        thread['messages'][:0] = pair
    doc_conditions = [AssistantDocument.owner_id == user.id, AssistantDocument.context_key == key,
                      AssistantDocument.status != 'removed']
    if body.thread_id:
        doc_conditions.append(AssistantDocument.thread_id == body.thread_id)
    for row in db.scalars(select(AssistantDocument).where(*doc_conditions)
                          .order_by(AssistantDocument.created_at.desc()).limit(100)):
        threads.setdefault(row.thread_id, {'id': row.thread_id, 'date': row.created_at,
                                          'messages': [], 'title': row.name})
    return {'items': sorted(threads.values(), key=lambda item: item['date'], reverse=True),
            'limited': len(rows) > 200}
