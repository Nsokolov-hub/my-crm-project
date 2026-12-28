"""Routes and retained reports for item-level procurement analytics."""

import io
from datetime import date, datetime, timedelta
from typing import Annotated, Literal
from xml.sax.saxutils import escape
from zipfile import ZIP_DEFLATED, ZipFile
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, Header
from fastapi.responses import Response
from openpyxl import Workbook
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.analytics.models import PositionOutcome, ProcurementReport
from app.analytics.nomenclature import (
    METHODOLOGY,
    REASONS,
    Filters,
    accepted_quantity,
    nomenclature_report,
    position_status,
)
from app.commerce.models import Execution
from app.core.config import settings
from app.core.db import DB, utcnow
from app.core.errors import DomainError
from app.core.models import OutboxEvent, User
from app.core.security import (
    Actor,
    can,
    check_request,
    request_predicate,
    require_permission,
    users_with_permission,
)
from app.core.service import advisory, audit, replayable, serialize
from app.crm.models import Packing, QuoteItem, Request, RequestItem

router = APIRouter(tags=["Аналитика номенклатуры"])


class Decision(BaseModel):
    status: Literal["lost", "open"]
    primary_reason: str | None = None
    additional_reasons: list[str] = Field(default_factory=list, max_length=15)
    comment: str = Field(default="", max_length=4000)
    version: int = Field(default=0, ge=0)


def current_outcome(db: Session, item: RequestItem) -> PositionOutcome | None:
    return db.scalar(select(PositionOutcome).where(PositionOutcome.item_id == item.id))


def visible_item(db: Session, user: User, item_id: str, permission: str) -> RequestItem:
    item = db.get(RequestItem, item_id)
    if not item or item.archived or item.quote_only:
        raise DomainError("NOT_FOUND", "Товарная потребность недоступна", 404)
    check_request(db, user, item.request_id)
    if permission != "requests.read":
        check_request(db, user, item.request_id, permission)
    return item


@router.get("/request-items/{item_id}/outcome")
def get_outcome(item_id: str, db: DB, user: Actor):
    item = visible_item(db, user, item_id, "requests.read")
    outcome = current_outcome(db, item)
    return {
        "decision": serialize(outcome) if outcome else None,
        "reasons": REASONS,
        "outdated": bool(outcome and outcome.item_revision != item.revision),
    }


@router.put("/request-items/{item_id}/outcome")
def set_outcome(item_id: str, body: Decision, db: DB, user: Actor):
    item = visible_item(db, user, item_id, "requests.write")
    advisory(db, f"request-commerce:{item.request_id}")
    advisory(db, f"position-outcome:{item.id}")
    db.refresh(item)
    outcome = current_outcome(db, item)
    if body.version != (outcome.version if outcome else 0):
        raise DomainError("VERSION_CONFLICT", "Решение по позиции уже изменено. Обновите данные.", 409)
    if body.status == "lost":
        if body.primary_reason not in REASONS or any(
            reason not in REASONS for reason in body.additional_reasons
        ):
            raise DomainError("LOSS_REASON_INVALID", "Укажите причину отказа из справочника", 422)
        if (
            body.primary_reason == "unknown"
            and body.additional_reasons
            or "unknown" in body.additional_reasons
        ):
            raise DomainError(
                "LOSS_REASON_INVALID",
                "Неустановленная причина не совмещается с подтверждёнными причинами",
                422,
            )
        if body.primary_reason == "other" and not body.comment.strip():
            raise DomainError("COMMENT_REQUIRED", "Поясните причину отказа", 422)
        executions = list(db.scalars(select(Execution).where(Execution.item_id == item.id)))
        request = check_request(db, user, item.request_id, "requests.write")
        item_packing = db.get(Packing, item.packing_id) if item.packing_id else None
        execution_packings = {}
        for execution in executions:
            quote = db.get(QuoteItem, execution.quote_item_id) if execution.quote_item_id else None
            packing = db.get(Packing, quote.packing_id) if quote else None
            if packing:
                execution_packings[execution.id] = packing
        status, _ = position_status(item, request, executions, None, item_packing, execution_packings)
        agreed = accepted_quantity(item, executions, item_packing, execution_packings)
        if status == "sold" or (agreed is not None and item.quantity is not None and agreed >= item.quantity):
            raise DomainError("SOLD_POSITION", "Сначала согласуйте отмену полного принятого состава", 409)
    before = serialize(outcome) if outcome else None
    if not outcome:
        outcome = PositionOutcome(item_id=item.id, version=1)
        db.add(outcome)
    else:
        outcome.version += 1
    outcome.item_revision = item.revision
    outcome.status = body.status
    outcome.primary_reason = body.primary_reason if body.status == "lost" else None
    outcome.additional_reasons = (
        list(dict.fromkeys(r for r in body.additional_reasons if r != body.primary_reason))
        if body.status == "lost"
        else []
    )
    outcome.comment = body.comment.strip()
    outcome.author_id = user.id
    outcome.decided_at = utcnow()
    db.flush()
    audit(db, user, "request_item", item.id, "outcome_changed", before, serialize(outcome))
    return {"decision": serialize(outcome), "reasons": REASONS, "outdated": False}


@router.get("/analytics/nomenclature")
def dashboard(db: DB, user: Actor, date_from: date, date_to: date, filters: Annotated[Filters, Depends()]):
    result = nomenclature_report(db, user, date_from, date_to, filters)
    result.pop("_access")
    return result


class ReportInput(BaseModel):
    date_from: date
    date_to: date
    filters: Filters = Field(default_factory=Filters)


def save_report(
    db: Session, user: User, body: ReportInput, schedule_key: str | None = None
) -> ProcurementReport:
    require_permission(db, user, "analytics.read")
    require_permission(db, user, "analytics.reports")
    if schedule_key:
        advisory(db, f"analytics-report:{user.id}:{schedule_key}")
        existing = db.scalar(
            select(ProcurementReport).where(
                ProcurementReport.owner_id == user.id, ProcurementReport.schedule_key == schedule_key
            )
        )
        if existing:
            return existing
    data = nomenclature_report(db, user, body.date_from, body.date_to, body.filters)
    access = data.pop("_access")
    report = ProcurementReport(
        owner_id=user.id,
        date_from=body.date_from,
        date_to=body.date_to,
        methodology=METHODOLOGY,
        filters=body.filters.model_dump(),
        schedule_key=schedule_key,
        snapshot=data,
        access=access,
    )
    db.add(report)
    db.flush()
    audit(
        db,
        user,
        "analytics_report",
        report.id,
        "generated",
        after={
            "date_from": body.date_from,
            "date_to": body.date_to,
            "filters": report.filters,
            "scheduled": bool(schedule_key),
        },
    )
    return report


def metadata(report: ProcurementReport):
    return {
        "id": report.id,
        "date_from": report.date_from,
        "date_to": report.date_to,
        "generated_at": report.created_at,
        "methodology": report.methodology,
        "filters": report.filters,
        "scheduled": bool(report.schedule_key),
    }


def check_report(db: Session, user: User, report_id: str) -> ProcurementReport:
    require_permission(db, user, "analytics.read")
    require_permission(db, user, "analytics.reports")
    report = db.scalar(
        select(ProcurementReport).where(
            ProcurementReport.id == report_id, ProcurementReport.owner_id == user.id
        )
    )
    if not report:
        raise DomainError("NOT_FOUND", "Отчёт не найден или недоступен", 404)
    # Aggregates cannot be safely redacted after generation. Recheck all contributing requests at read time.
    for permission, ids in report.access.items():
        for offset in range(0, len(ids), 5000):
            chunk = ids[offset : offset + 5000]
            visible = set(
                db.scalars(
                    select(Request.id).where(Request.id.in_(chunk), request_predicate(db, user, permission))
                )
            )
            if len(visible) != len(chunk):
                raise DomainError(
                    "REPORT_ACCESS_CHANGED", "Права доступа изменились. Сформируйте новый отчёт.", 403
                )
    return report


@router.get("/analytics/procurement-reports")
def list_reports(db: DB, user: Actor):
    require_permission(db, user, "analytics.read")
    require_permission(db, user, "analytics.reports")
    reports = db.scalars(
        select(ProcurementReport)
        .where(ProcurementReport.owner_id == user.id)
        .order_by(ProcurementReport.created_at.desc())
        .limit(100)
    )
    return {"items": [metadata(report) for report in reports]}


@router.post("/analytics/procurement-reports")
def create_report(db: DB, user: Actor, body: ReportInput, idempotency_key: str | None = Header(default=None)):
    return replayable(
        db,
        user,
        idempotency_key,
        "analytics.procurement_report",
        body.model_dump(mode="json"),
        lambda: metadata(save_report(db, user, body)),
    )


@router.get("/analytics/procurement-reports/{report_id}")
def read_report(report_id: str, db: DB, user: Actor):
    return check_report(db, user, report_id).snapshot


METRICS = {
    "positions": "Потребности",
    "requests": "Заявки",
    "clients": "Клиенты",
    "products": "Товары",
    "offered": "Предложено клиентам",
    "sold": "Продано полностью",
    "partial": "Частично",
    "lost": "Отказы",
    "open": "Открытые",
    "unknown": "Неопределённый результат",
    "conversion_closed": "Конверсия завершённых, %",
    "conversion_all": "Конверсия всех потребностей, %",
    "known_loss_percent": "Известные причины отказов, %",
    "mean_processing_hours": "Среднее время обработки, ч",
}


def write_sheet(book: Workbook, title: str, rows: list[list]):
    sheet = book.create_sheet(title)
    for row in rows:
        sheet.append([str(value) if value is not None else "" for value in row])
        for cell in sheet[sheet.max_row]:
            cell.data_type = "s"
    sheet.freeze_panes = "A2"
    for cells in sheet.columns:
        sheet.column_dimensions[cells[0].column_letter].width = 28


def report_xlsx(data: dict) -> bytes:
    book = Workbook()
    book.remove(book.active)
    write_sheet(
        book,
        "Итоги",
        [
            ["Показатель", "Значение", "Предыдущий период"],
            *[
                [label, data["summary"].get(key), (data.get("previous") or {}).get(key)]
                for key, label in METRICS.items()
            ],
            ["Период", f"{data['date_from']} — {data['date_to']}", ""],
            ["Методика", data["methodology"], data["basis"]],
            ["Сформировано", data["generated_at"], data["filters"]],
        ],
    )
    write_sheet(
        book,
        "Номенклатура",
        [
            ["Наименование", *METRICS.values()],
            *[[row["name"], *(row.get(key) for key in METRICS)] for row in data["groups"]],
        ],
    )
    write_sheet(
        book,
        "Потребности",
        [
            [
                "Заявка",
                "ID позиции",
                "Товар",
                "CAS",
                "Артикул",
                "Количество",
                "Единица",
                "Принято",
                "Подтверждено руководителем",
                "Результат",
                "Причина",
                "Комментарий",
                "Финансовые данные",
            ],
            *[
                [
                    row[key]
                    for key in (
                        "request_number",
                        "id",
                        "product",
                        "cas",
                        "article",
                        "quantity",
                        "unit",
                        "accepted_quantity",
                        "confirmed_quantity",
                        "status",
                        "reason_label",
                        "reason_comment",
                        "financials",
                    )
                ]
                for row in data["rows"]
            ],
        ],
    )
    write_sheet(
        book,
        "Финансовые показатели",
        [
            [
                "Заявка",
                "ID позиции",
                "Валюта",
                "Выручка без НДС",
                "Себестоимость",
                "Валовая прибыль",
                "Маржа, %",
            ],
            *[
                [
                    row["request_number"],
                    row["id"],
                    money["currency"],
                    money["revenue"],
                    money["cost"],
                    money["profit"],
                    money["margin"],
                ]
                for row in data["rows"]
                for money in row["financials"]
            ],
        ],
    )
    write_sheet(
        book,
        "Поставщики",
        [
            [
                "Поставщик",
                "Потребности",
                "Запросы цен",
                "Без ответа",
                "Медиана ответа, ч",
                "Предложения",
                "Согласованные позиции",
                "Заказанные позиции",
                "Доставлено",
                "Отменённые заказы",
            ],
            *[
                [
                    row.get(key)
                    for key in (
                        "name",
                        "positions",
                        "rfqs",
                        "rfqs_unanswered",
                        "median_response_hours",
                        "quote_count",
                        "accepted_positions",
                        "ordered_positions",
                        "purchased_positions",
                        "cancelled_orders",
                    )
                ]
                for row in data["suppliers"]
            ],
        ],
    )
    write_sheet(
        book,
        "Динамика",
        [
            ["Месяц", *METRICS.values()],
            *[[row["month"], *(row.get(key) for key in METRICS)] for row in data["trends"]],
        ],
    )
    write_sheet(
        book,
        "Цены",
        [
            [
                "Заявка",
                "Товар",
                "Поставщик",
                "Фасовка",
                "Цена",
                "Валюта",
                "Рубли",
                "Цена за ед. базы",
                "Ед. базы",
                "Дата курса",
            ],
            *[
                [
                    row[key]
                    for key in (
                        "request_number",
                        "product",
                        "supplier",
                        "packing",
                        "price",
                        "currency",
                        "price_rub",
                        "per_base_unit_rub",
                        "base_unit",
                        "rate_date",
                    )
                ]
                for row in data["prices"]
            ],
        ],
    )
    write_sheet(
        book, "Причины отказов", [["Причина", "Кол-во"], *[[r["name"], r["count"]] for r in data["reasons"]]]
    )
    write_sheet(
        book,
        "Рекомендации",
        [
            ["Проблема", "Основание", "Действие", "Достоверность"],
            *[[r["title"], r["evidence"], r["action"], r["confidence"]] for r in data["recommendations"]],
        ],
    )
    output = io.BytesIO()
    book.save(output)
    return output.getvalue()


def report_docx(data: dict) -> bytes:
    paragraphs = [
        "Аналитический отчёт закупщика",
        f"{data['date_from']} — {data['date_to']}",
        f"Методика {data['methodology']} · {data['generated_at']}",
        data["basis"],
        "Общие итоги",
    ]
    paragraphs.extend(
        f"{label}: {data['summary'].get(key) if data['summary'].get(key) is not None else 'нет данных'}"
        for key, label in METRICS.items()
    )
    if data.get("previous"):
        paragraphs.append("Предыдущий период")
        paragraphs.extend(
            f"{label}: {data['previous'].get(key) if data['previous'].get(key) is not None else 'нет данных'}"
            for key, label in METRICS.items()
        )
    paragraphs.append("Финансовые показатели")
    paragraphs.extend(
        f"{m['currency']}: выручка без НДС {m['revenue']}, валовая прибыль {m['profit']}, маржа {m['margin']}%"
        for m in data["summary"]["financials"]
    )
    paragraphs += ["Товарные направления"] + [
        f"{g['name']}: потребностей {g['positions']}, продаж {g['sold']}, отказов {g['lost']}"
        for g in data["groups"][:30]
    ]
    paragraphs += ["Причины отказов"] + [f"{r['name']}: {r['count']}" for r in data["reasons"]]
    paragraphs += ["Поставщики"] + [
        f"{r['name']}: запросов цен {r.get('rfqs')}, без ответа {r.get('rfqs_unanswered')}, предложений {r.get('quote_count')}, заказанных позиций {r.get('ordered_positions')}, доставлено {r.get('purchased_positions')}"
        for r in data["suppliers"][:30]
    ]
    paragraphs += ["Рекомендации"] + [
        f"{r['title']}. {r['evidence']}. {r['action']}. {r['confidence']}" for r in data["recommendations"]
    ]
    rows = {row["id"]: row for row in data["rows"]}
    for recommendation in data["recommendations"]:
        links = sorted(
            {
                f"{rows[item_id]['request_number']} (/requests/{rows[item_id]['request_id']})"
                for item_id in recommendation["item_ids"]
                if item_id in rows
            }
        )
        paragraphs.append(f"Исходные записи для «{recommendation['title']}»: {', '.join(links)}")
    paragraphs += ["Качество исходных данных", str(data["quality"])]
    content = "".join(
        f'<w:p><w:r><w:t xml:space="preserve">{escape(p)}</w:t></w:r></w:p>' for p in paragraphs
    )
    output = io.BytesIO()
    with ZipFile(output, "w", ZIP_DEFLATED) as archive:
        archive.writestr(
            "[Content_Types].xml",
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
        )
        archive.writestr(
            "_rels/.rels",
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
        )
        archive.writestr(
            "word/document.xml",
            '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
            + content
            + "<w:sectPr/></w:body></w:document>",
        )
    return output.getvalue()


@router.get("/analytics/procurement-reports/{report_id}/export/{format}")
def export_report(report_id: str, format: Literal["xlsx", "docx"], db: DB, user: Actor):
    require_permission(db, user, "exports.download")
    report = check_report(db, user, report_id)
    body = report_xlsx(report.snapshot) if format == "xlsx" else report_docx(report.snapshot)
    mime = "spreadsheetml.sheet" if format == "xlsx" else "wordprocessingml.document"
    audit(db, user, "analytics_report", report.id, "exported", after={"format": format})
    return Response(
        body,
        media_type=f"application/vnd.openxmlformats-officedocument.{mime}",
        headers={"Content-Disposition": f'attachment; filename="procurement-{report.date_from}.{format}"'},
    )


def schedule_monthly(db: Session, now: datetime | None = None) -> int:
    if not settings.procurement_report_enabled:
        return 0
    local = (now or utcnow()).astimezone(ZoneInfo(settings.company_timezone))
    if local.day < settings.procurement_report_day or (
        local.day == settings.procurement_report_day and local.hour < settings.procurement_report_hour
    ):
        return 0
    last = local.date().replace(day=1) - timedelta(days=1)
    first = last.replace(day=1)
    schedule_key = first.strftime("%Y-%m")
    total = 0
    event_keys = set(
        db.scalars(
            select(OutboxEvent.event_key).where(
                OutboxEvent.kind == "analytics.procurement_report",
                OutboxEvent.event_key.like(f"procurement:{schedule_key}:%"),
            )
        )
    )
    for user in users_with_permission(db, "analytics.reports"):
        if not can(db, user, "analytics.read"):
            continue
        key = f"procurement:{schedule_key}:{user.id}"
        if key in event_keys:
            continue
        advisory(db, key)
        if db.scalar(select(OutboxEvent.id).where(OutboxEvent.event_key == key)):
            continue
        db.add(
            OutboxEvent(
                event_key=key,
                kind="analytics.procurement_report",
                payload={
                    "user_id": user.id,
                    "date_from": first.isoformat(),
                    "date_to": last.isoformat(),
                    "schedule_key": schedule_key,
                },
            )
        )
        total += 1
    return total


def perform_scheduled(db: Session, event: OutboxEvent) -> None:
    user = db.get(User, event.payload["user_id"])
    if user and user.active and can(db, user, "analytics.read") and can(db, user, "analytics.reports"):
        body = ReportInput(
            date_from=date.fromisoformat(event.payload["date_from"]),
            date_to=date.fromisoformat(event.payload["date_to"]),
        )
        save_report(db, user, body, event.payload["schedule_key"])
