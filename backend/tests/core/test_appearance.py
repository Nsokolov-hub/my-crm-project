from tests.support.crm import login, post


def test_appearance_is_explicit_and_saved_per_employee(crm):
    client = crm["client"]
    path = "/api/v1/me/preferences/appearance"
    assert login(crm)["appearance_theme"] == "basic"
    assert client.get(path).json()["value"] is None
    assert client.put(path, json={"value": {"theme": "other"}}).status_code == 422
    assert client.get("/api/v1/auth/me").json()["appearance_theme"] == "basic"

    assert client.put(path, json={"value": {"theme": "custom"}}).status_code == 200
    assert client.get("/api/v1/auth/me").json()["appearance_theme"] == "custom"
    assert login(crm, "manager@example.com")["appearance_theme"] == "basic"
    assert login(crm)["appearance_theme"] == "custom"

    assert client.put(path, json={"value": {"theme": "basic"}}).status_code == 200
    assert client.get("/api/v1/auth/me").json()["appearance_theme"] == "basic"


def test_request_detail_exposes_the_client_tax_id_for_calculations(crm):
    login(crm)
    customer = post(crm, "/counterparties", {"name": "Клиент", "tax_id": "7707083893"})
    request = post(crm, "/requests", {"title": "Поставка", "client_id": customer["id"]})
    detail = crm["client"].get(f"/api/v1/requests/{request['id']}")
    assert detail.status_code == 200, detail.text
    assert detail.json()["client_tax_id"] == "7707083893"
