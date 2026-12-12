"""Shared visibility and categories for in-app notifications and Web Push."""

from sqlalchemy import ColumnElement, or_, select
from sqlalchemy.orm import Session

from app.core.models import Notification, User
from app.core.security import can, client_predicate, request_predicate, task_predicate

# Notices that only tell what happened (a mail went out, a file was checked, a colleague's call, a chat
# message with its own counter) are «Системные»; everything that asks for work is «Рабочие».
SYSTEM_NOTICES = ("supplier-mail-sent", "proposal-mail-sent", "file-verdict", "message", "call", "wave-working", "wave-change",
                  "wave-completed", "absence", "job-failed")


def system_notice():
    return or_(*(Notification.event_key.like(f"{kind}:%") for kind in SYSTEM_NOTICES))


def notice_category(event_key: str) -> str:
    return "system" if event_key.split(":", 1)[0] in SYSTEM_NOTICES else "work"


def notification_scope(db: Session, user: User) -> list[ColumnElement[bool]]:
    from app.business.models import CalendarEntry, SupplierOrderLine, WorkflowReview
    from app.commerce.models import Execution, Payment
    from app.crm.models import Counterparty, Request, Task

    visible_requests = select(Request.id).where(request_predicate(db, user))
    visible_tasks = select(Task.id).where(task_predicate(db, user))
    visible_clients = select(Counterparty.id).where(client_predicate(db, user))
    blocked_orders = select(SupplierOrderLine.order_id).join(Execution, Execution.id == SupplierOrderLine.execution_id).where(Execution.request_id.not_in(visible_requests))
    visible_calendar = select(CalendarEntry.id).where(
        or_(CalendarEntry.request_id.in_(visible_requests), CalendarEntry.request_id.is_(None) & (
            True if can(db, user, 'approvals.decide') else or_(CalendarEntry.author_id == user.id, CalendarEntry.responsible_id == user.id))),
        or_(CalendarEntry.supplier_order_id.is_(None), CalendarEntry.supplier_order_id.not_in(blocked_orders)))
    visible_reviews = select(WorkflowReview.id).where(
        or_(WorkflowReview.request_id.is_(None), WorkflowReview.request_id.in_(visible_requests)),
        or_(WorkflowReview.kind != 'task', WorkflowReview.entity_id.in_(visible_tasks)),
        or_(WorkflowReview.kind != 'calendar', WorkflowReview.entity_id.in_(visible_calendar)))
    visible_payments = select(Payment.id).where(Payment.request_id.in_(visible_requests))
    return [or_(Notification.entity_type != kind, Notification.entity_id.in_(ids)) for kind, ids in (
        ('request', visible_requests), ('task', visible_tasks), ('counterparty', visible_clients),
        ('calendar_entry', visible_calendar), ('workflow_review', visible_reviews), ('payment', visible_payments))]
