"""Workflow approvals: submitting objects for review and deciding on them."""

from datetime import date
from typing import Literal

from fastapi import APIRouter, Query
from pydantic import Field
from sqlalchemy import and_, false, func, or_, select

from app.business.common import calendar_visible, managers
from app.commerce.calculator import dec
from app.commerce.financial import RequestAccess
from app.commerce.models import Calculation, Execution
from app.commerce.schemas import VersionCommand
from app.core.db import DB, utcnow
from app.core.errors import error
from app.core.security import (
    Actor,
    can,
    check_request,
    has_request_permission,
    request_predicate,
    require_permission,
    task_predicate,
)
from app.core.service import audit, check_version, idem, lock, notify, page, prefetch, serialize
from app.crm.models import Request as CRMRequest

from . import cashflow
from .models import CalendarEntry, SupplierOrderLine, WorkflowReview

router = APIRouter(tags=["Платёжный календарь и заказы поставщикам"])


def submit_review(db, user, kind, entity, title, snapshot, request_id=None, reviewer_id=None):
    old = db.scalar(
        select(WorkflowReview).where(
            WorkflowReview.kind == kind,
            WorkflowReview.entity_id == entity.id,
            WorkflowReview.source_version == entity.version,
        )
    )
    if old:
        return old
    reviewers = [db.get(type(user), reviewer_id)] if reviewer_id else managers(db)
    reviewers = [reviewer for reviewer in reviewers if reviewer and reviewer.active]
    if not reviewers:
        error("MANAGER_REQUIRED", "Назначьте руководителя с правом принятия решений")
    row = WorkflowReview(
        kind=kind,
        entity_id=entity.id,
        source_version=entity.version,
        title=title[:250],
        submitted_by=user.id,
        reviewer_id=reviewer_id,
        snapshot=snapshot,
        request_id=request_id,
    )
    db.add(row)
    db.flush()
    for target in reviewers:
        if kind == "task":
            from app.crm.models import Task

            if not db.scalar(select(Task.id).where(Task.id == entity.id, task_predicate(db, target))):
                continue
        allowed = has_request_permission(
            db, target, request_id, "requests.read" if reviewer_id else "approvals.decide"
        ) if request_id else True
        if allowed:
            notify(db, target.id, f"review:{row.id}", title[:250], "workflow_review", row.id)
    audit(db, user, "workflow_review", row.id, "submitted", after=serialize(row))
    return row


def calculation_review_lines(calculation):
    return [
        {"description": line.get("description"), "article": (line.get("product") or {}).get("article"),
         "markup_coefficient": (line.get("detail") or {}).get("markup_coefficient", "1")}
        for line in calculation.snapshot.get("lines", [])
        if (
            (line.get("product_group") or {}).get("slug") in ("reference_standards", "standards", "reagents")
            or any(
                word in (line.get("product_group") or {}).get("name", "").lower()
                for word in ("стандарт", "реактив")
            )
        )
        and dec((line.get("detail") or {}).get("markup_coefficient", "1")) <= dec("1.25")
    ]


def review_calculation(db, user, calculation):
    # The restriction applies to sales work, including users combining several roles.
    if not can(db, user, "documents.write") or can(db, user, "approvals.decide"):
        return
    low = calculation_review_lines(calculation)
    if low:
        submit_review(
            db,
            user,
            "calculation",
            calculation,
            "Наценка 25% или ниже: согласование расчёта",
            {
                "calculation_id": calculation.id,
                "digest": calculation.digest,
                "lines": low,
            },
            calculation.request_id,
        )


def require_calculation_approved(db, calculation):
    row = db.scalar(
        select(WorkflowReview).where(
            WorkflowReview.kind == "calculation", WorkflowReview.entity_id == calculation.id
        )
    )
    if row and (row.status != "approved" or row.snapshot["digest"] != calculation.digest):
        error(
            "CALCULATION_APPROVAL_REQUIRED", "Руководитель должен согласовать этот расчёт перед выпуском КП"
        )


class ReviewDecision(VersionCommand):
    decision: Literal["approved", "rejected"]
    reason: str = Field(min_length=1, max_length=4000)
    actual_date: date | None = None
    outside_payment_days: bool = False


def review_view(value: dict, access: RequestAccess, calculation: Calculation | None = None) -> dict:
    kind = value["kind"]
    request_id = value.get("request_id")
    snapshot = value.get("snapshot") or {}
    if kind == "calculation":
        lines = snapshot.get("lines", [])
        if calculation and snapshot.get("digest") == calculation.digest and any("article" not in row for row in lines):
            old_lines = calculation_review_lines(calculation)
            if len(old_lines) == len(lines) and all(
                original.get("description") == saved.get("description")
                and original.get("markup_coefficient") == saved.get("markup_coefficient")
                for original, saved in zip(old_lines, lines)
            ):
                lines = [{**saved, "article": original["article"]} for original, saved in zip(old_lines, lines)]
        if access.allows(request_id, "finance.calculations.read") and access.allows(request_id, "finance.profit.read"):
            snapshot = {**snapshot, "lines": lines}
        else:
            snapshot = {"lines": [{"description": line.get("description"),
                                   **({"article": line["article"]} if line.get("article") else {})} for line in lines]}
    if kind.startswith("price_reduction_") and not access.allows(request_id, "finance.purchase.read"):
        fields = {"quote_item_id", "nomenclature_name", "supplier_name", "article"}
        snapshot = {
            **snapshot,
            "items": [{key: detail for key, detail in item.items() if key in fields}
                      for item in snapshot.get("items", [])],
        }
    return {**value, "snapshot": snapshot}


@router.get("/workflow-approvals")
def reviews(db: DB, user: Actor, status: str | None = None, request_id: str | None = None,
            summary: bool = False, page_number: int = Query(1, alias="page", ge=1),
            page_size: int = Query(100, ge=1, le=100),
            q: str = "", sort: str = "created_at", direction: str = "desc"):
    query = select(WorkflowReview)
    global_decision = can(db, user, "approvals.decide")
    if not global_decision:
        query = query.where(or_(
            WorkflowReview.submitted_by == user.id,
            WorkflowReview.reviewer_id == user.id,
        ))
    query = query.where(
        or_(
            WorkflowReview.request_id.is_(None),
            WorkflowReview.request_id.in_(select(CRMRequest.id).where(request_predicate(db, user))),
        )
    )
    from app.crm.models import Task

    query = query.where(
        or_(
            WorkflowReview.kind != "task",
            WorkflowReview.entity_id.in_(select(Task.id).where(task_predicate(db, user))),
        )
    )
    allowed_requests = select(CRMRequest.id).where(request_predicate(db, user))
    blocked_orders = (
        select(SupplierOrderLine.order_id)
        .join(Execution, Execution.id == SupplierOrderLine.execution_id)
        .where(Execution.request_id.not_in(allowed_requests))
    )
    hidden_calendar = select(CalendarEntry.id).where(CalendarEntry.supplier_order_id.in_(blocked_orders))
    query = query.where(
        or_(WorkflowReview.kind != "calendar", WorkflowReview.entity_id.not_in(hidden_calendar))
    )
    allowed_calendar = cashflow.visible_query(db, user).with_only_columns(CalendarEntry.id)
    query = query.where(or_(WorkflowReview.kind != "calendar", WorkflowReview.entity_id.in_(allowed_calendar)))
    if request_id:
        check_request(db, user, request_id)
        query = query.where(WorkflowReview.request_id == request_id)
    if status:
        query = query.where(WorkflowReview.status == status)
    if q:
        query = query.where(WorkflowReview.title.ilike(f"%{q}%"))
    columns = {"title": WorkflowReview.title, "status": WorkflowReview.status, "created_at": WorkflowReview.created_at}
    column = columns.get(sort, WorkflowReview.created_at)
    order = column.asc() if direction == "asc" else column.desc()
    unassigned_decision = and_(WorkflowReview.reviewer_id.is_(None), or_(
        WorkflowReview.request_id.is_(None),
        WorkflowReview.request_id.in_(select(CRMRequest.id).where(
            request_predicate(db, user, "approvals.decide")
        )),
    )) if global_decision else false()
    decidable = and_(WorkflowReview.status == "pending", or_(
        WorkflowReview.reviewer_id == user.id, unassigned_decision,
    ))
    if summary:
        total = db.scalar(select(func.count()).select_from(query.subquery())) or 0
        count = db.scalar(select(func.count()).select_from(query.where(decidable).subquery())) or 0
        items = db.execute(query.with_only_columns(WorkflowReview.id, decidable.label("can_decide"))
                           .order_by(order, WorkflowReview.id)
                           .offset((page_number - 1) * page_size).limit(page_size)).mappings()
        return {"items": [dict(item) for item in items], "total": total, "decidable": count,
                "page": page_number, "page_size": page_size}
    result = page(db, query.order_by(order, WorkflowReview.id), page_number, page_size)
    access = RequestAccess(db, user)
    calculations = prefetch(db, Calculation, (item["entity_id"] for item in result["items"]
                                                if item["kind"] == "calculation"))
    result["items"] = [
        {**review_view(item, access, calculations.get(item["entity_id"])), "can_decide": item["status"] == "pending" and (
            item["reviewer_id"] == user.id or (not item["reviewer_id"] and global_decision and (
                not item["request_id"] or access.allows(item["request_id"], "approvals.decide")
            ))
        )}
        for item in result["items"]
    ]
    return result

@router.post("/workflow-approvals/{review_id}/decision")
def review_decision(review_id: str, data: ReviewDecision, db: DB, user: Actor):
    assigned = db.get(WorkflowReview, review_id)
    if assigned and assigned.reviewer_id:
        if assigned.reviewer_id != user.id:
            error("NOT_FOUND", "Согласование недоступно", 404)
    else:
        require_permission(db, user, "approvals.decide")
    if assigned and assigned.request_id:
        check_request(db, user, assigned.request_id, "requests.read" if assigned.reviewer_id else "approvals.decide")
    if assigned and assigned.kind == "calendar":
        entry = db.get(CalendarEntry, assigned.entity_id)
        if entry is None:
            error("NOT_FOUND", "Платёж недоступен", 404)
        calendar_visible(db, user, entry)
    if assigned and assigned.kind == "task":
        from app.crm.models import Task

        if not db.scalar(select(Task.id).where(Task.id == assigned.entity_id, task_predicate(db, user))):
            error("NOT_FOUND", "Задача недоступна", 404)

    def operation():
        row = lock(db, WorkflowReview, review_id)
        check_version(row, data.version)
        if row.reviewer_id and row.reviewer_id != user.id:
            error("NOT_FOUND", "Согласование недоступно", 404)
        if row.request_id:
            check_request(db, user, row.request_id, "requests.read" if row.reviewer_id else "approvals.decide")
        if row.status != "pending":
            error("REVIEW_STATE", "По этому согласованию уже принято решение", 409)
        if row.kind == "calculation":
            calc = db.get(Calculation, row.entity_id)
            if not calc or calc.digest != row.snapshot["digest"]:
                error("REVIEW_STALE", "Расчёт изменился. Требуется новое согласование", 409)
        elif row.kind == "calendar":
            entry = lock(db, CalendarEntry, row.entity_id)
            calendar_visible(db, user, entry)
            if entry.version != row.source_version or entry.status != "pending":
                error("REVIEW_STALE", "Платёж изменился", 409)
            if data.decision == "approved":
                cashflow.approve(db, user, entry, data.actual_date, data.outside_payment_days or entry.outside_payment_days)
            else:
                entry.status = "rejected"
                entry.version += 1
        elif row.kind == "task":
            from app.crm.models import Task

            task = lock(db, Task, row.entity_id)
            if not db.scalar(select(Task.id).where(Task.id == task.id, task_predicate(db, user))):
                error("NOT_FOUND", "Задача недоступна", 404)
            if task.version != row.source_version or task.status != "completion_pending":
                error("REVIEW_STALE", "Задача изменена", 409)
            task.status = (
                row.snapshot.get("requested_status", "completed")
                if data.decision == "approved"
                else "in_progress"
            )
            task.completed_at = utcnow() if task.status in ("completed", "cancelled") else None
            task.version += 1
        row.status, row.reason, row.decided_by, row.decided_at = data.decision, data.reason, user.id, utcnow()
        row.version += 1
        if row.kind in ("price_reduction_leader", "price_reduction_manager"):
            from .price_reductions import process_reduction_decision

            process_reduction_decision(db, user, row, data.decision)
        notify(
            db,
            row.submitted_by,
            f"review-decision:{row.id}",
            f"{row.title}: {'согласовано' if row.status == 'approved' else 'отклонено'}"[:250],
            "workflow_review",
            row.id,
        )
        audit(db, user, "workflow_review", row.id, "decided", after=serialize(row), reason=data.reason)
        return serialize(row)

    return idem(
        db, user, data.idempotency_key, f"review:{review_id}", data.model_dump(mode="json"), operation,
        lambda value: review_view(value, RequestAccess(db, user),
                                  db.get(Calculation, value["entity_id"]) if value["kind"] == "calculation" else None),
    )
