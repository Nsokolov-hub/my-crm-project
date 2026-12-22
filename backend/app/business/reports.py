"""Sales manager report."""

from datetime import date, datetime, timedelta
from decimal import Decimal
from zoneinfo import ZoneInfo

from fastapi import APIRouter
from sqlalchemy import select

from app.commerce.calculator import dec, profitability_metrics
from app.commerce.models import Calculation, CommercialDocument, Execution
from app.core.config import settings
from app.core.db import DB
from app.core.errors import error
from app.core.models import User
from app.core.security import Actor, request_predicate, require_permission
from app.core.service import plain
from app.crm.models import Request as CRMRequest

router = APIRouter(tags=["Платёжный календарь и заказы поставщикам"])


@router.get("/analytics/sales-managers")
def manager_report(db: DB, user: Actor, from_date: date, to_date: date):
    return sales_by_manager(db, user, from_date, to_date)


def sales_by_manager(db, user, from_date: date, to_date: date):
    require_permission(db, user, "analytics.read")
    require_permission(db, user, "finance.profit.read")
    start = datetime.combine(from_date, datetime.min.time(), ZoneInfo(settings.company_timezone))
    end = datetime.combine(
        to_date + timedelta(days=1), datetime.min.time(), ZoneInfo(settings.company_timezone)
    )
    # Reuse each snapshot once and avoid a round trip per confirmed request and position.
    rows = db.execute(
        select(CRMRequest.owner_id, User.name, Execution, CommercialDocument.currency, Calculation)
        .select_from(CRMRequest)
        .join(User, User.id == CRMRequest.owner_id)
        .join(Execution, Execution.request_id == CRMRequest.id)
        .join(CommercialDocument, CommercialDocument.id == Execution.proposal_id)
        .join(Calculation, Calculation.id == CommercialDocument.calculation_id)
        .where(
            Execution.quantity > Execution.cancelled_quantity,
            request_predicate(db, user),
            CRMRequest.is_test.is_(False),
            CRMRequest.sale_confirmed_at >= start,
            CRMRequest.sale_confirmed_at < end,
        )
    )
    totals = {}
    indexes = {}
    for owner_id, name, ex, currency, calc in rows:
        if calc.id not in indexes:
            indexes[calc.id] = {line["line_id"]: line for line in calc.snapshot["lines"]}
        source = indexes[calc.id][ex.line_id]
        ratio = (ex.quantity - ex.cancelled_quantity) / dec(source["quantity"])
        key = (owner_id, currency)
        totals.setdefault(
            key,
            {
                "id": owner_id + currency,
                "manager": name,
                "currency": currency,
                "sales": Decimal(0),
                "sale_net": Decimal(0),
                "cost": Decimal(0),
            },
        )
        row = totals[key]
        row["sales"] += dec(source["total"]) * ratio
        row["sale_net"] += dec(source["net"]) * ratio
        cost = dec(source.get("detail", {}).get("cost", "0")) * ratio
        if calc.snapshot.get("management_currency", currency) != currency:
            rate = next(
                (
                    dec(r.get("management_per_unit", r.get("rate")))
                    for r in calc.snapshot.get("rates", [])
                    if r["currency"] == currency
                ),
                None,
            )
            if not rate:
                error(
                    "REPORT_RATE_REQUIRED", "В старом расчёте отсутствует курс валюты продажи для отчёта"
                )
            cost /= rate
        row["cost"] += cost
    for row in totals.values():
        row["gross_profit"] = row["sale_net"] - row["cost"]
        row.update(profitability_metrics(row["gross_profit"], row["sale_net"], row["cost"]))
    return {
        "items": plain(list(totals.values())),
        "total": len(totals),
        "basis": "Принятые позиции продаж, подтверждённых за период; без НДС и тестовых заявок",
    }
