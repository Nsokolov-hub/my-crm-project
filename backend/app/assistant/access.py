"""The two access managers are configured by immutable account IDs, independently of CRM roles."""

from fastapi import APIRouter
from pydantic import Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.db import DB
from app.core.errors import DomainError
from app.core.events import publish
from app.core.models import User
from app.core.schemas import Input
from app.core.security import Actor, check_request, require_permission
from app.core.service import audit, check_version, lock

router = APIRouter()


def manages_assistant(user: User) -> bool:
    return user.active and user.id in {key.strip() for key in settings.crm_ai_manager_ids.split(',') if key.strip()}


def assistant_permissions(user: User) -> dict[str, str]:
    if manages_assistant(user):
        return {'ai.use': 'all', 'ai.manage': 'all'}
    return {'ai.use': 'own'} if user.active and user.ai_enabled else {}


def require_assistant(user: Actor) -> None:
    if not assistant_permissions(user):
        raise DomainError('AI_FORBIDDEN', 'Доступ к ИИ-ассистенту не предоставлен.', 403)


def check_procurement(db: Session, user: User, request_id: str) -> None:
    check_request(db, user, request_id)
    require_permission(db, user, 'catalog.read')
    require_permission(db, user, 'finance.purchase.read', request_id)
    require_permission(db, user, 'quotes.write', request_id)


def require_manager(user: User) -> None:
    if not manages_assistant(user):
        raise DomainError('AI_MANAGER_ONLY', 'Нет права управлять доступом к ИИ.', 403)


def access_view(user: User) -> dict:
    return dict(id=user.id, name=user.name, email=user.email, version=user.version,
                manager=manages_assistant(user), enabled=bool(assistant_permissions(user)))


class AccessChange(Input):
    enabled: bool
    version: int = Field(ge=1)


@router.get('/access')
def employees(db: DB, user: Actor):
    require_manager(user)
    return {'items': [access_view(item) for item in db.scalars(
        select(User).where(User.active.is_(True)).order_by(User.name, User.id))]}


@router.post('/access/{employee_id}')
def set_access(employee_id: str, body: AccessChange, db: DB, user: Actor):
    require_manager(user)
    employee = lock(db, User, employee_id)
    if not employee.active or manages_assistant(employee):
        raise DomainError('AI_PROTECTED', 'Доступ руководителя или неактивного сотрудника изменить нельзя.', 403)
    check_version(employee, body.version)
    if employee.ai_enabled != body.enabled:
        before = {'enabled': employee.ai_enabled}
        employee.ai_enabled = body.enabled
        employee.version += 1
        audit(db, user, 'user', employee.id, 'assistant_access', before, {'enabled': body.enabled})
        publish(db, 'permissions', [employee.id])
        db.flush()
    return access_view(employee)
