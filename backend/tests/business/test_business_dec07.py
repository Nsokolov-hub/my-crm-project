"""Business remarks of 7 December 2026:
- position details for selective supplier email requests;
- client phone extensions and multiple contacts created together with a client;
- product card manufacturer in proposal item descriptions;
- «Оборудование» (equipment) product group with 0% duty and 72 800 RUB customs fee.
"""

from decimal import Decimal

from app.commerce.documents import customer_line
from app.commerce.itemized import calculate_itemized, itemized_profile
from app.crm.models import Nomenclature
from tests.support.business import cmd, issue, request, structured
from tests.support.crm import login, post
from tests.support.itemized import quote_selection


def test_supplier_mail_items_expose_position_details_for_selection(crm):
    login(crm)
    req = request(crm)
    first = post(
        crm,
        f"/requests/{req['id']}/items",
        {
            "description": "Acetonitrile HPLC",
            "rfq_group": "Основная",
            "article": "ACN-2500",
            "cas": "75-05-8",
            "quantity": "4",
            "unit": "pcs",
            "packaging": "2.5 L",
        },
    )
    second = post(
        crm,
        f"/requests/{req['id']}/items",
        {
            "description": "Methanol LC-MS",
            "article": "MEOH-1000",
            "cas": "67-56-1",
            "quantity": "2",
            "unit": "pcs",
            "packaging": "1 L",
        },
    )
    listing = crm["client"].get(f"/api/v1/requests/{req['id']}/supplier-mail/items").json()
    assert listing["total"] == 2
    assert listing["items"][0] == {
        "id": first["id"],
        "rfq_group": "Основная",
        "position_number": 1,
        "description": "Acetonitrile HPLC",
        "article": "ACN-2500",
        "cas": "75-05-8",
        "quantity": "4.000000",
        "unit": "pcs",
        "packaging": "2.5 L",
    }
    assert listing["items"][1]["id"] == second["id"]
    assert listing["items"][1]["position_number"] == 2
    assert listing["items"][1]["rfq_group"] is None


def test_client_creation_accepts_phone_extension_and_multiple_contacts(crm):
    login(crm)
    created = post(
        crm,
        "/counterparties",
        {
            "name": "АО «ФармСинтез»",
            "kind": "client",
            "phone": "+7 (495) 123-45-67",
            "phone_extension": "305",
            "email": "info@pharmsynthez.example",
            "contacts": [
                {
                    "name": "Анна Смирнова",
                    "position": "Ведущий закупщик",
                    "department": "Отдел снабжения",
                    "purchase_area": "Стандарты и реактивы",
                    "phone": "+7 (495) 123-45-67, доб. 410",
                    "email": "smirnova@pharmsynthez.example",
                    "comment": "Основной контакт по стандартам",
                },
                {
                    "name": "Игорь Волков",
                    "position": "Инженер",
                    "department": "Лаборатория ОКК",
                    "purchase_area": "Оборудование и колонки",
                    "phone": "+7 (495) 123-45-67",
                    "phone_extension": "512",
                    "email": "volkov@pharmsynthez.example",
                },
            ],
        },
    )
    assert created["phone"] == "+7 (495) 123-45-67 доб. 305"
    contacts = crm["client"].get(f"/api/v1/counterparties/{created['id']}/contacts").json()["items"]
    assert len(contacts) == 2
    by_name = {row["name"]: row for row in contacts}
    assert by_name["Анна Смирнова"]["phone"] == "+7 (495) 123-45-67, доб. 410"
    assert by_name["Анна Смирнова"]["department"] == "Отдел снабжения"
    assert by_name["Игорь Волков"]["phone"] == "+7 (495) 123-45-67 доб. 512"
    assert by_name["Игорь Волков"]["purchase_area"] == "Оборудование и колонки"


def test_proposal_description_includes_product_card_manufacturer_in_parentheses(crm):
    req, data, _, _ = structured(crm)
    calculation = cmd(crm, f"/requests/{req['id']}/calculations", data)
    with crm["sessions"].begin() as db:
        for product in db.query(Nomenclature):
            product.manufacturer = "Sigma-Aldrich"
    proposal = issue(crm, req, calculation)
    description = proposal["snapshot"]["lines"][0]["description"]
    assert description == "Стандартный образец Sample (Aozeal) (100 mg) Арт. A123"

    # When a nomenclature card had no manufacturer at calculation time and was filled afterwards,
    # issuing the proposal still picks up the product card's manufacturer (never the supplier).
    line = {
        "line_id": "l-1",
        "item_id": "i-1",
        "product_group": {"slug": "equipment", "name": "Оборудование"},
        "product": {
            "name": "Хроматограф ВЭЖХ",
            "manufacturer": "Agilent Technologies",
            "packaging": "1 компл.",
            "article": "EQ-900",
        },
        "supplier_name": "ООО Поставщик",
        "quantity": "1",
        "unit": "pcs",
        "unit_price": "500000",
        "net": "500000",
        "tax": "0",
        "total": "500000",
        "tax_category": "НДС",
    }
    rendered = customer_line(line, {})
    assert rendered["description"] == "Оборудование Хроматограф ВЭЖХ (Agilent Technologies) (1 компл.) Арт. EQ-900"
    assert "ООО Поставщик" not in rendered["description"]


def test_equipment_group_has_zero_duty_and_72800_fixed_customs_fee():
    profile = itemized_profile()
    profile["import_country_id"] = "country-1"
    selection = quote_selection("eq-1", "equipment", "2", "100000", "1.5")
    selection["product_group"].update(slug="equipment", name="Оборудование")
    selection["currency_code"] = "RUB"

    result = calculate_itemized(profile, [selection], [], [])
    line = result["lines"][0]
    totals = result["totals"]
    assert line["customs_rule"] == {"product_group_slug": "equipment", "type": "NONE", "value": "0"}
    assert Decimal(line["detail"]["duty"]) == Decimal("0")
    assert totals["customs_fee"] == "72800.00"
    assert totals["customs_fee_2"] == "72800.00"
    assert Decimal(totals["customs_fee_1"]) == Decimal("0")
