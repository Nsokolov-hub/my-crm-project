from app.core.config import settings
from tests.support.business import cmd, confirm, preview, request, structured
from tests.support.crm import login, post


def test_imported_rfq_group_selects_only_its_positions_without_exposing_group_column(crm, monkeypatch):
    login(crm)
    req = request(crm)
    supplier = post(crm, "/counterparties", {"name": "Поставщик", "kind": "supplier", "email": "rfq@example.com"})
    batch = preview(crm, req["id"], ["Количество", "Группа  отправки запроса", "Наименование"], [
        [2, 1, "Товар Альфа"], [3, "Срочная", "Товар Бета"], [1, "", "Товар Гамма"],
    ])
    assert batch["mapping"]["rfq_group"] == "Группа  отправки запроса"
    confirm(crm, req["id"], batch["id"])
    base = f"/requests/{req['id']}/supplier-mail"
    rows = crm["client"].get(f"/api/v1{base}/items").json()["items"]
    group_one = next(row["id"] for row in rows if row["rfq_group"] == "1")
    group_two = next(row["id"] for row in rows if row["rfq_group"] == "Срочная")
    assert sum(row["rfq_group"] is None for row in rows) == 1
    body = {"supplier_ids": [supplier["id"]], "item_ids": [group_one], "rfq_group": "1"}
    draft = cmd(crm, f"{base}/preview", body)["items"][0]
    assert "Товар Альфа" in draft["table_html"]
    assert "Товар Бета" not in draft["body"] and "Товар Гамма" not in draft["body"]
    assert "Группа" not in draft["table_html"]
    error = cmd(crm, f"{base}/preview", {**body, "item_ids": [group_one, group_two]}, status=409)
    assert error["code"] == "RFQ_GROUP_CHANGED"

    monkeypatch.setattr(settings, "smtp_host", "mail.example.com")
    monkeypatch.setattr(settings, "smtp_from", "rfq@example.com")
    sent = cmd(crm, f"{base}/send", {**body, "subject": "Смета"})["items"]
    assert sent[0]["item_ids"] == [group_one]


def test_new_reasons_and_notice_for_the_manager_who_entered_a_quote(crm):
    req, _, _, _ = structured(crm)
    client = crm["client"]
    reason_names = {row["name"] for row in client.get("/api/v1/dictionaries/loss_reasons").json()["items"]}
    assert {"Нет квот", "Долгий ответ", "Высокая цена", "Не соответствует запросу"} <= reason_names
    notices = client.get("/api/v1/notifications?category=work").json()["items"]
    assert any(notice["entity_id"] == req["id"] and "внесена квота" in notice["title"] for notice in notices)
    current = client.get(f"/api/v1/requests/{req['id']}").json()
    closed = client.patch(f"/api/v1/requests/{req['id']}", json={
        "version": current["version"], "loss_reason": "Нет квот",
    })
    assert closed.status_code == 200, closed.text
    assert closed.json()["commercial_stage"] == "closed_lost"
