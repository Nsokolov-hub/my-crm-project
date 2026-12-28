from datetime import datetime, timezone
from decimal import Decimal
from io import BytesIO
from zipfile import ZipFile

from openpyxl import load_workbook
from sqlalchemy import select

from app.analytics.nomenclature import accepted_quantity, position_status
from app.analytics.procurement import perform_scheduled, schedule_monthly
from app.commerce.models import Execution
from app.core.models import OutboxEvent, PermissionGrant
from app.crm.models import Request, RequestItem
from tests.support.business import request
from tests.support.crm import login, post


def test_analytics_item_decisions_report_exports_and_revoked_permission(crm):
    login(crm)
    req = request(crm)
    with crm["sessions"].begin() as db:
        row = db.get(Request, req["id"])
        now = row.created_at.date()
        first = RequestItem(request_id=row.id, description="A", quantity=Decimal(2), unit="pcs")
        second = RequestItem(request_id=row.id, description="B", quantity=Decimal(1), unit="pcs")
        third = RequestItem(
            request_id=row.id,
            description="alternative only",
            quote_only=True,
            quantity=Decimal(1),
            unit="pcs",
        )
        db.add_all([first, second, third])
    client = crm["client"]
    route = f"/api/v1/request-items/{first.id}/outcome"
    rejected = client.put(route, json={"status": "lost"})
    assert rejected.status_code == 422, rejected.text
    response = client.put(
        route, json={"status": "lost", "primary_reason": "budget", "comment": "Подтверждён клиентом"}
    )
    assert response.status_code == 200, response.text
    assert client.put(route, json={"status": "open"}).status_code == 409
    query = f"?date_from={now}&date_to={now}"
    response = client.get("/api/v1/analytics/nomenclature" + query)
    assert response.status_code == 200, response.text
    data = response.json()
    assert data["summary"]["positions"] == 2
    assert data["summary"]["lost"] == data["summary"]["open"] == 1
    assert data["reasons"][0]["item_ids"] == [first.id]
    saved = post(crm, "/analytics/procurement-reports", {"date_from": str(now), "date_to": str(now)}, 200)
    report_url = f"/api/v1/analytics/procurement-reports/{saved['id']}"
    assert client.put(route, json={"status": "open", "version": 1}).status_code == 200
    assert client.get(report_url).json()["summary"]["lost"] == 1
    assert client.get("/api/v1/analytics/nomenclature" + query).json()["summary"]["lost"] == 0
    xlsx = client.get(report_url + "/export/xlsx")
    assert xlsx.status_code == 200
    assert "Потребности" in load_workbook(BytesIO(xlsx.content)).sheetnames
    docx = client.get(report_url + "/export/docx")
    assert docx.status_code == 200
    assert "word/document.xml" in ZipFile(BytesIO(docx.content)).namelist()
    with crm["sessions"].begin() as db:
        grant = db.scalar(
            select(PermissionGrant).where(
                PermissionGrant.user_id == crm["admin"].id, PermissionGrant.code == "requests.read"
            )
        )
        grant.allow = False
    assert client.get(report_url).status_code == 403


def test_position_result_and_quantity_normalization():
    item = RequestItem(quantity=Decimal("2"), unit="g", revision=1)
    request = Request(commercial_stage="closed_lost", closed_at=datetime.now(timezone.utc))
    ex = Execution(
        quantity=Decimal("1000"),
        cancelled_quantity=Decimal("500"),
        unit="mg",
        procurement_at=datetime.now(timezone.utc),
    )
    assert accepted_quantity(item, [ex]) == Decimal(".5")
    assert position_status(item, request, [ex], None)[0] == "partial"
    waiting = Execution(quantity=Decimal(2), cancelled_quantity=Decimal(0), unit="g")
    assert position_status(item, Request(commercial_stage="composition_agreed"), [waiting], None)[0] == "open"
    assert position_status(item, request, [], None)[0] == "unknown"
    assert (
        position_status(
            item,
            request,
            [
                Execution(
                    quantity=Decimal(2),
                    cancelled_quantity=Decimal(0),
                    unit="ml",
                    procurement_at=datetime.now(timezone.utc),
                )
            ],
            None,
        )[0]
        == "unknown"
    )


def test_monthly_scheduler_is_idempotent(crm):
    now = datetime(2026, 12, 4, 12, tzinfo=timezone.utc)
    with crm["sessions"].begin() as db:
        assert schedule_monthly(db, now) == 1
    with crm["sessions"].begin() as db:
        assert schedule_monthly(db, now) == 0
        event = db.scalar(select(OutboxEvent).where(OutboxEvent.kind == "analytics.procurement_report"))
        assert event.payload["date_from"] == "2026-11-01"
        assert event.payload["date_to"] == "2026-11-30"
        perform_scheduled(db, event)
        perform_scheduled(db, event)
