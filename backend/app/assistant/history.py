"""Per-user history. Do not reuse saved answers after changing the user's access scope."""

import json
from uuid import uuid4

from cryptography.fernet import InvalidToken
from sqlalchemy import delete, select

from app.assistant.chat import AssistantChatInput, _quote_context
from app.assistant.models import AssistantTurn
from app.core.errors import DomainError
from app.core.security import check_client, check_request, cipher, digest, effective_scopes


def history_key(db, user, body):
    if body.scope in ('desk', 'general') and body.context_id != user.id:
        raise DomainError('NOT_FOUND', 'Диалог не найден', 404)
    if body.scope == 'general':
        # Personal free-chat history (ChatGPT mode) contains no CRM projections, so keep it across role updates.
        return digest(json.dumps(['general', user.id], sort_keys=True))
    if body.scope == 'request':
        check_request(db, user, body.context_id)
    if body.scope == 'client':
        check_client(db, user, body.context_id)
    if body.scope == 'quote':
        _quote_context(db, user, body.request_id, body.context_id, body.file_id)
    return digest(json.dumps([body.scope, body.context_id, body.request_id, body.file_id,
                              user.own_requests_only, effective_scopes(db, user.id)], sort_keys=True))


def remember(db, owner, key, body: AssistantChatInput, reply):
    thread_id = body.thread_id or str(uuid4())
    data = json.dumps([body.messages[-1].model_dump(),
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
        return {'deleted': True}
    threads: dict = {}
    codec = cipher()
    rows = db.scalars(select(AssistantTurn).where(*conditions).order_by(
        AssistantTurn.created_at.desc(), AssistantTurn.id.desc()).limit(1001)).all()
    for row in rows[:1000]:
        try:
            pair = json.loads(codec.decrypt(row.encrypted.encode()))
        except InvalidToken:
            continue
        thread = threads.setdefault(row.thread_id, {'id': row.thread_id, 'date': row.created_at, 'messages': []})
        thread['messages'][:0] = pair
    return {'items': list(threads.values()), 'limited': len(rows) > 1000}
