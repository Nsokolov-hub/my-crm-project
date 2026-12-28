"""Procurement statistics: one demand per requested CRM position, with traceable evidence."""

from collections import Counter, defaultdict
from datetime import date, datetime, time, timedelta, timezone
from decimal import Decimal, InvalidOperation
from statistics import median, pstdev
from typing import Any, Literal
from zoneinfo import ZoneInfo

from pydantic import BaseModel, Field
from sqlalchemy import and_, or_, select
from sqlalchemy.orm import Session

from app.analytics.models import PositionOutcome
from app.commerce.calculator import UNITS
from app.commerce.models import (
    Calculation,
    CalculationProfile,
    CommercialDocument,
    Execution,
    Manufacturer,
    Quote,
)
from app.core.config import settings
from app.core.db import as_utc, utcnow
from app.core.errors import DomainError
from app.core.models import User
from app.core.security import can, request_predicate, require_permission
from app.core.service import plain, prefetch
from app.crm.models import (
    Counterparty,
    Currency,
    Nomenclature,
    Packing,
    ProductGroup,
    QuoteItem,
    QuoteSheet,
    Request,
    RequestItem,
)

METHODOLOGY = "procurement-v1"
REASONS = {
    "budget": "Цена выше бюджета клиента",
    "competitor": "Более выгодное предложение конкурента",
    "delivery": "Слишком большой срок поставки",
    "supplier_no_answer": "Нет ответа поставщика",
    "supplier_unavailable": "Поставщик не может поставить товар",
    "not_found": "Товар не найден",
    "manufacturer": "Не подходит производитель",
    "packing": "Не подходит фасовка",
    "specification": "Не подходят характеристики",
    "documents": "Отсутствует документация",
    "logistics": "Ограничения поставки",
    "client_no_answer": "Нет обратной связи клиента",
    "no_need": "Потребность исчезла",
    "processing": "Затянута обработка",
    "other": "Другая подтверждённая причина",
    "unknown": "Причина не установлена",
}
STATUSES = ("sold", "partial", "lost", "open", "unknown")
MAX_REPORT_POSITIONS = 50_000


class Filters(BaseModel):
    basis: Literal["created", "closed"] = "created"
    by: Literal[
        "group", "substance", "product", "manufacturer", "article", "packing", "supplier", "client", "owner"
    ] = "product"
    group_id: str | None = None
    nomenclature_id: str | None = None
    manufacturer_id: str | None = None
    packing_id: str | None = None
    supplier_id: str | None = None
    client_id: str | None = None
    owner_id: str | None = None
    status: Literal["sold", "partial", "lost", "open", "unknown"] | None = None
    reason: str | None = None
    currency: str | None = None
    high_demand: int = Field(default=5, ge=2, le=10000)
    min_sample: int = Field(default=3, ge=2, le=10000)
    low_conversion: int = Field(default=35, ge=0, le=100)


def bounds(date_from: date, date_to: date) -> tuple[datetime, datetime]:
    if date_to < date_from or (date_to - date_from).days > 366 * 5:
        raise DomainError("REPORT_PERIOD_INVALID", "Укажите период до пяти лет с корректными границами", 422)
    zone = ZoneInfo(settings.company_timezone)
    return (
        datetime.combine(date_from, time.min, zone).astimezone(timezone.utc),
        datetime.combine(date_to + timedelta(days=1), time.min, zone).astimezone(timezone.utc),
    )


def local_day(moment: datetime) -> date:
    return as_utc(moment).astimezone(ZoneInfo(settings.company_timezone)).date()


def decimal_value(value: Any) -> Decimal | None:
    try:
        number = Decimal(str(value))
        return number if number.is_finite() else None
    except (InvalidOperation, ValueError, TypeError):
        return None


def percent(numerator: int | Decimal, denominator: int | Decimal) -> Decimal | None:
    return (Decimal(numerator) * 100 / Decimal(denominator)).quantize(Decimal(".01")) if denominator else None


def accepted_quantity(
    item: RequestItem,
    executions: list[Execution],
    item_packing: Packing | None = None,
    execution_packings: dict[str, Packing] | None = None,
) -> Decimal | None:
    if not item.quantity or not item.unit:
        return None
    result = Decimal(0)
    for ex in executions:
        rest = ex.quantity - ex.cancelled_quantity
        if rest <= 0:
            continue
        offered = (execution_packings or {}).get(ex.id)
        if (
            ex.unit == "pcs"
            and offered
            and item_packing
            and offered.id != item_packing.id
            and item.unit == "pcs"
        ):
            if (
                offered.unit not in UNITS
                or item_packing.unit not in UNITS
                or UNITS[offered.unit][0] != UNITS[item_packing.unit][0]
            ):
                return None
            result += (
                rest
                * offered.value
                * UNITS[offered.unit][1]
                / (item_packing.value * UNITS[item_packing.unit][1])
            )
        elif ex.unit == "pcs" and offered and item.unit != "pcs":
            if (
                offered.unit not in UNITS
                or item.unit not in UNITS
                or UNITS[offered.unit][0] != UNITS[item.unit][0]
            ):
                return None
            result += rest * offered.value * UNITS[offered.unit][1] / UNITS[item.unit][1]
        elif ex.unit == item.unit:
            result += rest
        elif ex.unit in UNITS and item.unit in UNITS and UNITS[ex.unit][0] == UNITS[item.unit][0]:
            result += rest * UNITS[ex.unit][1] / UNITS[item.unit][1]
        else:
            return None
    return result


def position_status(
    item: RequestItem,
    request: Request,
    executions: list[Execution],
    outcome: PositionOutcome | None,
    item_packing: Packing | None = None,
    execution_packings: dict[str, Packing] | None = None,
) -> tuple[str, Decimal | None]:
    confirmed = [execution for execution in executions if execution.procurement_at is not None]
    accepted = accepted_quantity(item, confirmed, item_packing, execution_packings)
    live = any(ex.quantity > ex.cancelled_quantity for ex in confirmed)
    if live:
        if accepted is None or item.quantity is None:
            return "unknown", accepted
        return ("sold" if accepted >= item.quantity else "partial"), accepted
    if outcome and outcome.status == "lost" and outcome.item_revision == item.revision:
        return "lost", accepted
    # An entire request's historical closure is not evidence of why each item was lost.
    if request.closed_at or request.commercial_stage == "closed_lost":
        return "unknown", accepted
    return "open", accepted


def historic_rates(
    profiles: list[CalculationProfile], day: date, currency: str
) -> tuple[Decimal | None, str | None]:
    if currency == "RUB":
        return Decimal(1), "RUB"
    match = next(
        (
            p
            for p in profiles
            if p.effective_from <= day and (p.effective_until is None or day <= p.effective_until)
        ),
        None,
    )
    if match is None or match.definition.get("management_currency") != "RUB":
        return None, None
    for rate in match.definition.get("exchange_rates") or []:
        if rate.get("currency") == currency:
            amount = decimal_value(rate.get("management_per_unit"))
            units = decimal_value(rate.get("quoted_units", "1"))
            if amount and units and amount > 0 and units > 0:
                return amount / units, match.id
    return None, None


def quote_prices(
    db: Session,
    quotes: list[QuoteItem],
    names: dict[str, Nomenclature],
    packs: dict[str, Packing],
    currencies: dict[str, Currency],
    suppliers: dict[str, Counterparty],
    visible: set[str],
    requests: dict[str, Request],
    source_items: dict[str, RequestItem],
) -> list[dict[str, Any]]:
    sheets = prefetch(db, QuoteSheet, (quote.quote_id for quote in quotes))
    profiles = list(
        db.scalars(
            select(CalculationProfile)
            .where(CalculationProfile.status.in_(["published", "archived"]))
            .order_by(CalculationProfile.effective_from.desc(), CalculationProfile.created_at.desc())
        )
    )
    result = []
    for quote in quotes:
        source = source_items[quote.source_request_item_id]
        if source.request_id not in visible:
            continue
        product, packing = names.get(quote.nomenclature_id), packs.get(quote.packing_id)
        currency = currencies.get(quote.currency_id)
        if not product or not packing or not currency:
            continue
        rate, profile_id = historic_rates(profiles, local_day(quote.quoted_at), currency.code)
        base = UNITS.get(packing.unit)
        normal = (
            quote.unit_price * rate / (packing.value * base[1])
            if rate and base and packing.value > 0
            else None
        )
        details = quote.offer_details or {}
        # Distinct known terms must not be put into a single price group.
        terms = {
            key: details.get(key)
            for key in ("tax", "vat", "incoterms", "delivery_terms", "payment_terms", "freight")
        }
        sheet = sheets.get(quote.quote_id)
        terms["extra_freight"] = sheet.extra_freight if sheet else None
        identity = {
            key: details.get(key) or getattr(product, key)
            for key in ("manufacturer", "article", "cas", "purity")
        }
        terms_complete = bool(
            (terms["vat"] is not None or terms["tax"] is not None)
            and (terms["incoterms"] or terms["delivery_terms"])
            and terms["payment_terms"]
        )
        result.append(
            {
                "id": quote.id,
                "request_id": source.request_id,
                "request_number": requests[source.request_id].number,
                "item_id": source.id,
                "product_id": product.id,
                "product": product.name,
                "article": product.article,
                "purity": identity["purity"],
                "product_identity": identity,
                "terms_complete": terms_complete,
                "supplier_id": quote.supplier_id,
                "supplier": suppliers[quote.supplier_id].name if quote.supplier_id in suppliers else "—",
                "packing": packing.display_name,
                "packing_value": packing.value,
                "packing_unit": packing.unit,
                "currency": currency.code,
                "price": quote.unit_price,
                "price_rub": quote.unit_price * rate if rate else None,
                "per_base_unit_rub": normal,
                "base_unit": {"mass": "g", "volume": "l", "count": "pcs"}.get(base[0]) if base else None,
                "rate_profile_id": profile_id,
                "rate_date": local_day(quote.quoted_at),
                "rate": rate,
                "delivery_days": quote.delivery_days,
                "quoted_at": as_utc(quote.quoted_at),
                "terms": terms,
            }
        )
    return result


def financials(
    executions: list[Execution],
    documents: dict[str, CommercialDocument],
    calculations: dict[str, Calculation],
) -> list[dict[str, Any]]:
    result: dict[str, dict[str, Any]] = {}
    for ex in executions:
        rest = ex.quantity - ex.cancelled_quantity
        doc = documents.get(ex.proposal_id)
        if rest <= 0 or not doc or ex.procurement_at is None:
            continue
        row = result.setdefault(
            doc.currency,
            {
                "currency": doc.currency,
                "revenue": Decimal(0),
                "cost": Decimal(0),
                "revenue_complete": True,
                "cost_complete": True,
            },
        )
        revenue = decimal_value(ex.snapshot.get("net"))
        if revenue is None:
            row["revenue_complete"] = False
        else:
            row["revenue"] += revenue * rest / ex.quantity
        calc = calculations.get(doc.calculation_id)
        original = (
            next((line for line in calc.snapshot.get("lines", []) if line.get("line_id") == ex.line_id), None)
            if calc
            else None
        )
        cost = decimal_value((original or {}).get("detail", {}).get("cost"))
        quantity = decimal_value((original or {}).get("quantity"))
        if calc and cost is not None and quantity and quantity > 0:
            # Cost uses the immutable calculation profile on the accepted proposal, as in the manager report.
            if calc.snapshot.get("management_currency", doc.currency) != doc.currency:
                rate = next(
                    (
                        decimal_value(r.get("management_per_unit", r.get("rate")))
                        for r in calc.snapshot.get("rates", [])
                        if r.get("currency") == doc.currency
                    ),
                    None,
                )
                cost = cost / rate if rate and rate > 0 else None
            if cost is not None:
                row["cost"] += cost * rest / quantity
                continue
        row["cost_complete"] = False
    for row in result.values():
        if not row["revenue_complete"]:
            row["revenue"] = None
        if not row["cost_complete"]:
            row["cost"] = None
        row["profit"] = (
            row["revenue"] - row["cost"] if row["revenue"] is not None and row["cost"] is not None else None
        )
        row["margin"] = (
            percent(row["profit"], row["revenue"])
            if row["profit"] is not None and row["revenue"] is not None
            else None
        )
    return list(result.values())


def summarize(rows: list[dict[str, Any]]) -> dict[str, Any]:
    counts = Counter(row["status"] for row in rows)
    times = [row["processing_hours"] for row in rows if row["processing_hours"] is not None]
    money: dict[str, dict[str, Any]] = {}
    for row in rows:
        for entry in row["financials"]:
            total = money.setdefault(
                entry["currency"],
                {"currency": entry["currency"], "revenue": Decimal(0), "profit": Decimal(0)},
            )
            for field in ("revenue", "profit"):
                total[field] = (
                    total[field] + entry[field]
                    if total[field] is not None and entry[field] is not None
                    else None
                )
    for total in money.values():
        total["margin"] = (
            percent(total["profit"], total["revenue"])
            if total["profit"] is not None and total["revenue"] is not None
            else None
        )
    return {
        "positions": len(rows),
        "requests": len({row["request_id"] for row in rows}),
        "clients": len({row["client_id"] for row in rows}),
        "products": len({row["product_id"] for row in rows if row["product_id"]}),
        "offered": sum(row["offered"] for row in rows),
        **{status: counts[status] for status in STATUSES},
        "conversion_closed": percent(counts["sold"], counts["sold"] + counts["lost"]),
        "conversion_all": percent(counts["sold"], len(rows)),
        "known_loss_percent": percent(
            sum(row["status"] == "lost" and row["reason"] not in (None, "unknown") for row in rows),
            counts["lost"],
        ),
        "mean_processing_hours": sum(times) / len(times) if times else None,
        "financials": list(money.values()),
        "financial_visible_positions": sum(row["financial_access"] for row in rows),
    }


def group_rows(rows: list[dict[str, Any]], by: str, filters: Filters) -> list[dict[str, Any]]:
    groups: dict[str, list[dict[str, Any]]] = defaultdict(list)
    labels: dict[str, str] = {}
    for row in rows:
        keys = row["dimensions"][by] if by == "supplier" else [row["dimensions"][by]]
        for key, label in keys or [("unknown", "Не определено")]:
            groups[key].append(row)
            labels[key] = label
    result = []
    for key, group in groups.items():
        metrics = summarize(group)
        # Demand attributed to several bidders is intentionally overlapping; money is not attributable to every bidder.
        if by == "supplier":
            metrics["financials"] = []
        closed = metrics["sold"] + metrics["lost"]
        warning = None
        if closed < filters.min_sample:
            warning = "Малая выборка завершённых потребностей"
        elif (
            metrics["positions"] >= filters.high_demand
            and metrics["conversion_closed"] < filters.low_conversion
        ):
            warning = "Высокий спрос и низкая конверсия"
        result.append(
            {
                "id": key,
                "name": labels[key],
                **metrics,
                "warning": warning,
                "item_ids": [r["id"] for r in group],
            }
        )
    return sorted(result, key=lambda group: (-group["positions"], group["name"].casefold()))


def abc_xyz(groups: list[dict[str, Any]], rows: list[dict[str, Any]], date_from: date, date_to: date) -> None:
    months = []
    cursor = date_from.replace(day=1)
    while cursor <= date_to:
        months.append(cursor.strftime("%Y-%m"))
        cursor = (cursor.replace(day=28) + timedelta(days=4)).replace(day=1)
    by_id = {row["id"]: row for row in rows}
    for group in groups:
        counts = Counter(by_id[item_id]["created"][:7] for item_id in group["item_ids"])
        values = [counts[month] for month in months]
        mean = sum(values) / len(values) if values else 0
        cv = pstdev(values) / mean if len(values) >= 3 and mean else None
        group["xyz"] = None if cv is None else ("X" if cv <= 0.1 else "Y" if cv <= 0.25 else "Z")
        group["demand_cv"] = cv
        group["abc"] = {}
    for field in ("positions", "sold"):
        total = sum(group[field] for group in groups)
        passed = 0
        for group in sorted(groups, key=lambda r: -r[field]):
            group["abc"][field] = (
                ("A" if passed / total < 0.8 else "B" if passed / total < 0.95 else "C")
                if total and group[field]
                else None
            )
            passed += group[field]
    # Currency rankings remain separate. No artificial currency conversion or negative-profit ABC.
    currencies = {entry["currency"] for group in groups for entry in group["financials"]}
    for currency in currencies:
        for field in ("revenue", "profit"):
            valued = [
                (g, next((v[field] for v in g["financials"] if v["currency"] == currency), None))
                for g in groups
            ]
            eligible = [(g, value) for g, value in valued if value is not None and value > 0]
            total_value = sum(value for _, value in eligible)
            previous = Decimal(0)
            for group, value in sorted(eligible, key=lambda pair: -pair[1]):
                group["abc"][f"{field}:{currency}"] = (
                    "A"
                    if previous / total_value < Decimal(".8")
                    else "B"
                    if previous / total_value < Decimal(".95")
                    else "C"
                )
                previous += value


def price_ranges(prices: list[dict[str, Any]]) -> list[dict[str, Any]]:
    groups: dict[tuple[Any, ...], list[dict[str, Any]]] = defaultdict(list)
    for quote in prices:
        if quote["per_base_unit_rub"] is not None:
            groups[
                (
                    quote["product_id"],
                    quote["base_unit"],
                    tuple(str(v) for v in quote["product_identity"].values()),
                    tuple(str(v) for v in quote["terms"].values()),
                )
            ].append(quote)
    result = []
    for offers in groups.values():
        values = [row["per_base_unit_rub"] for row in offers]
        best = min(offers, key=lambda row: row["per_base_unit_rub"])
        latest = max(offers, key=lambda row: row["quoted_at"])
        result.append(
            {
                "product": best["product"],
                "product_id": best["product_id"],
                "base_unit": best["base_unit"],
                "terms": best["terms"],
                "min": min(values),
                "max": max(values),
                "mean": sum(values) / len(values),
                "median": median(values),
                "latest": latest["per_base_unit_rub"],
                "best_supplier": best["supplier"] if best["terms_complete"] else None,
                "comparison_quality": "Условия указаны"
                if best["terms_complete"]
                else "Предварительное сравнение: неполные коммерческие условия",
                "offers": len(offers),
                "supplier_count": len({row["supplier_id"] for row in offers}),
                "quote_ids": [row["id"] for row in offers],
            }
        )
    return sorted(result, key=lambda row: (-row["offers"], row["product"]))


def procurement_rows(
    db: Session, user: User, date_from: date, date_to: date, filters: Filters
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], dict[str, list[str]]]:
    start, finish = bounds(date_from, date_to)
    visibility = [
        request_predicate(db, user),
        request_predicate(db, user, "analytics.read"),
        request_predicate(db, user, "analytics.reports"),
        Request.archived.is_(False),
        Request.is_test.is_(False),
        RequestItem.archived.is_(False),
        RequestItem.quote_only.is_(False),
    ]
    stmt = (
        select(RequestItem, Request, PositionOutcome)
        .join(Request, Request.id == RequestItem.request_id)
        .outerjoin(
            PositionOutcome,
            and_(
                PositionOutcome.item_id == RequestItem.id,
                PositionOutcome.item_revision == RequestItem.revision,
            ),
        )
    )
    if filters.basis == "closed":
        visibility.append(
            or_(
                and_(Request.closed_at >= start, Request.closed_at < finish),
                and_(
                    PositionOutcome.status == "lost",
                    PositionOutcome.decided_at >= start,
                    PositionOutcome.decided_at < finish,
                ),
            )
        )
    else:
        visibility.extend([Request.created_at >= start, Request.created_at < finish])
    if filters.client_id:
        visibility.append(Request.client_id == filters.client_id)
    if filters.owner_id:
        visibility.append(Request.owner_id == filters.owner_id)
    if filters.nomenclature_id:
        visibility.append(RequestItem.nomenclature_id == filters.nomenclature_id)
    if filters.packing_id:
        visibility.append(RequestItem.packing_id == filters.packing_id)
    joined = list(
        db.execute(
            stmt.where(*visibility)
            .order_by(Request.created_at, RequestItem.created_at, RequestItem.id)
            .limit(MAX_REPORT_POSITIONS + 1)
        )
    )
    if len(joined) > MAX_REPORT_POSITIONS:
        raise DomainError(
            "REPORT_TOO_LARGE", "В периоде более 50 000 потребностей. Выберите меньший период.", 422
        )
    items = {item.id: item for item, _, _ in joined}
    requests = {req.id: req for _, req, _ in joined}
    ids = list(items)
    if not ids:
        return (
            [],
            [],
            {
                "requests.read": [],
                "analytics.read": [],
                "analytics.reports": [],
                "finance.purchase.read": [],
                "finance.profit.read": [],
            },
        )
    prices_visible = set(
        db.scalars(
            select(Request.id).where(
                Request.id.in_(requests), request_predicate(db, user, "finance.purchase.read")
            )
        )
    )
    profit_visible = set(
        db.scalars(
            select(Request.id).where(
                Request.id.in_(requests), request_predicate(db, user, "finance.profit.read")
            )
        )
    )
    executions: dict[str, list[Execution]] = defaultdict(list)
    for execution in db.scalars(select(Execution).where(Execution.item_id.in_(ids))):
        executions[execution.item_id].append(execution)
    docs = prefetch(
        db, CommercialDocument, (ex.proposal_id for values in executions.values() for ex in values)
    )
    calculations = prefetch(db, Calculation, (doc.calculation_id for doc in docs.values()))
    offered: set[str] = set()
    for proposal in db.scalars(
        select(CommercialDocument).where(
            CommercialDocument.request_id.in_(requests),
            CommercialDocument.kind == "proposal",
            CommercialDocument.status != "cancelled",
        )
    ):
        offered.update(
            line["item_id"] for line in proposal.snapshot.get("lines", []) if line.get("item_id") in items
        )
    quotes = list(
        db.scalars(
            select(QuoteItem)
            .join(QuoteSheet, QuoteSheet.id == QuoteItem.quote_id)
            .where(
                QuoteItem.source_request_item_id.in_(ids),
                QuoteItem.archived.is_(False),
                QuoteSheet.archived.is_(False),
            )
        )
    )
    quoted: dict[str, list[QuoteItem]] = defaultdict(list)
    for quote in quotes:
        quoted[quote.source_request_item_id].append(quote)
    legacy = prefetch(db, Quote, (ex.quote_id for values in executions.values() for ex in values))
    purchased = prefetch(db, QuoteItem, (ex.quote_item_id for values in executions.values() for ex in values))
    names = prefetch(
        db,
        Nomenclature,
        [*(item.nomenclature_id for item in items.values()), *(quote.nomenclature_id for quote in quotes)],
    )
    groups = prefetch(
        db,
        ProductGroup,
        [*(item.product_group_id for item in items.values()), *(n.product_group_id for n in names.values())],
    )
    makers = prefetch(db, Manufacturer, (n.manufacturer_id for n in names.values()))
    packs = prefetch(
        db,
        Packing,
        [
            *(item.packing_id for item in items.values()),
            *(quote.packing_id for quote in quotes),
            *(quote.packing_id for quote in purchased.values()),
        ],
    )
    execution_packs = {
        ex.id: packs[purchased_quote.packing_id]
        for values in executions.values()
        for ex in values
        if (purchased_quote := purchased.get(ex.quote_item_id or "")) and purchased_quote.packing_id in packs
    }
    currencies = prefetch(db, Currency, (quote.currency_id for quote in quotes))
    from app.business.models import SupplierMail, SupplierOrder, SupplierOrderLine
    from app.business.supplier_stats import Responses

    order_lines: dict[str, list[tuple[SupplierOrderLine, SupplierOrder]]] = defaultdict(list)
    execution_ids = select(Execution.id).where(Execution.item_id.in_(ids))
    for line, order in db.execute(
        select(SupplierOrderLine, SupplierOrder)
        .join(SupplierOrder, SupplierOrder.id == SupplierOrderLine.order_id)
        .where(SupplierOrderLine.execution_id.in_(execution_ids))
    ):
        order_lines[line.execution_id].append((line, order))
    mails = list(
        db.scalars(
            select(SupplierMail).where(
                SupplierMail.request_id.in_(requests),
                SupplierMail.kind == "rfq",
                SupplierMail.sent_at >= start,
                SupplierMail.sent_at < finish,
            )
        )
    )
    responses = Responses(db, mails)
    responses_by_item: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for (supplier_id, item_id), pair in responses.pairs.items():
        responses_by_item[item_id].append(
            {
                "supplier_id": supplier_id,
                "request_id": pair.request_id,
                "status": responses.status(pair),
                "answer_hours": responses.answer_hours((supplier_id, pair.request_id)),
            }
        )
    people = prefetch(
        db,
        Counterparty,
        [
            *(r.client_id for r in requests.values()),
            *(i.supplier_id for i in items.values()),
            *(q.supplier_id for q in quotes),
            *(q.supplier_id for q in legacy.values()),
            *(q.supplier_id for q in purchased.values()),
            *(sid for sid, _ in responses.pairs),
            *(order.supplier_id for values in order_lines.values() for _, order in values),
        ],
    )
    owners = prefetch(db, User, (r.owner_id for r in requests.values()))
    prices = quote_prices(db, quotes, names, packs, currencies, people, prices_visible, requests, items)
    rows = []
    for item, request, outcome in joined:
        name = names.get(item.nomenclature_id or "")
        group_id = item.product_group_id or (name.product_group_id if name else None)
        group = groups.get(group_id or "")
        maker = makers.get(name.manufacturer_id or "") if name else None
        pack = packs.get(item.packing_id or "")
        cas_conflict = bool(name and name.cas and item.cas and name.cas.strip() != item.cas.strip())
        cas = None if cas_conflict else (name.cas if name else None) or item.cas
        article = (name.article if name else None) or item.article
        status, accepted = position_status(item, request, executions[item.id], outcome, pack, execution_packs)
        agreed = accepted_quantity(item, executions[item.id], pack, execution_packs)
        confirmed = bool(outcome and outcome.status == "lost" and status in ("lost", "partial", "unknown"))
        reason = outcome.primary_reason if outcome and confirmed else None
        supplier_ids = {q.supplier_id for q in quoted[item.id]}
        accepted_supplier_ids = {
            q.supplier_id
            for ex in executions[item.id]
            if ex.quantity > ex.cancelled_quantity
            if (q := (purchased.get(ex.quote_item_id or "") or legacy.get(ex.quote_id or "")))
        }
        ordered_ids = {
            order.supplier_id
            for ex in executions[item.id]
            for line, order in order_lines[ex.id]
            if line.status != "cancelled"
        }
        purchased_ids = {
            order.supplier_id
            for ex in executions[item.id]
            for line, order in order_lines[ex.id]
            if line.status == "delivered"
        }
        cancelled_orders = {
            order.id: order.supplier_id
            for ex in executions[item.id]
            for line, order in order_lines[ex.id]
            if line.status == "cancelled"
        }
        supplier_ids.update(
            accepted_supplier_ids | ordered_ids | purchased_ids | set(cancelled_orders.values())
        )
        supplier_ids.update(row["supplier_id"] for row in responses_by_item[item.id])
        if item.supplier_id:
            supplier_ids.add(item.supplier_id)
        if (
            filters.group_id
            and filters.group_id != group_id
            or filters.manufacturer_id
            and (not maker or filters.manufacturer_id != maker.id)
        ):
            continue
        if (
            filters.supplier_id
            and filters.supplier_id not in supplier_ids
            or filters.status
            and filters.status != status
            or filters.reason
            and filters.reason != (reason or "unknown")
        ):
            continue
        money = financials(executions[item.id], docs, calculations) if request.id in profit_visible else []
        if filters.currency:
            matching_currency = any(m["currency"] == filters.currency for m in money) or any(
                q.currency_id in currencies and currencies[q.currency_id].code == filters.currency
                for q in quoted[item.id]
                if request.id in prices_visible
            )
            if not matching_currency:
                continue
            money = [m for m in money if m["currency"] == filters.currency]
        outcome_date = outcome.decided_at if confirmed and outcome else None
        event_at = (
            outcome_date
            or request.closed_at
            or (
                max(
                    (
                        as_utc(ex.procurement_at)
                        for ex in executions[item.id]
                        if ex.quantity > ex.cancelled_quantity and ex.procurement_at
                    ),
                    default=None,
                )
                if status == "sold"
                else None
            )
        )
        processing = (
            max(0, (as_utc(event_at) - as_utc(request.created_at)).total_seconds() / 3600)
            if event_at
            else None
        )
        if filters.basis == "closed" and event_at and not start <= as_utc(event_at) < finish:
            # An explicitly closed position belongs to its own closure date, even if the parent closed later.
            continue
        label = name.name if name else item.description
        # A raw description or CAS alone is insufficient to identify a specific commercial product.
        product_key = name.id if name else f"unidentified:{item.id}"
        dimensions = {
            "group": [group.id, group.name] if group else ["unknown", "Без товарной группы"],
            "substance": [cas, cas] if cas else [product_key, label],
            "product": [product_key, label],
            "manufacturer": [maker.id, maker.name] if maker else ["unknown", "Производитель не определён"],
            "article": [f"{product_key}:{article}", f"{label} · {article}"]
            if article
            else [product_key, label],
            "packing": [pack.id, f"{label} · {pack.display_name}"]
            if pack
            else [product_key, f"{label} · фасовка не указана"],
            "supplier": [[sid, people[sid].name] for sid in sorted(supplier_ids) if sid in people],
            "client": [request.client_id, people[request.client_id].name],
            "owner": [request.owner_id, owners[request.owner_id].name],
        }
        rows.append(
            {
                "id": item.id,
                "request_id": request.id,
                "request_number": request.number,
                "client_id": request.client_id,
                "created": local_day(request.created_at).isoformat(),
                "closed": local_day(event_at).isoformat() if event_at else None,
                "product_id": name.id if name else None,
                "product": label,
                "cas": cas,
                "article": article,
                "quantity": item.quantity,
                "unit": item.unit,
                "accepted_quantity": agreed,
                "confirmed_quantity": accepted,
                "status": status,
                "cas_conflict": cas_conflict,
                "reason": reason,
                "reason_label": REASONS.get(reason or "", "Причина не установлена")
                if status in ("lost", "partial")
                else None,
                "reason_confirmed": confirmed,
                "reason_comment": outcome.comment if confirmed and outcome else None,
                "additional_reasons": outcome.additional_reasons if confirmed and outcome else [],
                "outcome_author_id": outcome.author_id if confirmed and outcome else None,
                "offered": item.id in offered,
                "supplier_offers": len(quoted[item.id]),
                "supplier_ids": sorted(supplier_ids),
                "supplier_responses": responses_by_item[item.id],
                "supplier_offer_counts": dict(Counter(q.supplier_id for q in quoted[item.id])),
                "supplier_delivery_days": [
                    {"supplier_id": q.supplier_id, "days": q.delivery_days}
                    for q in quoted[item.id]
                    if q.delivery_days is not None
                ],
                "purchased_supplier_ids": sorted(purchased_ids),
                "accepted_supplier_ids": sorted(accepted_supplier_ids),
                "ordered_supplier_ids": sorted(ordered_ids),
                "cancelled_orders": cancelled_orders,
                "financials": money,
                "financial_access": request.id in profit_visible,
                "processing_hours": processing,
                "dimensions": dimensions,
            }
        )
    for row in rows:
        row["hypotheses"] = []
        if row["status"] in ("lost", "partial", "unknown") and row["reason"] in (None, "unknown"):
            asked = row["supplier_responses"]
            if (
                asked
                and all(answer["status"] == "waiting" for answer in asked)
                and not row["supplier_offers"]
            ):
                row["hypotheses"].append(
                    {
                        "reason": "supplier_no_answer",
                        "confidence": "гипотеза",
                        "evidence": "По учтённым запросам цен нет ответов и зарегистрированных квот; причина отказа клиента не подтверждена.",
                    }
                )
            elif (
                asked
                and all(answer["status"] == "declined" for answer in asked)
                and not row["supplier_offers"]
            ):
                row["hypotheses"].append(
                    {
                        "reason": "supplier_unavailable",
                        "confidence": "гипотеза",
                        "evidence": "По учтённым ответам поставщиков цены на позицию отсутствуют; причина отказа клиента требует проверки.",
                    }
                )
    row_ids = {row["id"] for row in rows}
    prices = [
        q
        for q in prices
        if q["item_id"] in row_ids
        and (not filters.supplier_id or q["supplier_id"] == filters.supplier_id)
        and (not filters.currency or q["currency"] == filters.currency)
    ]
    request_ids = sorted({row["request_id"] for row in rows})
    access = {
        "requests.read": request_ids,
        "analytics.read": request_ids,
        "analytics.reports": request_ids,
        "finance.purchase.read": sorted({q["request_id"] for q in prices}),
        "finance.profit.read": sorted({row["request_id"] for row in rows if row["financials"]}),
    }
    return rows, prices, access


def recommendations(groups: list[dict[str, Any]]) -> list[dict[str, Any]]:
    result = []
    for group in groups:
        if group["warning"] != "Высокий спрос и низкая конверсия":
            continue
        result.append(
            {
                "title": f"Проверить условия закупки: {group['name']}",
                "evidence": f"Потребностей {group['positions']}; продаж {group['sold']}; отказов {group['lost']}; конверсия {group['conversion_closed']}%",
                "action": "Уточнить причины отказов, запросить актуальные цены и условия у альтернативных поставщиков.",
                "confidence": "Правило по подтверждённым результатам; конкретная причина требует проверки",
                "item_ids": group["item_ids"],
            }
        )
    return result


def nomenclature_report(
    db: Session,
    user: User,
    date_from: date,
    date_to: date,
    filters: Filters | None = None,
    *,
    compare: bool = True,
) -> dict[str, Any]:
    require_permission(db, user, "analytics.read")
    require_permission(db, user, "analytics.reports")
    filters = filters or Filters()
    if filters.currency and not (
        can(db, user, "finance.purchase.read") or can(db, user, "finance.profit.read")
    ):
        raise DomainError("FORBIDDEN", "Для анализа валют требуется право на финансовые данные", 403)
    rows, prices, access = procurement_rows(db, user, date_from, date_to, filters)
    groups = group_rows(rows, filters.by, filters)
    if filters.by != "supplier":
        abc_xyz(groups, rows, date_from, date_to)
    products = group_rows(rows, "product", filters)
    reasons = defaultdict(list)
    for row in rows:
        if row["status"] in ("lost", "partial"):
            reasons[row["reason"] or "unknown"].append(row["id"])
    monthly = defaultdict(list)
    for row in rows:
        month = (row["closed"] if filters.basis == "closed" else row["created"]) or row["created"]
        monthly[month[:7]].append(row)
    summary = summarize(rows)
    previous = None
    if compare:
        previous_end = date_from - timedelta(days=1)
        previous_start = previous_end - (date_to - date_from)
        if (
            date_from.day == 1
            and date_from.month == date_to.month
            and date_from.year == date_to.year
            and (date_to + timedelta(days=1)).day == 1
        ):
            # Calendar-month report compares with the preceding calendar month.
            previous_start = previous_end.replace(day=1)
        previous_rows, _, previous_access = procurement_rows(db, user, previous_start, previous_end, filters)
        previous = {"from": previous_start, "to": previous_end, **summarize(previous_rows)}
        for permission, values in previous_access.items():
            access[permission] = sorted(set(access[permission]) | set(values))
    suppliers = group_rows(rows, "supplier", filters)
    by_item_id = {row["id"]: row for row in rows}
    for supplier in suppliers:
        sid = supplier["id"]
        related = [by_item_id[item_id] for item_id in supplier["item_ids"]]
        supplier["purchased_positions"] = sum(sid in row["purchased_supplier_ids"] for row in related)
        supplier["accepted_positions"] = sum(sid in row["accepted_supplier_ids"] for row in related)
        supplier["ordered_positions"] = sum(sid in row["ordered_supplier_ids"] for row in related)
        supplier["cancelled_orders"] = len(
            {
                order
                for row in related
                for order, supplier_id in row["cancelled_orders"].items()
                if supplier_id == sid
            }
        )
        supplier["quote_count"] = sum(row["supplier_offer_counts"].get(sid, 0) for row in related)
        days = [
            q["days"] for row in related for q in row["supplier_delivery_days"] if q["supplier_id"] == sid
        ]
        answers = [r for row in related for r in row["supplier_responses"] if r["supplier_id"] == sid]
        answered = {r["request_id"]: r["answer_hours"] for r in answers if r["answer_hours"] is not None}
        sent = {r["request_id"] for r in answers}
        supplier["rfqs"] = len(sent)
        supplier["rfqs_unanswered"] = len(sent) - len(answered)
        supplier["unanswered_percent"] = percent(len(sent) - len(answered), len(sent))
        times = list(answered.values())
        supplier["mean_response_hours"] = sum(times) / len(times) if times else None
        supplier["median_response_hours"] = median(times) if times else None
        supplier["median_offer_days"] = median(days) if days else None
    return plain(
        {
            "methodology": METHODOLOGY,
            "date_from": date_from,
            "date_to": date_to,
            "generated_at": utcnow(),
            "timezone": settings.company_timezone,
            "filters": filters.model_dump(),
            "summary": summary,
            "previous": previous,
            "groups": groups,
            "suppliers": suppliers,
            "rows": rows,
            "trends": [{"month": month, **summarize(values)} for month, values in sorted(monthly.items())],
            "reasons": [
                {"id": key, "name": REASONS.get(key, key), "count": len(values), "item_ids": values}
                for key, values in sorted(reasons.items(), key=lambda pair: -len(pair[1]))
            ],
            "prices": prices,
            "price_ranges": price_ranges(prices),
            "recommendations": recommendations(products),
            "quality": {
                "unidentified": sum(not row["product_id"] for row in rows),
                "cas_conflicts": sum(row["cas_conflict"] for row in rows),
                "unknown_result": summary["unknown"],
                "unknown_loss_reason": sum(
                    row["status"] in ("lost", "unknown") and row["reason"] in (None, "unknown")
                    for row in rows
                ),
                "unknown_cost": sum(
                    row["financial_access"] and any(m["cost"] is None for m in row["financials"])
                    for row in rows
                ),
                "uncomparable_price": sum(
                    p["per_base_unit_rub"] is None or not p["terms_complete"] for p in prices
                ),
            },
            "basis": "Потребность — товарная позиция исходной заявки. Продажа — действующая позиция, переданная в закупку после подтверждения руководителем (procurement_at); оплаченные и отгруженные количества не подменяют этот факт. Неполное подтверждённое количество учитывается отдельно. Конверсия завершённых = полные продажи / (полные продажи + подтверждённые отказы). Текущий результат потребностей периода; без тестовых и архивных записей. Финансовые суммы только по заявкам, доступным для просмотра прибыли. Потребность может быть связана с несколькими поставщиками, поэтому их строки не суммируются; закуплено — доставленные строки заказов поставщикам. Цена нормализована только для одного товара и сопоставимой единицы по историческому профилю на дату квоты. Неполные сведения о налогах и условиях могут ограничивать сравнение.",
            "_access": access,
        }
    )
