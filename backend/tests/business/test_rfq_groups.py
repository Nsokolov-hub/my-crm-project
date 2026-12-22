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


def test_plain_group_header_populates_rfq_group_and_quote_source(crm):
    login(crm)
    req = request(crm)
    batch = preview(crm, req["id"], ["Группа", "Name", "Qty"], [
        ["Синтез", "Товар Альфа", 1], ["Стандарты", "Товар Бета", 2],
    ])
    assert batch["mapping"]["rfq_group"] == "Группа"
    confirm(crm, req["id"], batch["id"])
    rows = crm["client"].get(f"/api/v1/requests/{req['id']}/supplier-mail/items").json()["items"]
    assert {row["rfq_group"] for row in rows} == {"Синтез", "Стандарты"}

    req, _, _, supplier = structured(crm)
    api = crm["client"]
    quote = api.get(f"/api/v1/requests/{req['id']}/quote-items?all=true").json()["items"][0]
    row = post(crm, f"/requests/{req['id']}/items", {
        "description": "New requirement", "rfq_group": "Синтез",
        "nomenclature_id": quote["nomenclature_id"], "packing_id": quote["packing_id"],
        "quantity": "1", "unit": "pcs",
    })
    sheet = post(crm, f"/requests/{req['id']}/quote-sheets", {
        "supplier_id": supplier["id"],
        "items": [{
            "source_request_item_id": row["id"],
            "nomenclature_id": quote["nomenclature_id"], "packing_id": quote["packing_id"],
            "currency_id": quote["currency_id"], "quantity": "1",
            "unit_price": "120", "delivery_days": 7,
        }],
    })
    quotes = api.get(f"/api/v1/requests/{req['id']}/quote-items?all=true").json()["items"]
    assert next(q for q in quotes if q["id"] == sheet["items"][0]["id"])["rfq_group"] == "Синтез"
