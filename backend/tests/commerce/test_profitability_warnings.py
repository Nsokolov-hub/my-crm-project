from datetime import date
from decimal import Decimal

from app.commerce.models import CalculationProfile
from app.core.models import PermissionGrant
from tests.support.business import cmd, structured


def test_preview_warns_about_loss_and_rechecks_after_price_changes(crm):
    request, data, _, _ = structured(crm)
    endpoint = f"/requests/{request['id']}/calculations/preview"
    quote = data["selections"][0]
    loss = cmd(crm, endpoint, {
        **data,
        "selections": [{**quote, "sale_unit_price": "900"}],
        "expenses": [{
            "name": "Курьер до клиента", "amount": "300", "currency": "RUB",
            "method": "BY_QUANTITY", "scope": "REQUEST", "stage": "CLIENT_DELIVERY",
        }],
    })
    summary, line = loss["profitability_warnings"]
    assert summary["line_id"] is None
    assert line["line_id"] == quote["quote_item_id"]
    assert line["description"].startswith("Sample")
    assert summary["code"] == line["code"] == "loss"
    assert summary["profit"] == loss["snapshot"]["totals"]["profit"]
    assert Decimal(line["profit"]) < 0
    assert line["cost_drivers"][0]["field"] == "purchase_rub"
    assert Decimal(line["cost_drivers"][0]["amount"]) == Decimal("1000")
    assert [entry["field"] for entry in line["cost_drivers"]] == ["purchase_rub", "client_delivery"]
    assert Decimal(line["cost_drivers"][1]["amount"]) == Decimal("300")
    assert not cmd(crm, endpoint, data)["profitability_warnings"]


def test_profile_threshold_warns_and_profit_deny_hides_the_warning(crm):
    request, data, _, _ = structured(crm)
    with crm["sessions"]() as db:
        definition = dict(db.get(CalculationProfile, data["profile_id"]).definition)
    definition["customs_rules"] = [{"product_group_slug": "reference_standards", "type": "NONE", "value": "0"}]
    definition["minimum_profitability_percent"] = "45.50"
    profile = cmd(crm, "/profiles", {
        "name": "Профиль с порогом",
        "effective_from": date.today().isoformat(),
        "reason": "Порог рентабельности для проверки",
        "definition": definition,
    })
    cmd(crm, f"/profiles/{profile['id']}/publish")
    data["profile_id"] = profile["id"]
    endpoint = f"/requests/{request['id']}/calculations/preview"
    preview = cmd(crm, endpoint, data)
    summary, line = preview["profitability_warnings"]
    assert summary["code"] == line["code"] == "low_margin"
    assert summary["minimum_profitability_percent"] == "45.50"
    assert Decimal(summary["profit"]) > 0
    assert Decimal(summary["profitability_percent"]) < Decimal("45.50")

    with crm["sessions"].begin() as db:
        db.query(PermissionGrant).filter_by(
            user_id=crm["admin"].id, code="finance.profit.read",
        ).update({"allow": False})
    limited = cmd(crm, endpoint, data)
    assert "profitability_warnings" not in limited
    assert "profit" not in limited["snapshot"]["totals"]
    assert "minimum_profitability_percent" not in limited["snapshot"]["profile"]
