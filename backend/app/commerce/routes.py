from fastapi import APIRouter, Query
from sqlalchemy import func, or_, select

from app.core.db import DB
from app.core.models import User
from app.core.security import Actor, request_predicate, require_permission
from app.core.service import prefetch, serialize
from app.crm.models import Counterparty
from app.crm.models import Request as CRMRequest

from . import (
    documents,
    financial,
    fulfillment,
    payments,
    procurement,
    sale_history,
    wave_board,
    wave_history,
    wave_positions,
)
from .models import Approval, CommercialDocument, Execution, Payment

router = APIRouter()
# The board and the positions come before fulfillment, whose /waves/{wave_id} would otherwise take them.
for domain in (procurement, financial, documents, payments, sale_history, wave_board, wave_positions, wave_history, fulfillment):
    router.include_router(domain.router)


@router.get("/documents", tags=["Реестры"])
def document_registry(
    db: DB,
    user: Actor,
    kind: str | None = None,
    page: int = Query(1, ge=1),
    page_size: int = Query(50, ge=1, le=100),
    q: str = "",
    sort: str = "created_at",
    direction: str = "desc",
):
    require_permission(db, user, "requests.read")
    query = select(CommercialDocument).where(
        CommercialDocument.request_id.in_(select(CRMRequest.id).where(request_predicate(db, user)))
    )
    if kind:
        query = query.where(CommercialDocument.kind == kind)
    if q:
        query = query.where(CommercialDocument.number.ilike(f"%{q}%"))
    columns = {
        "number": CommercialDocument.number, "status": CommercialDocument.status,
        "amount": CommercialDocument.total, "created_at": CommercialDocument.created_at,
    }
    column = columns.get(sort, CommercialDocument.created_at)
    order = column.asc() if direction == "asc" else column.desc()
    total = db.scalar(select(func.count()).select_from(query.subquery())) or 0
    items = db.scalars(query.order_by(order, CommercialDocument.id)
                       .offset((page - 1) * page_size).limit(page_size)).all()
    access = financial.RequestAccess(db, user)
    return {
        "items": [
            {
                **documents.document_view(row),
                "can_download": access.allows(row.request_id, "exports.download"),
                **(payments.invoice_balance(db, row) if row.kind == "invoice" else {}),
            }
            for row in items
        ],
        "page": page,
        "page_size": page_size,
        "total": total,
    }


@router.get("/payments", tags=["Реестры"])
def payment_registry(
    db: DB, user: Actor, page: int = Query(1, ge=1), page_size: int = Query(50, ge=1, le=100),
    status: str | None = None, confirmable: bool = False,
):
    """Payments of readable requests; `status=declared` lists those waiting for confirmation."""
    require_permission(db, user, "requests.read")
    query = select(Payment).where(Payment.request_id.in_(select(CRMRequest.id).where(request_predicate(db, user))))
    if confirmable:
        require_permission(db, user, "payments.confirm")
        query = query.where(Payment.request_id.in_(select(CRMRequest.id).where(
            request_predicate(db, user, "payments.confirm")
        )))
    if status:
        query = query.where(Payment.status == status)
    rows = db.scalars(
        query.order_by(Payment.created_at.desc()).offset((page - 1) * page_size).limit(page_size)
    ).all()
    items = []
    for row in rows:
        request = db.get(CRMRequest, row.request_id)
        client = db.get(Counterparty, row.client_id)
        declared = db.get(User, row.declared_by)
        items.append({**payments.payment_view(db, user, row), "request_number": request.number if request else None,
                      "client_name": client.name if client else None,
                      "declared_by_name": declared.name if declared else None})
    return {"items": items, "page": page, "page_size": page_size}


@router.get("/approvals", tags=["Реестры"])
def approval_registry(
    db: DB, user: Actor, page: int = Query(1, ge=1), page_size: int = Query(50, ge=1, le=100),
    q: str = "", sort: str = "created_at", direction: str = "desc",
):
    require_permission(db, user, "requests.read")
    requests = select(CRMRequest.id).where(request_predicate(db, user))
    if q:
        pattern = f"%{q}%"
        clients = select(Counterparty.id).where(Counterparty.name.ilike(pattern))
        requests = requests.where(or_(CRMRequest.number.ilike(pattern), CRMRequest.title.ilike(pattern),
                                      CRMRequest.client_id.in_(clients)))
    query = select(Approval).where(Approval.request_id.in_(requests))
    total = db.scalar(select(func.count()).select_from(query.subquery())) or 0
    columns = {
        "request_number": select(CRMRequest.number).where(CRMRequest.id == Approval.request_id).scalar_subquery(),
        "reviewer_name": select(User.name).where(User.id == Approval.reviewer_id).scalar_subquery(),
        "status": Approval.status, "created_at": Approval.created_at,
    }
    column = columns.get(sort, Approval.created_at)
    order = column.asc() if direction == "asc" else column.desc()
    rows = db.scalars(query.order_by(order, Approval.id)
                      .offset((page - 1) * page_size).limit(page_size)).all()
    labels = fulfillment.approval_labels(db, list(rows))
    people = prefetch(db, User, (row.reviewer_id for row in rows))
    access = financial.RequestAccess(db, user)
    return {"items": [{**fulfillment.approval_view(serialize(row), access), **labels[row.id],
                       "reviewer_name": people[row.reviewer_id].name if row.reviewer_id in people else None}
                      for row in rows], "page": page, "page_size": page_size, "total": total}


@router.get("/executions", tags=["Реестры"])
def execution_registry(
    db: DB, user: Actor, page: int = Query(1, ge=1), page_size: int = Query(50, ge=1, le=100)
):
    require_permission(db, user, "requests.read")
    rows = db.scalars(
        select(Execution)
        .where(Execution.request_id.in_(select(CRMRequest.id).where(request_predicate(db, user))))
        .order_by(Execution.created_at.desc())
        .offset((page - 1) * page_size)
        .limit(page_size)
    ).all()
    return {
        "items": [fulfillment.execution_view(db, row) for row in rows],
        "page": page,
        "page_size": page_size,
    }
