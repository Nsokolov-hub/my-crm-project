from datetime import datetime, timedelta, timezone
from uuid import uuid4

from sqlalchemy import func, select

from app.core.models import AuditEvent, Notification, PermissionGrant
from app.crm.models import Task
from tests.support.crm import login, post


def test_task_replay_keeps_one_task_audit_and_notification(crm):
    login(crm, "manager@example.com")
    payload = {"title": "Задача с телефона", "due_at": (datetime.now(timezone.utc) + timedelta(days=2)).isoformat()}
    key = str(uuid4())
    first = post(crm, "/tasks", payload, key=key)
    assert post(crm, "/tasks", payload, key=key) == first
    assert post(crm, "/tasks", {**payload, "title": "Другая задача"}, key=key, status=409)["code"] == (
        "IDEMPOTENCY_CONFLICT"
    )

    path = f"/api/v1/tasks/{first['id']}"
    patch = {"version": first["version"], "status": "completed"}
    invalid = crm["client"].patch(path, json=patch)
    assert invalid.status_code == 422
    assert invalid.json()["field"] == "result"
    patch["result"] = "Подтвердил дату поставки"
    headers = {"Idempotency-Key": str(uuid4())}
    changed = crm["client"].patch(path, json=patch, headers=headers)
    assert changed.status_code == 200, changed.text
    assert crm["client"].patch(path, json=patch, headers=headers).json() == changed.json()
    assert crm["client"].patch(path, json=patch).status_code == 409
    with crm["sessions"]() as db:
        assert db.scalar(select(func.count()).select_from(Task).where(Task.title == payload["title"])) == 1
        assert db.scalar(select(func.count()).select_from(AuditEvent).where(
            AuditEvent.entity_id == first["id"], AuditEvent.action == "updated"
        )) == 1
        assert db.scalar(select(func.count()).select_from(Notification).where(
            Notification.event_key == f"task:{first['id']}"
        )) == 1


def test_history_comment_replay_is_scoped_to_request(crm):
    login(crm)
    client = post(crm, "/counterparties", {"name": "Тестовый покупатель"})
    request = post(crm, "/requests", {"title": "Тестовая заявка", "client_id": client["id"]})
    path = f"/requests/{request['id']}/history"
    body, key = {"comment": "Клиент подтвердил срок поставки"}, str(uuid4())
    result = post(crm, f"{path}/comments", body, key=key)
    assert post(crm, f"{path}/comments", body, key=key) == result
    assert post(crm, f"{path}/comments", {"comment": " "}, status=422)
    history = crm["client"].get(f"/api/v1{path}").json()["items"]
    assert [item["reason"] for item in history if item["action"] == "commented"] == [body["comment"]]
    summaries = crm["client"].get("/api/v1/requests", params={"summary": True}).json()["items"]
    assert set(summaries[0]) == {"id", "number", "title", "commercial_stage", "due_at", "client_name", "owner_name"}

    login(crm, "manager@example.com")
    assert post(crm, f"{path}/comments", body, key=key, status=404)["code"] == "NOT_FOUND"


def test_request_upload_uses_configured_policy_and_rejects_heic(crm, monkeypatch):
    from app.core.config import settings

    login(crm)
    monkeypatch.setattr(settings, "max_file_size", 1024)
    client = post(crm, "/counterparties", {"name": "Тестовый покупатель"})
    request = post(crm, "/requests", {"title": "Тестовая заявка", "client_id": client["id"]})
    data = {"entity_type": "request", "entity_id": request["id"]}
    policy = crm["client"].get("/api/v1/files", params=data).json()["upload"]
    assert policy["max_size"] == 1024
    assert "general" in policy["classifications"]

    path = "/api/v1/files"
    headers = {"Idempotency-Key": str(uuid4())}
    unsupported = crm["client"].post(path, data=data, headers=headers, files={
        "file": ("camera.heic", b"synthetic", "image/heic")
    })
    assert unsupported.status_code == 422, unsupported.text
    assert unsupported.json()["code"] == "FILE_HEIC_UNSUPPORTED"
    big = crm["client"].post(path, data=data, headers=headers, files={
        "file": ("big.png", b"x" * 1025, "image/png")
    })
    assert big.status_code == 413, big.text
    uploaded = crm["client"].post(path, data=data, headers=headers, files={
        "file": ("camera.jpg", b"\xff\xd8\xff synthetic \xff\xd9", "image/jpeg")
    })
    assert uploaded.status_code == 201, uploaded.text
    assert uploaded.json()["status"] == "quarantined"
    download = crm["client"].get(f"{path}/{uploaded.json()['id']}/download")
    assert download.status_code == 409


def test_approval_finances_and_decisions_follow_personal_grants(crm):
    from app.business.models import WorkflowReview
    from app.commerce.models import Approval

    login(crm)
    owner_id = crm["manager"].id
    client = post(crm, "/counterparties", {"name": "Тестовый покупатель", "owner_id": owner_id})
    request = post(crm, "/requests", {"title": "Тестовая заявка", "client_id": client["id"], "owner_id": owner_id})
    with crm["sessions"].begin() as db:
        db.add_all([
            PermissionGrant(user_id=owner_id, code="approvals.decide", scope="own"),
            PermissionGrant(user_id=owner_id, code="finance.calculations.read", scope="own", allow=False),
            Approval(request_id=request["id"], submitted_by=owner_id, reviewer_id=owner_id,
                     digest="0" * 64, snapshot={"lines": [{"quantity": "2", "funding": {"amount": "7500"},
                                                             "funding_ratio": "0.5"}]}),
            WorkflowReview(kind="calculation", request_id=request["id"], entity_id=request["id"], source_version=1,
                           submitted_by=owner_id, title="Согласование расчёта",
                           snapshot={"lines": [{"description": "Тестовая позиция", "markup_coefficient": "1.20"}]}),
        ])
    login(crm, "manager@example.com")
    registry = crm["client"].get("/api/v1/approvals", params={
        "q": "Тестовый покупатель", "page_size": 1, "sort": "request_number", "direction": "asc"
    }).json()
    assert registry["total"] == 1
    [approval] = registry["items"]
    assert crm["client"].get("/api/v1/approvals", params={"page_size": 1, "page": 2}).json()["items"] == []
    assert crm["client"].get("/api/v1/approvals", params={"q": "Нет такой заявки"}).json()["total"] == 0
    assert approval["can_decide"]
    assert approval["snapshot"]["lines"] == [{"quantity": "2"}]
    [review] = crm["client"].get("/api/v1/workflow-approvals").json()["items"]
    assert review["can_decide"]
    assert review["snapshot"]["lines"] == [{"description": "Тестовая позиция"}]
    assert crm["client"].get("/api/v1/workflow-approvals", params={"q": "Нет такого решения"}).json()["total"] == 0
    overview = crm["client"].get("/api/v1/workflow-approvals?summary=true&status=pending").json()
    assert overview["decidable"] == 1
    assert overview["items"] == [{"id": review["id"], "can_decide": True}]


def test_task_detail_uses_list_projection_and_read_scope(crm):
    client = crm["client"]
    due_at = (datetime.now(timezone.utc) + timedelta(days=2)).isoformat()
    login(crm)
    other = post(crm, "/tasks", {"title": "Чужая задача", "due_at": due_at})
    login(crm, "manager@example.com")
    own = post(crm, "/tasks", {"title": "Моя задача", "due_at": due_at})
    path = f"/api/v1/tasks/{own['id']}"
    result = client.get(path)
    assert result.status_code == 200, result.text
    assert result.json() == client.get("/api/v1/tasks").json()["items"][0]
    assert client.get(f"/api/v1/tasks/{other['id']}").status_code == 404

    with crm["sessions"].begin() as db:
        db.add(PermissionGrant(user_id=crm["manager"].id, code="tasks.read", scope="own", allow=False))
    assert client.get(path).status_code == 403
