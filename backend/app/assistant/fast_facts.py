"""Answer unambiguous factual questions directly from permission-scoped CRM records."""

import re
from datetime import datetime, time, timedelta
from zoneinfo import ZoneInfo

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.assistant.chat import (
    DESK_STAGES,
    OPEN_REQUESTS,
    AssistantChatInput,
    AssistantChatReply,
    AssistantChatSource,
    _request_source,
)
from app.core.config import settings
from app.core.db import as_utc, utcnow
from app.core.errors import DomainError
from app.core.models import User
from app.core.security import can, check_request, request_predicate, task_predicate
from app.crm.models import Counterparty, Request, Task

_PREFIX = r'(?:(?:скажи|подскажи|назови|покажи)\s+(?:пожалуйста,?\s+)?)?'
_CARD = r'(?:\s+(?:(?:этой|текущей|открытой)\s+)?заявки)?'
_STAGE = r'(?:(?:какой|каков)\s+)?(?:сейчас\s+)?(?:текущий\s+)?(?:этап|статус)'
_NUMBER = r'(?:(?:какой|точный)\s+)?номер'
_DUE = r'(?:(?:какой|каков)\s+)?(?:крайний\s+)?(?:срок|дедлайн)'
_CLIENT = r'(?:(?:какой|кто)\s+)?клиент'
_SHORT_SUFFIX = r'(?:[.!?]?\s*(?:дай короткий ответ|ответь кратко|пожалуйста))?'


def _match(pattern: str, question: str) -> bool:
    return re.fullmatch(_PREFIX + pattern + _SHORT_SUFFIX, question, re.IGNORECASE) is not None


def _question(body: AssistantChatInput) -> str:
    return ' '.join(body.messages[-1].content.strip().rstrip('?! .').split())


def _reply(answer: str, source: AssistantChatSource) -> AssistantChatReply:
    return AssistantChatReply(answer=answer, sources=[source])


def _request_reply(db: Session, request: Request, fields: str) -> AssistantChatReply:
    stage = DESK_STAGES.get(request.commercial_stage, request.commercial_stage)
    if fields == 'stage':
        answer = f'Заявка {request.number} находится на этапе «{stage}».'
    elif fields == 'number':
        answer = f'Номер текущей заявки — {request.number}.'
    elif fields == 'due':
        if request.due_at is None:
            answer = f'Для заявки {request.number} срок пока не установлен.'
        else:
            due = as_utc(request.due_at).astimezone(ZoneInfo(settings.company_timezone))
            answer = f'Срок заявки {request.number} — {due:%d.%m.%Y %H:%M}.'
    elif fields == 'client':
        client = db.get(Counterparty, request.client_id)
        answer = (f'Клиент по заявке {request.number} — {client.name}.' if client else
                  f'У заявки {request.number} не указан клиент.')
    else:
        answer = f'Номер заявки — {request.number}. Текущий этап — «{stage}».'
    return _reply(answer, _request_source(request.id, f'Заявка {request.number}'))


def _request_fields(question: str) -> str | None:
    if _match(_NUMBER + r'\s+и\s+' + _STAGE + _CARD, question):
        return 'number_stage'
    if _match(_STAGE + _CARD, question):
        return 'stage'
    if _match(_NUMBER + _CARD, question):
        return 'number'
    if _match(_DUE + _CARD, question):
        return 'due'
    if _match(_CLIENT + _CARD, question):
        return 'client'
    return None


def _desk_counts(db: Session, user: User, question: str) -> AssistantChatReply | None:
    opened = r'сколько\s+(?:открытых\s+заявок|заявок\s+(?:сейчас\s+)?в\s+работе)(?:\s+доступно)?'
    overdue = r'сколько\s+просроченных\s+(?:открытых\s+)?заявок'
    both = _match(opened + r'\s+и\s+сколько\s+просрочено', question)
    if can(db, user, 'requests.read') and (_match(opened, question) or _match(overdue, question) or both):
        active = (Request.archived.is_(False), Request.is_test.is_(False), request_predicate(db, user),
                  Request.commercial_stage.notin_(OPEN_REQUESTS))
        if both:
            total = db.scalar(select(func.count()).select_from(Request).where(*active)) or 0
            late = db.scalar(select(func.count()).select_from(Request).where(*active, Request.due_at < utcnow())) or 0
            answer = f'Доступных открытых заявок — {total}, из них просрочено — {late}.'
        elif _match(overdue, question):
            late = db.scalar(select(func.count()).select_from(Request).where(*active, Request.due_at < utcnow())) or 0
            answer = f'Доступных просроченных открытых заявок — {late}.'
        else:
            total = db.scalar(select(func.count()).select_from(Request).where(*active)) or 0
            answer = f'Доступных открытых заявок — {total}.'
        return _reply(answer, AssistantChatSource(label='Заявки', href='/requests'))

    tasks = r'сколько\s+(?:(?:открытых|активных)\s+задач|задач\s+(?:сейчас\s+)?в\s+работе)'
    late_tasks = r'сколько\s+просроченных\s+задач'
    if can(db, user, 'tasks.read') and (_match(tasks, question) or _match(late_tasks, question)):
        conditions = [task_predicate(db, user), Task.status.in_(('assigned', 'in_progress'))]
        is_late = _match(late_tasks, question)
        if is_late:
            conditions.append(Task.due_at < utcnow())
        count = db.scalar(select(func.count()).select_from(Task).where(*conditions)) or 0
        label = 'просроченных' if is_late else 'открытых'
        return _reply(f'Доступных {label} задач — {count}.', AssistantChatSource(label='Задачи', href='/tasks'))
    return None


def _desk_lists(db: Session, user: User, question: str) -> AssistantChatReply | None:
    if can(db, user, 'requests.read') and _match(r'какие\s+заявки\s+(?:сейчас\s+)?в\s+работе', question):
        active = (Request.archived.is_(False), Request.is_test.is_(False), request_predicate(db, user),
                  Request.commercial_stage.notin_(OPEN_REQUESTS))
        count = db.scalar(select(func.count()).select_from(Request).where(*active)) or 0
        rows = db.scalars(select(Request).where(*active).order_by(Request.due_at.asc().nulls_last(),
                          Request.created_at.desc()).limit(8)).all()
        if not rows:
            return _reply('Доступных открытых заявок сейчас нет.', AssistantChatSource(label='Заявки', href='/requests'))
        lines = [f'Открытых заявок — {count}. Ниже ближайшие по сроку.' if count > len(rows) else
                 f'Открытых заявок — {count}.']
        lines.extend(f'- {row.number} — {DESK_STAGES.get(row.commercial_stage, row.commercial_stage)}'
                     for row in rows)
        sources = [_request_source(row.id, f'Заявка {row.number}') for row in rows]
        sources.append(AssistantChatSource(label='Все заявки', href='/requests'))
        return AssistantChatReply(answer='\n'.join(lines), sources=sources)
    if can(db, user, 'tasks.read') and _match(r'какие\s+задачи\s+требуют\s+внимания\s+сегодня', question):
        now = utcnow().astimezone(ZoneInfo(settings.company_timezone))
        tomorrow = datetime.combine(now.date() + timedelta(days=1), time.min, tzinfo=now.tzinfo)
        active_tasks = (task_predicate(db, user), Task.status.in_(('assigned', 'in_progress')), Task.due_at < tomorrow)
        count = db.scalar(select(func.count()).select_from(Task).where(*active_tasks)) or 0
        tasks = db.scalars(select(Task).where(*active_tasks).order_by(Task.due_at).limit(8)).all()
        if not tasks:
            return _reply('Открытых задач со сроком сегодня или раньше нет.',
                          AssistantChatSource(label='Задачи', href='/tasks'))
        lines = [f'Задач со сроком сегодня или раньше — {count}.']
        for task in tasks:
            deadline = as_utc(task.due_at).astimezone(now.tzinfo)
            label = 'просрочено' if deadline < now else 'сегодня'
            lines.append(f'- {task.title[:180]} — {deadline:%d.%m %H:%M}, {label}.')
        if count > len(tasks):
            lines.append('Остальные задачи доступны через ссылку ниже.')
        return _reply('\n'.join(lines), AssistantChatSource(label='Задачи', href='/tasks'))
    return None


def fast_answer(db: Session, user: User, body: AssistantChatInput) -> AssistantChatReply | None:
    """Use exact facts for simple standalone questions; send every other question to model retrieval."""
    if len(body.messages) != 1:
        return None
    question = _question(body)
    if body.scope == 'request':
        fields = _request_fields(question)
        return _request_reply(db, check_request(db, user, body.context_id), fields) if fields else None
    if body.scope != 'desk':
        return None
    if body.context_id != user.id:
        raise DomainError('NOT_FOUND', 'Объект не найден или недоступен', 404)
    if response := _desk_counts(db, user, question):
        return response
    if response := _desk_lists(db, user, question):
        return response
    for fields, pattern in (('stage', _STAGE), ('due', _DUE), ('client', _CLIENT)):
        match = re.fullmatch(_PREFIX + pattern + r'\s+(?:у|по|в)\s+заявк[еи]\s+№?\s*([\w./-]{2,80})' +
                             _SHORT_SUFFIX, question, re.IGNORECASE)
        if match is None:
            continue
        request = db.scalar(select(Request).where(Request.archived.is_(False), Request.is_test.is_(False),
                            request_predicate(db, user), func.lower(Request.number) == match[1].lower()))
        if request is not None:
            return _request_reply(db, request, fields)
    return None
