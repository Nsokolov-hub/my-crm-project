from datetime import date, datetime, time, timedelta, timezone
from typing import Any
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends
from fastapi.responses import Response
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.db import get_db
from app.core.models import User
from app.core.security import current_user, request_predicate, require_permission
from app.core.service import audit
from app.crm.models import Request

from . import brands, procurement
from .summary import report_data

router = APIRouter(tags=["Аналитика"])
router.include_router(brands.router)
router.include_router(procurement.router)


@router.get("/analytics/dashboard")
def dashboard(
    date_from: date | None = None,
    date_to: date | None = None,
    owner_id: str | None = None,
    include_test: bool = False,
    user: User = Depends(current_user),
    db: Session = Depends(get_db, scope="function"),
) -> dict[str, Any]:
    return report_data(db, user, date_from, date_to, owner_id, include_test)


@router.get("/analytics/requests")
def drilldown(
    metric: str = "new",
    date_from: date | None = None,
    date_to: date | None = None,
    owner_id: str | None = None,
    include_test: bool = False,
    page: int = 1,
    page_size: int = 25,
    user: User = Depends(current_user),
    db: Session = Depends(get_db, scope="function"),
) -> dict[str, Any]:
    from app.core.service import page as paginate

    require_permission(db, user, "analytics.read")
    start = datetime.combine(
        date_from or (date.today() - timedelta(days=30)), time.min, ZoneInfo(settings.company_timezone)
    ).astimezone(timezone.utc)
    finish = datetime.combine(
        (date_to or date.today()) + timedelta(days=1), time.min, ZoneInfo(settings.company_timezone)
    ).astimezone(timezone.utc)
    col = {"new": Request.created_at, "sales": Request.sale_confirmed_at, "closed": Request.closed_at}.get(
        metric, Request.created_at
    )
    stmt = select(Request).where(request_predicate(db, user), col >= start, col < finish)
    if not include_test:
        stmt = stmt.where(Request.is_test.is_(False))
    if owner_id:
        stmt = stmt.where(Request.owner_id == owner_id)
    return paginate(db, stmt.order_by(col.desc()), page, page_size)


@router.get("/analytics/invoices")
def invoices(
    page: int = 1, page_size: int = 25, user: User = Depends(current_user), db: Session = Depends(get_db, scope="function")
) -> dict[str, Any]:
    from app.commerce.models import CommercialDocument
    from app.commerce.payments import invoice_balance
    from app.core.service import page as paginate

    require_permission(db, user, "analytics.reports")
    result = paginate(
        db,
        select(CommercialDocument)
        .where(
            CommercialDocument.kind == "invoice",
            CommercialDocument.status != "cancelled",
            CommercialDocument.request_id.in_(select(Request.id).where(request_predicate(db, user))),
        )
        .order_by(CommercialDocument.created_at.desc()),
        page,
        page_size,
    )
    for row in result["items"]:
        row.update(invoice_balance(db, db.get(CommercialDocument, row["id"])))
        row.pop("snapshot", None)
        row.pop("files", None)
    return result


@router.get("/analytics/export.xlsx")
def export(
    date_from: date | None = None,
    date_to: date | None = None,
    owner_id: str | None = None,
    include_test: bool = False,
    user: User = Depends(current_user),
    db: Session = Depends(get_db, scope="function"),
) -> Response:
    from app.crm.imports import xlsx

    require_permission(db, user, "exports.download")
    require_permission(db, user, "analytics.reports")
    data = report_data(db, user, date_from, date_to, owner_id, include_test)
    rows = [
        ["Показатель", "Значение"],
        ["Период с", data["period"]["from"]],
        ["Период по", data["period"]["to"]],
        ["Основа периода", data["period"]["basis"]],
        ["Часовой пояс", data["period"]["timezone"]],
        ["Новые заявки", data["new_requests"]],
        ["Продажи", data["sales"]],
        ["Закрытые заявки", data["closed_requests"]],
        ["Продаж среди закрытых", data["conversion_numerator"]],
        ["Конверсия, %", data["conversion"]],
        ["Просроченные задачи", data["overdue_tasks"]],
    ]
    rows += [[f"К оплате, {r['currency']}", r["balance"]] for r in data["receivables"]]
    audit(db, user, "analytics", user.id, "exported", after=data["period"])
    return Response(
        xlsx(rows),
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": 'attachment; filename="crm-analytics.xlsx"'},
    )
