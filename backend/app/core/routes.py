import asyncio
import json
import logging
import secrets
import time
from collections import defaultdict
from datetime import date, timedelta
from typing import Any, Literal

import pyotp
from argon2.exceptions import VerificationError
from fastapi import APIRouter, Depends, Request, Response
from fastapi.responses import StreamingResponse
from pydantic import EmailStr, Field, ValidationError
from sqlalchemy import delete, func, or_, select, update
from sqlalchemy.orm import Session

from app.communication.web_push import DEVICE_COOKIE, remove_device
from app.core.config import settings
from app.core.db import get_db, utcnow
from app.core.errors import DomainError
from app.core.events import hub
from app.core.models import (
    AppSetting,
    AuthSession,
    LoginAttempt,
    PermissionGrant,
    Role,
    User,
    UserPreference,
    UserRole,
)
from app.core.schemas import Input, SessionView, UserPage, UserView
from app.core.security import (
    PERMISSIONS,
    can_audit_chats,
    cipher,
    current_user,
    digest,
    password_hasher,
    preload_permissions,
    require_permission,
    scope_for,
    users_with_permission,
)
from app.core.service import advisory, audit, check_version, lock, serialize
from app.core.service import page as paginate
from app.core.settings_registry import SETTING_META

router = APIRouter(tags=["Доступ и настройки"])
APPEARANCE_PREFERENCE = "appearance"


class LoginInput(Input):
    email: EmailStr
    password: str = Field(min_length=1, max_length=200)
    otp: str | None = None


class OTPInput(Input):
    otp: str = Field(pattern=r"^\d{6}$")


class PasswordInput(Input):
    current_password: str
    new_password: str = Field(min_length=12, max_length=200)


def user_views(db: Session, users: list[User]) -> list[dict[str, Any]]:
    """Views for several users with a fixed number of queries (roles, personal grants, scopes)."""
    ids = [user.id for user in users]
    roles: dict[str, list[Role]] = defaultdict(list)
    for user_id, role in db.execute(select(UserRole.user_id, Role).join(Role, Role.id == UserRole.role_id)
                                    .where(UserRole.user_id.in_(ids))):
        roles[user_id].append(role)
    grants: dict[str | None, list[PermissionGrant]] = defaultdict(list)
    for grant in db.scalars(select(PermissionGrant).where(PermissionGrant.user_id.in_(ids))):
        grants[grant.user_id].append(grant)
    preload_permissions(db, ids)
    return [
        {
            "id": user.id,
            "email": user.email,
            "name": user.name,
            "active": user.active,
            "own_requests_only": user.own_requests_only,
            "version": user.version,
            "mfa_enabled": user.mfa_enabled,
            "roles": [{"id": r.id, "name": r.name} for r in roles[user.id]],
            "grants": [{"code": g.code, "scope": g.scope, "allow": g.allow} for g in grants[user.id]],
            "permissions": {code: scope for code in PERMISSIONS if (scope := scope_for(db, user, code))},
        }
        for user in users
    ]


def user_view(db: Session, user: User) -> dict[str, Any]:
    return user_views(db, [user])[0]


def user_preference(db: Session, user: User, key: str) -> UserPreference | None:
    return db.scalar(select(UserPreference).where(UserPreference.user_id == user.id, UserPreference.key == key))


def session_view(db: Session, user: User, csrf_token: str) -> dict[str, Any]:
    from app.assistant.access import assistant_permissions

    view = user_view(db, user)
    view["permissions"].update(assistant_permissions(user))
    preference = user_preference(db, user, APPEARANCE_PREFERENCE)
    theme = "custom" if preference and preference.value.get("theme") == "custom" else "basic"
    return {
        "user": view,
        "csrf_token": csrf_token,
        "permissions": view["permissions"],
        "appearance_theme": theme,
        "can_audit_chats": can_audit_chats(user),
    }


@router.post("/auth/login", response_model=SessionView)
def login(
    body: LoginInput, request: Request, response: Response, db: Session = Depends(get_db, scope="function")
) -> dict[str, Any]:
    email = str(body.email).lower()
    ip = request.client.host if request.client else "unknown"
    advisory(db, f"login:{email}")
    since = utcnow() - timedelta(minutes=settings.login_window_minutes)
    identity_failures, ip_failures = db.execute(
        select(
            func.count().filter(LoginAttempt.identity == email),
            func.count().filter(LoginAttempt.ip == ip),
        ).where(
            LoginAttempt.created_at >= since,
            LoginAttempt.successful.is_(False),
            or_(LoginAttempt.identity == email, LoginAttempt.ip == ip),
        )
    ).one()
    if identity_failures >= settings.login_identity_attempts or ip_failures >= settings.login_ip_attempts:
        raise DomainError(
            "LOGIN_RATE_LIMIT",
            f"Слишком много попыток входа. Повторите через {settings.login_window_minutes} минут.",
            429,
        )
    user = db.scalar(select(User).where(User.email == email).with_for_update())
    valid = False
    try:
        if user:
            valid = password_hasher.verify(user.password_hash, body.password) and user.active
        else:
            password_hasher.verify(password_hasher.hash("nonexistent-account-padding"), body.password)
    except VerificationError:
        pass
    if valid and user and user.mfa_enabled:
        totp = pyotp.TOTP(cipher().decrypt(user.mfa_secret.encode()).decode()) if user.mfa_secret else None
        step = int(time.time()) // 30
        valid = bool(
            totp and body.otp and totp.verify(body.otp, valid_window=0) and step > user.mfa_last_step
        )
        if valid:
            user.mfa_last_step = step
    db.add(LoginAttempt(identity=email, ip=ip, successful=valid))
    if not valid or user is None:
        db.commit()  # Failed attempts must survive the rejected authentication transaction.
        raise DomainError("LOGIN_INVALID", "Неверные данные входа или код второго фактора", 401)
    token = secrets.token_urlsafe(48)
    csrf = secrets.token_urlsafe(32)
    db.add(
        AuthSession(
            user_id=user.id,
            token_hash=digest(token),
            csrf_token=csrf,
            expires_at=utcnow() + timedelta(hours=settings.session_hours),
        )
    )
    audit(db, user, "user", user.id, "login")
    remove_device(db, request.cookies.get(DEVICE_COOKIE), user.id, other_user=True)
    response.set_cookie(
        "crm_session",
        token,
        httponly=True,
        secure=settings.environment == "production",
        samesite="strict",
        max_age=settings.session_hours * 3600,
        path="/",
    )
    return session_view(db, user, csrf)


@router.get("/auth/me", response_model=SessionView)
def me(request: Request, user: User = Depends(current_user), db: Session = Depends(get_db, scope="function")) -> dict[str, Any]:
    return session_view(db, user, request.state.auth_session.csrf_token)


# Business remark of 31 October 2026: an employee saves the filters of the requests list; the list opens with them.
# requests.columns: the columns of the requests list an employee shows, in their order (remark of 3 November 2026).
# Business remark of 11 November 2026: the filters of the waves table and of the wave positions are kept too.
PREFERENCE_KEYS = (
    "requests.filters", "requests.columns", "waves.filters", "wave-positions.filters", APPEARANCE_PREFERENCE,
)


class PreferenceInput(Input):
    value: dict[str, str | bool | None] = Field(max_length=30)


def preference_key(key: str) -> str:
    if key not in PREFERENCE_KEYS:
        raise DomainError("PREFERENCE_UNKNOWN", "Такой настройки нет", 404)
    return key


@router.get("/me/preferences/{key}")
def get_preference(key: str, user: User = Depends(current_user),
                   db: Session = Depends(get_db, scope="function")) -> dict[str, Any]:
    row = user_preference(db, user, preference_key(key))
    return {"key": key, "value": row.value if row else None,
            "updated_at": row.updated_at.isoformat() if row and row.updated_at else None}


@router.put("/me/preferences/{key}")
def save_preference(key: str, body: PreferenceInput, user: User = Depends(current_user),
                    db: Session = Depends(get_db, scope="function")) -> dict[str, Any]:
    preference_key(key)
    if key == APPEARANCE_PREFERENCE and (
        set(body.value) != {"theme"} or body.value["theme"] not in ("basic", "custom")
    ):
        raise DomainError("PREFERENCE_INVALID", "Выберите базовое или кастомное оформление", 422, "value")
    # 2 000 characters hold the ids of about 50 clients chosen in the requests filter.
    if any(len(name) > 60 or (isinstance(value, str) and len(value) > 2000) for name, value in body.value.items()):
        raise DomainError("PREFERENCE_TOO_LONG", "Слишком длинное значение настройки", 422, "value")
    advisory(db, f"user-preference:{user.id}:{key}")
    row = user_preference(db, user, key)
    now = utcnow()
    if row is None:
        row = UserPreference(user_id=user.id, key=key, value=body.value, updated_at=now)
        db.add(row)
    else:
        row.value, row.updated_at = body.value, now
        row.version += 1
    db.flush()
    return {"key": key, "value": row.value, "updated_at": now.isoformat()}


@router.delete("/me/preferences/{key}")
def delete_preference(key: str, user: User = Depends(current_user),
                      db: Session = Depends(get_db, scope="function")) -> dict[str, Any]:
    preference_key(key)
    advisory(db, f"user-preference:{user.id}:{key}")
    db.execute(delete(UserPreference).where(UserPreference.user_id == user.id,
                                            UserPreference.key == key))
    return {"key": key, "value": None, "updated_at": None}


class ClientErrorInput(Input):
    message: str = Field(max_length=2000)
    stack: str = Field(default="", max_length=8000)
    component: str = Field(default="", max_length=4000)
    path: str = Field(default="", max_length=500)


@router.post("/client-errors", status_code=204)
def report_client_error(body: ClientErrorInput, user: User = Depends(current_user)) -> Response:
    """A screen that failed in the browser leaves a trace in the API log (remark of 11 November 2026).

    An employee saw the waves page start over while editing a wave and the log had nothing about it.
    """
    logging.getLogger("crm.client").error(json.dumps({
        "event": "client_error", "userId": user.id, "path": body.path, "error": body.message,
        "stack": body.stack, "component": body.component}, ensure_ascii=False))
    return Response(status_code=204)


@router.post("/auth/logout")
def logout(
    request: Request, response: Response, user: User = Depends(current_user), db: Session = Depends(get_db, scope="function")
) -> dict[str, bool]:
    request.state.auth_session.revoked = True
    remove_device(db, request.cookies.get(DEVICE_COOKIE), user.id)
    response.delete_cookie("crm_session", path="/")
    response.delete_cookie(DEVICE_COOKIE, path="/")
    audit(db, user, "user", user.id, "logout")
    return {"ok": True}


@router.post("/auth/mfa/setup")
def mfa_setup(user: User = Depends(current_user), db: Session = Depends(get_db, scope="function")) -> dict[str, str]:
    user = lock(db, User, user.id)
    if user.mfa_enabled:
        raise DomainError("MFA_ALREADY_ENABLED", "Второй фактор уже настроен", 409)
    secret = pyotp.random_base32()
    user.mfa_secret = cipher().encrypt(secret.encode()).decode()
    audit(db, user, "user", user.id, "mfa_setup")
    return {
        "secret": secret,
        "uri": pyotp.TOTP(secret).provisioning_uri(user.email, issuer_name="Реактив CRM"),
    }


@router.post("/auth/mfa/enable")
def mfa_enable(
    body: OTPInput, user: User = Depends(current_user), db: Session = Depends(get_db, scope="function")
) -> dict[str, bool]:
    user = lock(db, User, user.id)
    if not user.mfa_secret or not pyotp.TOTP(cipher().decrypt(user.mfa_secret.encode()).decode()).verify(
        body.otp
    ):
        raise DomainError(
            "OTP_INVALID", "Неверный код. Проверьте время в приложении аутентификации.", 422, "otp"
        )
    user.mfa_enabled = True
    audit(db, user, "user", user.id, "mfa_enabled")
    return {"ok": True}


@router.post("/auth/password")
def change_password(
    body: PasswordInput, request: Request, user: User = Depends(current_user), db: Session = Depends(get_db, scope="function")
) -> dict[str, bool]:
    try:
        password_hasher.verify(user.password_hash, body.current_password)
    except VerificationError:
        raise DomainError("PASSWORD_INVALID", "Текущий пароль неверен", 422, "current_password") from None
    user.password_hash = password_hasher.hash(body.new_password)
    db.execute(
        update(AuthSession)
        .where(AuthSession.user_id == user.id, AuthSession.id != request.state.auth_session.id)
        .values(revoked=True)
    )
    audit(db, user, "user", user.id, "password_changed")
    return {"ok": True}


class GrantInput(Input):
    code: str
    scope: Literal["own", "shared", "all"] = "own"
    allow: bool = True


class RoleInput(Input):
    name: str = Field(min_length=1, max_length=200)
    grants: list[GrantInput]
    version: int | None = None


class UserInput(Input):
    email: EmailStr
    name: str = Field(min_length=1, max_length=200)
    password: str = Field(min_length=12, max_length=200)
    role_ids: list[str] = []
    own_requests_only: bool = False


class UserPatch(Input):
    version: int
    name: str | None = Field(default=None, min_length=1, max_length=200)
    active: bool | None = None
    own_requests_only: bool | None = None
    role_ids: list[str] | None = None
    grants: list[GrantInput] | None = None
    reassign_to: str | None = None
    reason: str = Field(min_length=1, max_length=2000)


@router.get("/users")
def directory(
    permission: str | None = None,
    user: User = Depends(current_user),
    db: Session = Depends(get_db, scope="function"),
) -> dict[str, Any]:
    """Active employees; `permission` keeps those holding it (e.g. leaders: approvals.decide)."""
    if permission is not None:
        if permission not in PERMISSIONS:
            raise DomainError("PERMISSION_INVALID", "Неизвестное право", 422, "permission")
        rows = users_with_permission(db, permission)
    else:
        rows = list(db.scalars(select(User).where(User.active.is_(True)).order_by(User.name)))
    return {
        "items": [{"id": r.id, "name": r.name} for r in rows],
        "total": len(rows),
        "page": 1,
        "page_size": len(rows),
    }


@router.get("/admin/permissions")
def permissions(user: User = Depends(current_user), db: Session = Depends(get_db, scope="function")) -> dict[str, Any]:
    require_permission(db, user, "admin.users")
    return {"items": [{"code": k, "name": v} for k, v in PERMISSIONS.items()]}


@router.get("/admin/users", response_model=UserPage)
def users(
    page: int = 1,
    page_size: int = 25,
    q: str = "",
    user: User = Depends(current_user),
    db: Session = Depends(get_db, scope="function"),
) -> dict[str, Any]:
    require_permission(db, user, "admin.users")
    stmt = select(User).where(or_(User.name.ilike(f"%{q}%"), User.email.ilike(f"%{q}%")))
    result = paginate(db, stmt.order_by(User.name), page, page_size)
    result["items"] = user_views(db, [found for row in result["items"] if (found := db.get(User, row["id"]))])
    return result


def assign_roles(db: Session, target: User, role_ids: list[str]) -> None:
    if len(set(role_ids)) != len(role_ids) or any(db.get(Role, i) is None for i in role_ids):
        raise DomainError("ROLE_INVALID", "Укажите существующие роли без повторений", 422, "role_ids")
    db.execute(delete(UserRole).where(UserRole.user_id == target.id))
    for role_id in role_ids:
        db.add(UserRole(user_id=target.id, role_id=role_id))
    db.flush()


def assign_grants(
    db: Session, grants: list[GrantInput], *, role_id: str | None = None, user_id: str | None = None
) -> None:
    if any(g.code not in PERMISSIONS for g in grants) or len({g.code for g in grants}) != len(grants):
        raise DomainError("PERMISSION_INVALID", "Неизвестное или повторное разрешение", 422, "grants")
    db.execute(
        delete(PermissionGrant).where(
            PermissionGrant.role_id == role_id if role_id else PermissionGrant.user_id == user_id
        )
    )
    for g in grants:
        db.add(PermissionGrant(role_id=role_id, user_id=user_id, **g.model_dump()))
    db.flush()


@router.post("/admin/users", status_code=201, response_model=UserView)
def create_user(
    body: UserInput, user: User = Depends(current_user), db: Session = Depends(get_db, scope="function")
) -> dict[str, Any]:
    require_permission(db, user, "admin.users")
    row = User(
        email=str(body.email).lower(), name=body.name, password_hash=password_hasher.hash(body.password),
        own_requests_only=body.own_requests_only
    )
    db.add(row)
    db.flush()
    assign_roles(db, row, body.role_ids)
    audit(db, user, "user", row.id, "created", after=user_view(db, row))
    return user_view(db, row)


@router.patch("/admin/users/{entity_id}", response_model=UserView)
def edit_user(
    entity_id: str, body: UserPatch, user: User = Depends(current_user), db: Session = Depends(get_db, scope="function")
) -> dict[str, Any]:
    from app.crm.models import Counterparty, Task
    from app.crm.models import Request as CRMRequest

    require_permission(db, user, "admin.users")
    # Account fields never change its key. Allow concurrent FK inserts (e.g. personal favorites)
    # while reassignment below waits for working records, avoiding a user/counterparty lock cycle.
    row = db.scalar(select(User).where(User.id == entity_id).with_for_update(key_share=True)
                    .execution_options(populate_existing=True))
    if row is None:
        raise DomainError("NOT_FOUND", "Объект не найден или недоступен", 404)
    check_version(row, body.version)
    before = user_view(db, row)
    if body.active is False:
        if row.id == user.id:
            raise DomainError("SELF_BLOCK", "Нельзя заблокировать собственную учётную запись", 422)
        target = db.get(User, body.reassign_to) if body.reassign_to else None
        pending = (
            db.scalar(
                select(func.count())
                .select_from(Task)
                .where(Task.assignee_id == row.id, Task.status.in_(["assigned", "in_progress"]))
            )
            or 0
        )
        if pending and (not target or not target.active or target.id == row.id):
            raise DomainError(
                "REASSIGN_REQUIRED", "Выберите сотрудника для незавершённых задач", 422, "reassign_to"
            )
        if target:
            for model, col in [
                (Task, Task.assignee_id),
                (CRMRequest, CRMRequest.owner_id),
                (Counterparty, Counterparty.owner_id),
            ]:
                records = db.scalars(select(model).where(col == row.id).with_for_update()).all()
                for record in records:
                    if isinstance(record, Task) and record.status not in ("assigned", "in_progress"):
                        continue
                    attr = "assignee_id" if isinstance(record, Task) else "owner_id"
                    setattr(record, attr, target.id)
                    record.version += 1
                    audit(
                        db,
                        user,
                        model.__tablename__,
                        record.id,
                        "reassigned",
                        before={attr: row.id},
                        after={attr: target.id},
                        reason=body.reason,
                    )
        db.execute(update(AuthSession).where(AuthSession.user_id == row.id).values(revoked=True))
    if body.own_requests_only is not None:
        row.own_requests_only = body.own_requests_only
    if body.name is not None:
        row.name = body.name
    if body.active is not None:
        row.active = body.active
    if body.role_ids is not None:
        assign_roles(db, row, body.role_ids)
    if body.grants is not None:
        assign_grants(db, body.grants, user_id=row.id)
    row.version += 1
    audit(db, user, "user", row.id, "updated", before, user_view(db, row), body.reason)
    return user_view(db, row)


class AdminPasswordInput(Input):
    new_password: str = Field(min_length=12, max_length=200)


@router.post("/admin/users/{entity_id}/password")
def set_user_password(
    entity_id: str,
    body: AdminPasswordInput,
    user: User = Depends(current_user),
    db: Session = Depends(get_db, scope="function"),
) -> dict[str, bool]:
    """A new password for an employee who forgot theirs: only its hash is kept, so the old one cannot be shown.
    The employee's sessions end, so whoever knew the old password is signed out everywhere."""
    require_permission(db, user, "admin.users")
    row = lock(db, User, entity_id)
    if row.id == user.id:
        raise DomainError("SELF_PASSWORD", "Свой пароль меняйте в разделе «Мой аккаунт»", 422)
    row.password_hash = password_hasher.hash(body.new_password)
    db.execute(update(AuthSession).where(AuthSession.user_id == row.id).values(revoked=True))
    audit(db, user, "user", row.id, "password_reset")
    return {"ok": True}


@router.get("/admin/roles")
def roles(user: User = Depends(current_user), db: Session = Depends(get_db, scope="function")) -> dict[str, Any]:
    require_permission(db, user, "admin.users")
    rows = db.scalars(select(Role).order_by(Role.name)).all()
    grants: dict[str | None, list[dict[str, Any]]] = defaultdict(list)
    for g in db.scalars(select(PermissionGrant).where(PermissionGrant.role_id.in_([r.id for r in rows]))):
        grants[g.role_id].append({"code": g.code, "scope": g.scope, "allow": g.allow})
    return {
        "items": [{**serialize(r), "grants": grants[r.id]} for r in rows],
        "total": len(rows),
        "page": 1,
        "page_size": len(rows),
    }


@router.post("/admin/roles")
def create_role(
    body: RoleInput, user: User = Depends(current_user), db: Session = Depends(get_db, scope="function")
) -> dict[str, Any]:
    require_permission(db, user, "admin.users")
    row = Role(name=body.name)
    db.add(row)
    db.flush()
    assign_grants(db, body.grants, role_id=row.id)
    audit(db, user, "role", row.id, "created", after=body.model_dump())
    return serialize(row)


@router.put("/admin/roles/{entity_id}")
def edit_role(
    entity_id: str, body: RoleInput, user: User = Depends(current_user), db: Session = Depends(get_db, scope="function")
) -> dict[str, Any]:
    require_permission(db, user, "admin.users")
    row = lock(db, Role, entity_id)
    check_version(row, body.version or 0)
    row.name = body.name
    assign_grants(db, body.grants, role_id=row.id)
    row.version += 1
    audit(db, user, "role", row.id, "updated", after=body.model_dump())
    return serialize(row)


class SettingInput(Input):
    key: str = Field(min_length=1, max_length=100)
    value: dict[str, Any]
    version: int | None = None


@router.get("/settings/meta")
def get_settings_meta() -> dict[str, Any]:
    res = {}
    for key, meta in SETTING_META.items():
        res[key] = {
            "consumer": meta.consumer,
            "effect": meta.effect,
            "is_supported": meta.is_supported,
            "schema": meta.schema.model_json_schema(),
        }
    return res


@router.get("/settings")
def list_settings(user: User = Depends(current_user), db: Session = Depends(get_db, scope="function")) -> dict[str, Any]:
    require_permission(db, user, "admin.settings")
    # Возвращаем только актуальные настройки
    stmt = select(AppSetting).where(AppSetting.status == "published").order_by(AppSetting.key)
    return paginate(db, stmt, 1, 100)


@router.post("/settings")
def set_setting(
    body: SettingInput, user: User = Depends(current_user), db: Session = Depends(get_db, scope="function")
) -> dict[str, Any]:
    # Валидация по схеме из реестра
    if body.key in SETTING_META:
        meta = SETTING_META[body.key]
        schema, req_perm = meta.schema, meta.permission
        if not meta.is_supported:
            raise DomainError("UNSUPPORTED_SETTING", "Данная настройка пока не поддерживается сервером и не будет сохранена.", 400)
        require_permission(db, user, req_perm)
        try:
            body.value = schema.model_validate(body.value).model_dump(mode="json")
        except ValidationError as e:
            raise DomainError("INVALID_SETTING_VALUE", f"Ошибка валидации: {e}", 422, "value")
    else:
        require_permission(db, user, "admin.settings")

    if any(x in body.key.lower() for x in ("secret", "password", "token", "api_key")):
        raise DomainError(
            "SECRET_SETTING_FORBIDDEN", "Секреты задаются через защищённую конфигурацию сервера", 422, "key"
        )

    advisory(db, f"setting:{body.key}")
    row = db.scalar(
        select(AppSetting)
        .where(AppSetting.key == body.key, AppSetting.status == "published")
        .with_for_update()
    )
    before = serialize(row) if row else None

    if row:
        check_version(row, body.version or 0)
        row.status = "archived"
        row.effective_until = date.today()
        new_row = AppSetting(
            key=body.key,
            value=body.value,
            author_id=user.id,
            previous_id=row.id,
            version=row.version + 1,
            status="published",
            effective_from=date.today(),
        )
        db.add(new_row)
        row = new_row
    else:
        row = AppSetting(
            key=body.key,
            value=body.value,
            author_id=user.id,
            status="published",
            version=1,
            effective_from=date.today(),
        )
        db.add(row)

    db.flush()
    audit(db, user, "setting", row.id, "updated", before, serialize(row))
    return serialize(row)


class WizardInput(Input):
    company_name: str = Field(min_length=2, max_length=100)
    timezone: str = Field(default="Europe/Moscow")


@router.post("/setup/wizard")
def setup_wizard(
    body: WizardInput, user: User = Depends(current_user), db: Session = Depends(get_db, scope="function")
) -> dict[str, Any]:
    require_permission(db, user, "admin.settings")

    # Check if already setup
    if db.scalar(
        select(AppSetting).where(AppSetting.key == "company_name", AppSetting.status == "published")
    ):
        raise DomainError("ALREADY_SETUP", "Окружение уже настроено", 400)

    def _add_setting(key: str, val: dict):
        db.add(
            AppSetting(
                key=key,
                value=val,
                author_id=user.id,
                status="published",
                version=1,
                effective_from=date.today(),
            )
        )

    _add_setting("company_name", {"name": body.company_name})
    _add_setting("timezone", {"timezone": body.timezone})
    _add_setting(
        "call_results",
        {
            "results": [
                "not_interested",
                "presentation_sent",
                "awaiting_request",
                "request_received",
                "invalid_contact",
            ]
        },
    )
    _add_setting(
        "loss_reasons", {"reasons": [
            "price_too_high", "went_to_competitor", "no_budget", "timing", "other",
            "Нет квот", "Долгий ответ", "Не соответствует запросу", "Не отвечают",
        ]}
    )
    _add_setting("task_reminders", {"default_reminder_minutes": 15})
    _add_setting(
        "file_policy",
        {
            "max_size_mb": 50,
            "allowed_extensions": ["pdf", "doc", "docx", "xls", "xlsx", "png", "jpg", "jpeg"],
        },
    )
    _add_setting("chat_history_policy", {"retention_days": 365})
    _add_setting(
        "commercial_rules",
        {
            "allow_partial_acceptance": False,
            "allow_analogues": True,
            "enforce_multiples": True,
            "allow_multiple_suppliers": True,
            "prepayment_exceptions": [],
            "sale_criteria": "invoice_paid",
            "close_criteria": "delivered",
            "numbering_format": "REQ-{YYYY}-{NNNN}",
        },
    )

    from app.commerce.calculator import example_profile
    from app.commerce.models import CalculationProfile

    db.add(
        CalculationProfile(
            name="Базовый финансовый профиль",
            definition=example_profile(),
            reason="Автоматически создано мастером настройки",
            author_id=user.id,
            status="published",
            effective_from=date.today(),
            version=1,
        )
    )

    db.flush()
    return {"status": "ok", "message": "Окружение успешно настроено"}


from app.core.jobs import router as jobs_router  # noqa: E402

router.include_router(jobs_router)


# Keep-alive comments hold the connection open through proxies; a stream ends after STREAM_SECONDS
# and the browser reconnects, which checks the session again.
KEEPALIVE_SECONDS = 25.0
STREAM_SECONDS = 30 * 60.0


@router.get("/events", include_in_schema=False)
async def events(request: Request, user: User = Depends(current_user)) -> StreamingResponse:
    """Server-sent events telling the user's open pages what to reload (see app.core.events)."""
    user_id = user.id
    queue = hub.subscribe(user_id)

    async def stream():
        try:
            yield "retry: 5000\n\n"
            deadline = time.monotonic() + STREAM_SECONDS
            while time.monotonic() < deadline and not await request.is_disconnected():
                try:
                    event = await asyncio.wait_for(queue.get(), timeout=KEEPALIVE_SECONDS)
                except TimeoutError:
                    yield ": keepalive\n\n"
                    continue
                yield f"event: {event['kind']}\ndata: {json.dumps(event, ensure_ascii=False)}\n\n"
        finally:
            hub.unsubscribe(user_id, queue)

    return StreamingResponse(stream(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})
