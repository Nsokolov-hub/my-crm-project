from datetime import datetime, timedelta, timezone
from uuid import uuid4

import pytest
from sqlalchemy import func, select

from app.core.models import AuditEvent, Notification
from app.crm.activities import router as activities
from app.crm.models import Task
from tests.support.postgres import concurrent_posts


@pytest.mark.postgres
def test_simultaneous_task_create_replays_under_postgres_lock(postgres_commerce):
    env = postgres_commerce
    env["app"].include_router(activities, prefix="/api/v1")
    body = {
        "title": "Тестовая задача PWA",
        "due_at": (datetime.now(timezone.utc) + timedelta(days=1)).isoformat(),
        "entity_type": "request",
        "entity_id": env["request_id"],
    }
    results = concurrent_posts(
        env, [("/tasks", body), ("/tasks", body)], headers={"Idempotency-Key": str(uuid4())}
    )
    assert [response.status_code for response in results] == [201, 201], [r.text for r in results]
    first, second = [response.json() for response in results]
    assert first == second
    with env["sessions"]() as db:
        assert db.scalar(select(func.count()).select_from(Task).where(Task.title == body["title"])) == 1
        assert db.scalar(select(func.count()).select_from(AuditEvent).where(AuditEvent.entity_id == first["id"])) == 1
        assert db.scalar(select(func.count()).select_from(Notification).where(Notification.entity_id == first["id"])) == 1
