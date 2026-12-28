"""Preview and atomic application of request tables and supplier quote spreadsheets."""

import csv
import io
import json
import re
from collections import defaultdict
from decimal import Decimal, InvalidOperation
from pathlib import Path
from zipfile import BadZipFile, ZipFile

from fastapi import APIRouter, Depends, File, Form, Header, UploadFile
from fastapi.responses import Response
from openpyxl import load_workbook
from openpyxl.workbook.defined_name import DefinedName
from openpyxl.worksheet.datavalidation import DataValidation
from pydantic import Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.business.price_reductions import (
    apply_reduction_quotes,
    attach_reduction_plan,
    reduction_for_import,
)
from app.commerce.calculator import convert
from app.commerce.files import put_file
from app.commerce.models import Manufacturer, ManufacturerAlias
from app.core.config import settings
from app.core.db import get_db
from app.core.errors import DomainError
from app.core.models import User
from app.core.schemas import Input
from app.core.security import can, check_request, current_user, require_permission
from app.core.service import advisory, audit, check_version, idem, lock, serialize
from app.crm.catalogue import packing_name
from app.crm.imports import string_value, xlsx
from app.crm.manufacturers import find_manufacturer, manufacturer_fields, normalized
from app.crm.models import (
    Counterparty,
    Currency,
    Nomenclature,
    Packing,
    ProductGroup,
    QuoteItem,
    QuoteSheet,
    Request,
    RequestItem,
    RequestItemRevision,
    TableImport,
)
from app.crm.quotes import record_quote_sheet
from app.crm.requests import structured_item_fields
from app.crm.schemas import ItemInput, QuoteItemInput, QuoteSheetInput
from app.crm.transport import storage_temperature, transport_hazard

router = APIRouter(tags=["Импорт заявок и квот"])
QUOTE_COLUMNS = {
    "source_row": "Позиция заявки",
    "supplier_code": "Код поставщика",
    "article": "Артикул",
    "name": "Наименование",
    "manufacturer": "Производитель",
    "cas": "CAS",
    "linear_formula": "Линейная формула",
    "purity": "Чистота",
    "packing_value": "Фасовка",
    "packing_unit": "Единица фасовки",
    "quantity": "Количество",
    "unit_price": "Цена",
    "currency": "Валюта",
    "delivery_days": "Срок поставки, дней",
    "product_group": "Товарная группа",
    "storage_temperature": "Температурный режим",
    "transport_hazard": "UN (опасность)",
}
ALIASES = {
    "description": [
        "наименование",
        "название",
        "товар",
        "product name (english)",
        "product name",
        "name",
        "description",
    ],
    "article": ["артикул", "cat. no.", "cat no", "catalog number", "article", "sku"],
    "quantity": ["количество", "кол-во", "quantity", "qty"],
    "unit": ["единица", "ед.", "unit"],
    "packaging": ["фасовка", "packaging", "packing"],
    "manufacturer": ["производитель", "бренд", "manufacturer", "brand"],
    "rfq_group": ["группа отправки запроса", "группа отправки", "группа запроса", "группа рассылки",
                  "rfq group", "rfq_group", "группа", "group"],
    "source_row": ["позиция заявки", "номер позиции", "source row"],
    "supplier_code": ["код поставщика", "поставщик (код)", "supplier code"],
    "name": ["наименование", "название", "product name", "product name (english)", "name"],
    "cas": ["cas", "cas-номер", "cas no."],
    "linear_formula": ["линейная формула", "formula"],
    "purity": ["чистота", "purity"],
    "packing_value": ["фасовка", "объём фасовки", "packing value"],
    "packing_unit": ["единица фасовки", "packing unit"],
    "unit_price": ["цена", "цена за единицу", "unit price", "price"],
    "currency": ["валюта", "currency"],
    "delivery_days": ["срок поставки, дней", "срок поставки", "delivery days"],
    "product_group": ["товарная группа", "группа товаров", "группа", "код группы", "product group", "product_group"],
    "storage_temperature": ["температурный режим", "температура", "storage temperature", "temperature", "storage_temperature"],
    "transport_hazard": ["un (опасность)", "un", "опасность", "un number", "hazard", "transport_hazard"],
}
UNITS = {
    "шт": "pcs",
    "шт.": "pcs",
    "pcs": "pcs",
    "set": "pcs",
    "pack": "pcs",
    "g": "g",
    "kg": "kg",
    "mg": "mg",
    "ml": "ml",
    "l": "l",
    "г": "g",
    "мл": "ml",
}
MAX_ROWS = 10000


def read_table(data: bytes, filename: str, *, sheet_name: str | None = None):
    extension = Path(filename).suffix.lower()
    if extension == ".xlsx":
        try:
            with ZipFile(io.BytesIO(data)) as archive:
                files = archive.infolist()
                if (
                    len(files) > 10000
                    or sum(f.file_size for f in files) > 100 * 1024 * 1024
                    or any("vbaProject" in f.filename for f in files)
                ):
                    raise DomainError("IMPORT_UNSAFE", "Файл слишком большой или содержит макросы", 422)
            book = load_workbook(io.BytesIO(data), read_only=True, data_only=False, keep_links=False)
        except (BadZipFile, ValueError, KeyError, OSError):
            raise DomainError("IMPORT_INVALID_XLSX", "Не удалось прочитать XLSX", 422) from None
        try:
            sheet = book[sheet_name] if sheet_name and sheet_name in book.sheetnames else book.active
            if (sheet.max_row or 0) > MAX_ROWS + 1 or (sheet.max_column or 0) > 100:
                raise DomainError("IMPORT_LIMIT", "Максимум 10 000 строк и 100 столбцов", 422)
            matrix = []
            for cells in sheet.iter_rows():
                if len(matrix) > MAX_ROWS or len(cells) > 100:
                    raise DomainError("IMPORT_LIMIT", "Максимум 10 000 строк и 100 столбцов", 422)
                if any(cell.data_type == "f" for cell in cells):
                    raise DomainError("IMPORT_FORMULA", "Вставьте значения вместо формул", 422)
                matrix.append([string_value(cell) for cell in cells])
        finally:
            book.close()
    elif extension in (".txt", ".tsv", ".csv"):
        try:
            text = data.decode("utf-8-sig")
        except UnicodeDecodeError:
            raise DomainError("IMPORT_ENCODING", "Сохраните текст в UTF-8", 422) from None
        lines = text.strip().splitlines()
        if lines and lines[0].strip().startswith("|") and "\t" not in lines[0]:
            matrix = [
                [value.strip() for value in line.strip().strip("|").split("|")]
                for line in lines
                if line.strip()
            ]
            if len(matrix) > 1 and all(re.fullmatch(r":?-+:?", cell.replace(" ", "")) for cell in matrix[1]):
                matrix.pop(1)
        else:
            delimiter = (
                "\t"
                if "\t" in (lines[0] if lines else "")
                else ";"
                if ";" in (lines[0] if lines else "")
                else ","
            )
            matrix = list(csv.reader(io.StringIO(text), delimiter=delimiter, strict=True))
    else:
        raise DomainError("IMPORT_TYPE", "Поддерживаются XLSX, TSV, CSV и TXT", 422)
    if not matrix or len(matrix) < 2:
        raise DomainError("IMPORT_EMPTY", "Нужна строка заголовков и хотя бы одна позиция", 422)
    if len(matrix) > MAX_ROWS + 1 or len(matrix[0]) > 100:
        raise DomainError("IMPORT_LIMIT", "Максимум 10 000 строк и 100 столбцов", 422)
    columns = [str(value).strip() for value in matrix[0]]
    while (
        columns
        and not columns[-1]
        and all(len(row) <= len(columns) - 1 or not row[len(columns) - 1] for row in matrix[1:])
    ):
        columns.pop()
    if not columns or any(not col or len(col) > 250 for col in columns) or len(set(columns)) != len(columns):
        raise DomainError("IMPORT_HEADERS", "Заголовки должны быть заполнены и не повторяться", 422)
    rows = []
    for row in matrix[1:]:
        if not any(row):
            continue
        if any(len(str(cell)) > 10000 for cell in row) or any(row[len(columns) :]):
            raise DomainError("IMPORT_CELL", "Проверьте размер ячеек и число столбцов", 422)
        rows.append([str(row[i]) if i < len(row) else "" for i in range(len(columns))])
    if not rows:
        raise DomainError("IMPORT_EMPTY", "В таблице нет позиций", 422)
    return columns, rows


def infer_mapping(columns, mapping, kind):
    keys = (
        QUOTE_COLUMNS
        if kind == "quotes"
        else {key: key for key in ("description", "article", "quantity", "unit", "packaging", "cas", "rfq_group")}
    )
    if not isinstance(mapping, dict) or any(
        key not in keys or not isinstance(value, str) or value and value not in columns
        for key, value in mapping.items()
    ):
        raise DomainError("IMPORT_MAPPING", "Выберите существующие столбцы таблицы", 422)
    result = {}
    for key in keys:
        if key in mapping:
            result[key] = mapping[key]
        else:
            result[key] = next((col for col in columns if " ".join(col.casefold().split()) in ALIASES.get(key, [])), "")
    if kind == "items" and "rfq_group" not in mapping:
        explicit = next((col for col in columns if " ".join(col.casefold().split()) in ALIASES["rfq_group"][:-2]), "")
        if explicit:
            result["rfq_group"] = explicit
    if kind == "items" and not result.get("description"):
        result["description"] = next((col for col in columns if col != result["rfq_group"]), "")
    if kind == "items" and result["rfq_group"] and any(
        col == result["rfq_group"] for key, col in result.items() if key != "rfq_group"
    ):
        raise DomainError("IMPORT_MAPPING", "Для группы отправки выберите отдельный столбец", 422)
    return result


def values_for(columns, row, mapping):
    raw = dict(zip(columns, row, strict=True))
    return {key: raw.get(col, "").strip() for key, col in mapping.items()}


def optional(value):
    return None if value.strip() in ("", "0", "0.0", "0,0") else value.strip()


def group_reference(value):
    return " ".join(value.split()).casefold()


def decimal(value, *, positive=False, whole=False, places=8):
    try:
        number = Decimal(value.replace("\u00a0", "").replace(" ", "").replace(",", "."))
        if (
            not number.is_finite()
            or number < 0
            or positive
            and number <= 0
            or whole
            and number != number.to_integral_value()
        ):
            raise ValueError
        if (
            number.as_tuple().exponent < -places
            or len(number.as_tuple().digits) > 24
            or number >= Decimal("1e16")
        ):
            raise ValueError
        return str(number)
    except (InvalidOperation, ValueError):
        raise ValueError(
            "Укажите корректное " + ("положительное целое число" if whole else "число")
        ) from None


def request_plan(columns, rows, mapping):
    plan = []
    for i, row in enumerate(rows, 2):
        values = values_for(columns, row, mapping)
        errors = []
        fields = {key: value or None for key, value in values.items() if key != "quantity"}
        fields["description"] = fields.get("description") or " / ".join(
            cell for col, cell in zip(columns, row, strict=True) if cell and col != mapping.get("rfq_group")
        )[:10000]
        quantity = values.get("quantity", "")
        if quantity:
            match = re.fullmatch(r"([\d.,\s]+)\s*([^\d.,\s]+)?", quantity)
            if match:
                try:
                    fields["quantity"] = decimal(match[1], positive=True, places=6)
                    fields["unit"] = UNITS.get(
                        (fields.get("unit") or match[2] or "pcs").casefold(), fields.get("unit") or match[2]
                    )
                except ValueError:
                    pass  # Raw client wording remains available even when it is not a number.
        try:
            fields = ItemInput(**fields).model_dump(mode="json")
        except ValueError as exc:
            errors.append(str(exc))
        plan.append(
            {"row_number": i, "action": "error" if errors else "checked", "data": fields, "errors": errors}
        )
    return plan


def words(value) -> list[str]:
    return re.findall(r"[0-9a-zа-яё]+", (value or "").casefold())


def compact(value) -> str:
    return "".join(words(value))


def packing_key(value, unit) -> str:
    """«125 mg», «125.0 MG» and «125 мг» alike, to compare a quoted packing with the one asked for."""
    try:
        amount = format(Decimal(str(value).replace(",", ".")).normalize(), "f")
    except (InvalidOperation, ValueError):
        return ""
    return compact(f"{amount} {UNITS.get((unit or '').casefold(), unit or '')}")


class Positions:
    """Matches a quote row to the request position of the same product.

    Business remark of 21 October 2026: a supplier numbers the rows of its own quote, so «Позиция заявки» 2 of
    Beijing Asnail was the density bottle, which the request holds as position 4. The product decides; the
    number in the file only settles a tie between positions of the same product.
    """

    def __init__(self, db, items: list[RequestItem]):
        self.items = items
        products = {n.id: n for n in db.scalars(select(Nomenclature).where(
            Nomenclature.id.in_([item.nomenclature_id for item in items if item.nomenclature_id])))}
        packs = {p.id: p for p in db.scalars(select(Packing).where(
            Packing.id.in_([item.packing_id for item in items if item.packing_id])))}
        self.facts = {}
        for item in items:
            product = products.get(item.nomenclature_id)
            pack = packs.get(item.packing_id)
            self.facts[item.id] = {
                "nomenclature_id": item.nomenclature_id,
                "cas": {compact(value) for value in (item.cas, product and product.cas) if compact(value)},
                "articles": {compact(value) for value in (item.article, product and product.article)
                             if len(compact(value)) >= 4},
                "names": [words(value) for value in (item.description, product and product.name) if words(value)],
                "packings": {key for key in (packing_key(pack.value, pack.unit) if pack else "",
                                             compact(item.packaging)) if key},
            }

    def score(self, item: RequestItem, row: dict) -> tuple[int, int]:
        """(3 — the same nomenclature, CAS or article; 2 — the same name or one article within the other;
        1 — the shorter name within the longer; 0 — nothing in common, and 1 when the packing agrees)."""
        facts = self.facts[item.id]
        packing = int(bool(row["packing"]) and row["packing"] in facts["packings"])
        if row["nomenclature_id"] and row["nomenclature_id"] == facts["nomenclature_id"]:
            return 3, packing
        if facts["cas"] & row["cas"] or facts["articles"] & row["articles"]:
            return 3, packing
        if any(min(len(a), len(b)) >= 5 and (a in b or b in a) for a in facts["articles"] for b in row["articles"]):
            return 2, packing
        if any(a == b for a in facts["names"] for b in row["names"]):
            return 2, packing
        for a in facts["names"]:
            for b in row["names"]:
                short, long = sorted((a, b), key=len)
                if set(short) <= set(long) and max(map(len, short)) >= 5:
                    return 1, packing
        return 0, packing

    def match(self, row: dict, stated: int | None) -> tuple[RequestItem | None, int | None]:
        """The position of the row and the number the file stated, when the product moved the row elsewhere."""
        scores = {item.id: self.score(item, row) for item in self.items}
        best = max(scores.values(), default=(0, 0))
        leaders = [item for item in self.items if scores[item.id] == best]
        if stated:
            named = self.items[stated - 1]
            if scores[named.id][0] and scores[named.id][0] == best[0]:
                return named, None
            if best[0] < 2:
                return named, None  # The product cannot be told apart: the number in the file stands.
            if len(leaders) > 1:
                numbers = ", ".join(str(self.items.index(item) + 1) for item in leaders)
                raise ValueError(f"В позиции заявки {stated} другой товар, а этот совпадает с позициями {numbers}. "
                                 "Укажите номер нужной позиции")
            return leaders[0], stated
        if best[0] < 2:
            return None, None
        if len(leaders) > 1:
            raise ValueError("Укажите номер позиции заявки: товар совпадает с несколькими строками")
        return leaders[0], None


def quote_plan(db, request_id, columns, rows, mapping, catalog_write=True, include_quote_only=False):
    """Checks every quote row; a group named in the file reclassifies the nomenclature it names.

    Without the right to change the catalogue, a file may only classify a nomenclature that is still
    without a group or in «Другое»; moving it from another group needs that right.
    """
    item_query = select(RequestItem).where(
        RequestItem.request_id == request_id, RequestItem.archived.is_(False)
    )
    if not include_quote_only:
        item_query = item_query.where(RequestItem.quote_only.is_(False))
    items = list(db.scalars(item_query.order_by(RequestItem.created_at, RequestItem.id)))
    catalogue = defaultdict(list)
    for n in db.scalars(select(Nomenclature)):
        if n.article:
            catalogue[n.article.strip().casefold()].append(n)
    packings = defaultdict(list)
    for p in db.scalars(select(Packing).where(Packing.active.is_(True))):
        packings[p.nomenclature_id].append(p)
    suppliers = {
        str(s.internal_code): s
        for s in db.scalars(
            select(Counterparty).where(
                Counterparty.kind.in_(["supplier", "both"]),
                Counterparty.archived.is_(False),
                Counterparty.client_base == "working",
            )
        )
    }
    currencies = {c.code: c for c in db.scalars(select(Currency).where(Currency.active.is_(True)))}
    product_groups = {group.id: group for group in db.scalars(select(ProductGroup))}
    group_names = defaultdict(dict)
    for group in product_groups.values():
        for reference in (group.name, group.slug, str(group.internal_code)):
            group_names[group_reference(reference)][group.id] = group

    def resolve_group(reference):
        matches = list(group_names[group_reference(reference)].values())
        active = [group for group in matches if group.active]
        if len(active) > 1:
            raise ValueError("Товарная группа неоднозначна. Укажите её уникальный код из справочника")
        if not active:
            raise ValueError(
                "Товарная группа неактивна" if matches else "Товарная группа не найдена в справочнике"
            )
        return active[0]

    seen = set()
    new_definitions = {}
    regrouped = {}
    filled_makers = {}
    transport_definitions = {}
    positions = Positions(db, items)
    plan = []
    for i, raw in enumerate(rows, 2):
        values = values_for(columns, raw, mapping)
        errors = []
        data = {key: optional(value) for key, value in values.items()}
        entry = {"row_number": i, "action": "error", "data": data, "errors": errors}
        try:
            article = values.get("article", "")
            if not article or len(article) > 150:
                raise ValueError("Укажите артикул (до 150 символов), сохраняя начальные нули")
            data["article"] = article
            matches = catalogue[article.casefold()]
            if len(matches) > 1:
                raise ValueError("Артикул неоднозначен: в номенклатуре несколько совпадений")
            n = matches[0] if matches else None
            if n and not n.active:
                raise ValueError("Номенклатура с этим артикулом неактивна")
            s = suppliers.get(values.get("supplier_code", ""))
            if not s:
                raise ValueError("Код действующего поставщика не найден. Создайте поставщика в справочнике")
            c = currencies.get(values.get("currency", "").upper())
            if not c:
                raise ValueError("Валюта не найдена в справочнике")
            data["supplier_id"], data["currency_id"] = s.id, c.id
            data["supplier_name"] = s.name
            data["quantity"] = decimal(values.get("quantity", ""), positive=True, whole=True, places=6)
            data["unit_price"] = decimal(values.get("unit_price", ""))
            days = decimal(values.get("delivery_days", ""), whole=True)
            if Decimal(days) > 2147483647:
                raise ValueError("Срок поставки слишком большой")
            data["delivery_days"] = int(Decimal(days))
            source_row = values.get("source_row", "")
            if source_row and (not source_row.isdigit() or not 1 <= int(source_row) <= len(items)):
                raise ValueError("Номер позиции заявки не найден")
            product = {
                "nomenclature_id": n.id if n else None,
                "cas": {compact(value) for value in (data.get("cas"), n and n.cas) if compact(value)},
                "articles": {compact(value) for value in (article, n and n.article) if len(compact(value)) >= 4},
                "names": [words(value) for value in (data.get("name"), n and n.name) if words(value)],
                "packing": packing_key(data.get("packing_value"), data.get("packing_unit"))
                if data.get("packing_value") else "",
            }
            matched, stated = positions.match(product, int(source_row) if source_row else None)
            source = matched or RequestItem(quantity=Decimal(data["quantity"]), unit="pcs")
            if matched:
                data["source_position"] = items.index(matched) + 1
                data["source_description"] = matched.description
            if stated:
                data["source_position_stated"] = stated
            identity = (s.id, source.id, article.casefold(), data.get("packing_value"), data.get("packing_unit"))
            if identity in seen:
                raise ValueError("Позиция заявки повторяется для одного поставщика")
            seen.add(identity)
            data["source_request_item_id"], data["source_version"] = source.id, source.version
            data["nomenclature_id"] = n.id if n else None
            selected_group = resolve_group(data["product_group"]) if data.get("product_group") else None
            if n:
                group = product_groups.get(n.product_group_id)
                # The group stated in the quote wins over the catalogue: «Стандартные образцы» chosen in
                # the file must not stay «Другое» because the article was once imported without a group.
                if selected_group and selected_group.id != n.product_group_id:
                    if group and group.slug != "other" and not catalog_write:
                        raise ValueError(
                            f"Номенклатура в группе «{group.name}». Изменить группу может сотрудник "
                            "с правом «Изменение каталога»"
                        )
                    data["product_group_changed"] = True
                    data["product_group_previous"] = group.name if group else None
                    group = selected_group
                if selected_group and regrouped.setdefault(n.id, selected_group.id) != selected_group.id:
                    raise ValueError("Для одного артикула в файле указаны разные товарные группы")
            elif selected_group:
                group = selected_group
            elif source.product_group_id:
                group = product_groups.get(source.product_group_id)
            else:
                group = next((group for group in product_groups.values() if group.slug == "other"), None)
            if (not n or n.product_group_id) and (not group or not group.active):
                raise ValueError("Выберите действующую товарную группу")
            data["product_group_id"] = group.id if group else None
            data["product_group_name"] = group.name if group else None
            data["product_group_slug"] = group.slug if group else None
            # The calculator and commercial documents use this same system group for chromatography columns.
            data["requires_transport"] = not group or group.slug != "columns"
            if not n:
                if not data.get("name"):
                    raise ValueError("Для новой номенклатуры заполните наименование")
                limits = {"name": 250, "manufacturer": 250, "cas": 30, "linear_formula": 500, "purity": 200}
                if any(len(data.get(key) or "") > limit for key, limit in limits.items()):
                    raise ValueError("Слишком длинное описание новой номенклатуры")
                # The manufacturer is a registry number or a spelling; a new spelling joins the registry.
                maker = find_manufacturer(db, data.get("manufacturer"))
                if maker:
                    data["manufacturer"], data["manufacturer_id"] = maker.name, maker.id
                elif (data.get("manufacturer") or "").isdigit():
                    raise ValueError(f"Производителя с номером {data['manufacturer']} нет в реестре")
                else:
                    data["manufacturer_id"] = None
                    data["manufacturer_new"] = bool(data.get("manufacturer"))
            elif n.manufacturer_id or n.manufacturer:
                data["manufacturer"], data["manufacturer_id"] = n.manufacturer, n.manufacturer_id
            else:
                # Business remark of 21 October 2026: a nomenclature created without a manufacturer takes
                # the one a later quote names, like a group still «Другое».
                stated_maker = data.get("manufacturer")
                maker = find_manufacturer(db, stated_maker)
                if maker:
                    data["manufacturer"], data["manufacturer_id"] = maker.name, maker.id
                elif (stated_maker or "").isdigit():
                    raise ValueError(f"Производителя с номером {stated_maker} нет в реестре")
                else:
                    data["manufacturer_id"] = None
                    data["manufacturer_new"] = bool(stated_maker)
                if stated_maker:
                    data["manufacturer_filled"] = True
                    spelling = data["manufacturer_id"] or normalized(stated_maker)
                    if filled_makers.setdefault(n.id, spelling) != spelling:
                        raise ValueError("Для одного артикула в файле указаны разные производители")
            existing_packings = packings[n.id] if n else []
            packing = None
            if data.get("packing_value"):
                data["packing_value"] = decimal(data["packing_value"], positive=True, places=6)
                data["packing_unit"] = UNITS.get(
                    (data.get("packing_unit") or "").casefold(), data.get("packing_unit")
                )
                if data["packing_unit"] not in ("g", "kg", "mg", "l", "ml", "pcs"):
                    raise ValueError("Укажите единицу фасовки: g, kg, mg, l, ml или pcs")
                packing = next(
                    (
                        p
                        for p in existing_packings
                        if p.value == Decimal(data["packing_value"]) and p.unit == data["packing_unit"]
                    ),
                    None,
                )
            else:
                packing = next((p for p in existing_packings if p.id == source.packing_id), None)
                if not packing and len(existing_packings) > 1:
                    raise ValueError("Укажите фасовку: у номенклатуры несколько вариантов")
                packing = packing or (existing_packings[0] if existing_packings else None)
                data["packing_value"], data["packing_unit"] = (
                    (str(packing.value), packing.unit) if packing else ("1", "pcs")
                )
            data["packing_id"] = packing.id if packing else None
            source_quantity = source.quantity
            if source_quantity is not None and source.unit and source.unit != "pcs":
                try:
                    source_quantity = convert(source_quantity, source.unit, data["packing_unit"]) / Decimal(
                        data["packing_value"]
                    )
                except DomainError:
                    raise ValueError(
                        "Единица потребности не соответствует фасовке. Уточните позицию заявки"
                    ) from None
            data["source_quantity"] = decimal(
                str(source_quantity if source_quantity is not None else data["quantity"]),
                positive=True,
                whole=True,
                places=6,
            )
            for key, normalizer in (("storage_temperature", storage_temperature),
                                    ("transport_hazard", transport_hazard)):
                stated = values.get(key, "").strip()
                data[key] = normalizer(stated if stated else getattr(n, key, None))
            missing = [label for key, label in (("storage_temperature", "температурный режим"),
                                               ("transport_hazard", "UN (опасность)")) if not data[key]]
            if data["requires_transport"] and missing:
                raise ValueError("Для товара, кроме колонки, заполните: " + ", ".join(missing))
            transport_values = tuple(data[key] for key in ("storage_temperature", "transport_hazard"))
            if n:
                if transport_definitions.setdefault(n.id, transport_values) != transport_values:
                    raise ValueError("Для одного артикула указаны разные температурные режимы или опасность")
                data["transport_properties_changed"] = any(
                    data[key] != getattr(n, key) for key in ("storage_temperature", "transport_hazard"))
                if data["transport_properties_changed"] and not catalog_write:
                    raise ValueError("Дополнить или изменить температурный режим и UN номенклатуры может "
                                     "сотрудник с правом «Изменение каталога»")
            if not n:
                definition = {
                    key: data.get(key) for key in ("name", "cas", "linear_formula", "purity", "product_group_id",
                                                   "storage_temperature", "transport_hazard")
                }
                definition["manufacturer"] = data["manufacturer_id"] or normalized(data.get("manufacturer") or "")
                old = new_definitions.setdefault(article.casefold(), definition)
                if old != definition:
                    raise ValueError("Для одного нового артикула указаны разные характеристики")
            entry["action"] = "checked" if n else "create_nomenclature"
        except ValueError as exc:
            errors.append(str(exc))
        plan.append(entry)
    return plan


def regroup_nomenclatures(db, user, batch):
    """Moves existing nomenclatures to the group their quote rows name (checked by quote_plan)."""
    for entry in batch.plan:
        data = entry["data"]
        if not data.get("product_group_changed"):
            continue
        n = lock(db, Nomenclature, data["nomenclature_id"])
        if n.product_group_id == data["product_group_id"]:
            continue
        before = serialize(n)
        n.product_group_id = data["product_group_id"]
        n.version += 1
        audit(db, user, "nomenclature", n.id, "product_group", before, serialize(n),
              reason=f"Товарная группа из файла квот {batch.source_name}")


def fill_manufacturers(db, user, batch) -> set[str]:
    """Gives the nomenclatures still without a manufacturer the one their quote rows name (see quote_plan)."""
    created = set()
    for entry in batch.plan:
        data = entry["data"]
        if not data.get("manufacturer_filled") or not data.get("nomenclature_id"):
            continue
        n = lock(db, Nomenclature, data["nomenclature_id"])
        if n.manufacturer_id or n.manufacturer:
            continue
        before = serialize(n)
        fields = manufacturer_fields(db, user, {"manufacturer": data["manufacturer"],
                                                "manufacturer_id": data["manufacturer_id"]})
        if data.get("manufacturer_new"):
            created.add(fields["manufacturer_id"])
        n.manufacturer, n.manufacturer_id = fields["manufacturer"], fields["manufacturer_id"]
        n.version += 1
        audit(db, user, "nomenclature", n.id, "manufacturer", before, serialize(n),
              reason=f"Производитель из файла квот {batch.source_name}")
    return created


def fill_transport_properties(db, user, batch):
    """Apply only the explicit, reviewed catalogue changes of a checked import."""
    updated = set()
    for entry in batch.plan:
        data = entry["data"]
        identifier = data.get("nomenclature_id")
        if not identifier or identifier in updated or not data.get("transport_properties_changed"):
            continue
        require_permission(db, user, "catalog.write")
        n = lock(db, Nomenclature, identifier)
        before = serialize(n)
        for key in ("storage_temperature", "transport_hazard"):
            setattr(n, key, data[key])
        n.version += 1
        updated.add(identifier)
        audit(db, user, "nomenclature", n.id, "transport_properties", before, serialize(n),
              reason=f"Параметры из файла квот {batch.source_name}")


def live_quotes(db, batch) -> bool:
    """Whether a completed quote import still has a quote that is not deleted."""
    ids = (batch.result or {}).get("quote_sheet_ids") or []
    return not ids or bool(db.scalar(select(QuoteSheet.id).where(QuoteSheet.id.in_(ids),
                                                                 QuoteSheet.archived.is_(False)).limit(1)))


def uncovered_positions(db, request_id, plan):
    """Request positions (by their number) that no row of the quote file refers to."""
    items = db.scalars(
        select(RequestItem.id)
        .where(RequestItem.request_id == request_id, RequestItem.archived.is_(False), RequestItem.quote_only.is_(False))
        .order_by(RequestItem.created_at, RequestItem.id)
    ).all()
    covered = {row["data"].get("source_request_item_id") for row in plan}
    return {"request_positions": len(items),
            "missing_positions": [number for number, item_id in enumerate(items, 1) if item_id not in covered]}


def summarize(plan):
    return {
        "total": len(plan),
        "checked": sum(row["action"] == "checked" for row in plan),
        "create_nomenclature": sum(row["action"] == "create_nomenclature" for row in plan),
        "new_manufacturers": len({normalized(row["data"]["manufacturer"]) for row in plan
                                  if row["data"].get("manufacturer_new") and not row["errors"]}),
        "errors": sum(bool(row["errors"]) for row in plan),
    }


def batch_view(batch):
    return {**serialize(batch), "rows": batch.plan[:100], "plan": None, "preview_limit": 100}


@router.post("/requests/{request_id}/table-imports/preview")
def preview(
    request_id: str,
    kind: str = Form("items"),
    price_reduction_id: str | None = Form(None),
    file: UploadFile = File(),
    mapping: str = Form("{}"),
    user: User = Depends(current_user),
    db: Session = Depends(get_db, scope="function"),
):
    if kind not in ("items", "quotes"):
        raise DomainError("IMPORT_KIND", "Неизвестный вид импорта", 422)
    request = check_request(db, user, request_id, "quotes.write" if kind == "quotes" else "requests.write")
    if request.archived:
        raise DomainError("REQUEST_ARCHIVED", "Заявка в архиве", 409)
    if kind == "quotes":
        require_permission(db, user, "finance.purchase.read", request_id)
    if price_reduction_id and kind != "quotes":
        raise DomainError("IMPORT_KIND", "Снижение цены загружается только вместе с квотами", 422)
    reduction = reduction_for_import(db, user, request_id, price_reduction_id)
    content = file.file.read(settings.max_file_size + 1)
    if len(content) > settings.max_file_size:
        raise DomainError("FILE_TOO_LARGE", "Файл превышает допустимый размер", 413)
    if kind == "quotes" and not (file.filename or "").lower().endswith(".xlsx"):
        raise DomainError("IMPORT_TYPE", "Квоты загружаются из XLSX", 422)
    try:
        chosen = json.loads(mapping)
        columns, rows = read_table(
            content, file.filename or "", sheet_name="Квоты" if kind == "quotes" else None
        )
    except (json.JSONDecodeError, csv.Error):
        raise DomainError(
            "IMPORT_INVALID", "Проверьте формат таблицы и сопоставление столбцов", 422
        ) from None
    chosen = infer_mapping(columns, chosen, kind)
    plan = (
        quote_plan(db, request_id, columns, rows, chosen, can(db, user, "catalog.write"),
                   include_quote_only=bool(reduction))
        if kind == "quotes"
        else request_plan(columns, rows, chosen)
    )
    attach_reduction_plan(db, reduction, plan)
    batch = TableImport(
        request_id=request_id,
        author_id=user.id,
        kind=kind,
        source_name=Path(file.filename).name[:250],
        file_metadata={
            **put_file(content, Path(file.filename).suffix.lstrip(".")),
            **({"price_reduction_id": reduction.id} if reduction else {}),
        },
        columns=columns,
        rows=rows,
        mapping=chosen,
        plan=plan,
        summary={**summarize(plan), **(uncovered_positions(db, request_id, plan) if kind == "quotes" else {})},
    )
    if kind == 'items' and Path(file.filename or '').suffix.lower() == '.xlsx':
        # Retain row references to the immutable original instead of duplicating style XML per item.
        source_book = load_workbook(io.BytesIO(content), read_only=True, data_only=False, keep_links=False)
        try:
            source_sheet = source_book.active
            batch.file_metadata = {**batch.file_metadata, 'source_sheet': source_sheet.title,
                                   'source_rows': [index for index, cells in enumerate(
                                       source_sheet.iter_rows(min_row=2), 2)
                                       if any(string_value(cell) for cell in cells)]}
        finally:
            source_book.close()
    db.add(batch)
    db.flush()
    audit(db, user, "table_import", batch.id, "preview", after=batch.summary)
    return batch_view(batch)


def renumbered(plan: list[dict], batch) -> list[dict]:
    """Rows keep the numbers of the file after some were removed from the check (see remove_rows)."""
    numbers = (batch.file_metadata or {}).get("row_numbers")
    if numbers:
        for entry, number in zip(plan, numbers, strict=True):
            entry["row_number"] = number
    return plan


class RemoveRows(Input):
    row_numbers: list[int] = Field(min_length=1, max_length=10000)


class RowTransportInput(Input):
    version: int = Field(ge=1)
    row_number: int = Field(ge=2, le=MAX_ROWS + 1)
    storage_temperature: str = Field(default="", max_length=80)
    transport_hazard: str = Field(default="", max_length=32)


@router.post("/requests/{request_id}/table-imports/{batch_id}/transport")
def update_row_transport(
    request_id: str, batch_id: str, body: RowTransportInput,
    user: User = Depends(current_user), db: Session = Depends(get_db, scope="function"),
):
    """Complete a legacy file in its preview, without writing quotes or catalogue entries yet."""
    owned_batch(db, user, request_id, batch_id)
    batch = lock(db, TableImport, batch_id)
    check_version(batch, body.version)
    if batch.kind != "quotes" or batch.status != "preview":
        raise DomainError("IMPORT_DONE", "Параметры можно изменить только в проверке файла квот", 409)
    numbers = (batch.file_metadata or {}).get("row_numbers") or [entry["row_number"] for entry in batch.plan]
    if body.row_number not in numbers:
        raise DomainError("IMPORT_ROWS", "Строка не найдена в проверенном файле", 422, field="row_number")
    row_index = numbers.index(body.row_number)
    columns, mapping = list(batch.columns), dict(batch.mapping)
    rows = [list(row) for row in batch.rows]
    for key in ("storage_temperature", "transport_hazard"):
        column = mapping.get(key) or QUOTE_COLUMNS[key]
        if column not in columns:
            columns.append(column)
            for row in rows:
                row.append("")
        mapping[key] = column
        rows[row_index][columns.index(column)] = getattr(body, key).strip()
    batch.columns, batch.mapping, batch.rows = columns, mapping, rows
    plan = renumbered(quote_plan(
        db, request_id, columns, rows, mapping, can(db, user, "catalog.write"),
        include_quote_only=bool((batch.file_metadata or {}).get("price_reduction_id"))
    ), batch)
    reduction = reduction_for_import(
        db, user, request_id, (batch.file_metadata or {}).get("price_reduction_id")
    )
    batch.plan = attach_reduction_plan(db, reduction, plan)
    batch.summary = {**summarize(batch.plan), **uncovered_positions(db, request_id, batch.plan)}
    batch.version += 1
    audit(db, user, "table_import", batch.id, "transport_edited",
          after={"row_number": body.row_number, "storage_temperature": body.storage_temperature,
                 "transport_hazard": body.transport_hazard, **batch.summary})
    return batch_view(batch)


@router.post("/requests/{request_id}/table-imports/{batch_id}/remove-rows")
def remove_rows(
    request_id: str,
    batch_id: str,
    body: RemoveRows,
    user: User = Depends(current_user),
    db: Session = Depends(get_db, scope="function"),
):
    """Business remark of 13 November 2026: rows of the checked file that should not get into the request are
    removed before it is written. The check runs again on the rest; the rows keep their numbers in the file."""
    owned_batch(db, user, request_id, batch_id)
    batch = lock(db, TableImport, batch_id)
    if batch.status != "preview":
        raise DomainError("IMPORT_DONE", "Файл уже записан в заявку", 409)
    numbers = batch.file_metadata.get("row_numbers") or [entry["row_number"] for entry in batch.plan]
    drop = set(body.row_numbers) & set(numbers)
    if not drop:
        raise DomainError("IMPORT_ROWS", "Таких строк нет в проверенном файле", 422, field="row_numbers")
    keep = [index for index, number in enumerate(numbers) if number not in drop]
    if not keep:
        raise DomainError("IMPORT_ROWS", "Нельзя убрать все строки: закройте окно без записи", 422,
                          field="row_numbers")
    rows = [batch.rows[index] for index in keep]
    metadata = {**batch.file_metadata, "row_numbers": [numbers[index] for index in keep]}
    if metadata.get("source_rows"):
        metadata["source_rows"] = [metadata["source_rows"][index] for index in keep]
    batch.rows, batch.file_metadata = rows, metadata
    plan = renumbered(
        quote_plan(db, request_id, batch.columns, rows, batch.mapping, can(db, user, "catalog.write"),
                   include_quote_only=bool((batch.file_metadata or {}).get("price_reduction_id")))
        if batch.kind == "quotes" else request_plan(batch.columns, rows, batch.mapping),
        batch,
    )
    reduction = reduction_for_import(
        db, user, request_id, (batch.file_metadata or {}).get("price_reduction_id")
    )
    batch.plan = attach_reduction_plan(db, reduction, plan)
    batch.summary = {**summarize(plan), **(uncovered_positions(db, request_id, plan) if batch.kind == "quotes" else {})}
    batch.version += 1
    audit(db, user, "table_import", batch.id, "rows_removed", after={"row_numbers": sorted(drop), **batch.summary})
    return batch_view(batch)


def owned_batch(db, user, request_id, batch_id):
    batch = db.get(TableImport, batch_id)
    if not batch or batch.request_id != request_id or batch.author_id != user.id:
        raise DomainError("NOT_FOUND", "Импорт недоступен", 404)
    check_request(db, user, request_id, "quotes.write" if batch.kind == "quotes" else "requests.write")
    if batch.kind == "quotes":
        require_permission(db, user, "finance.purchase.read", request_id)
    return batch


@router.get("/requests/{request_id}/table-imports/{batch_id}/errors.xlsx")
def error_file(
    request_id: str, batch_id: str, user: User = Depends(current_user), db: Session = Depends(get_db, scope="function")
):
    batch = owned_batch(db, user, request_id, batch_id)
    require_permission(db, user, "exports.download", request_id)
    rows = [
        [entry["row_number"], "; ".join(entry["errors"]), *batch.rows[i]]
        for i, entry in enumerate(batch.plan)
        if entry["errors"]
    ]
    return Response(
        xlsx([["Строка", "Ошибки", *batch.columns], *rows]),
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    )


@router.get("/requests/{request_id}/quote-import/template.xlsx")
def quote_template(
    request_id: str,
    price_reduction_id: str | None = None,
    user: User = Depends(current_user),
    db: Session = Depends(get_db, scope="function"),
):
    check_request(db, user, request_id, "quotes.write")
    require_permission(db, user, "exports.download", request_id)
    reduction = reduction_for_import(db, user, request_id, price_reduction_id)
    rows = []
    item_query = select(RequestItem).where(
        RequestItem.request_id == request_id, RequestItem.archived.is_(False)
    )
    if not reduction:
        item_query = item_query.where(RequestItem.quote_only.is_(False))
    all_items = list(db.scalars(item_query.order_by(RequestItem.created_at, RequestItem.id)))
    selected = reduction.items if reduction else []
    items = [db.get(RequestItem, item["source_request_item_id"]) for item in selected] if reduction else all_items
    old_quotes = [db.get(QuoteItem, item["quote_item_id"]) for item in selected] if reduction else []
    for index, item in enumerate(items, 1):
        old = old_quotes[index - 1] if reduction else None
        n = db.get(Nomenclature, item.nomenclature_id) if item.nomenclature_id else None
        p = db.get(Packing, old.packing_id) if old else (db.get(Packing, item.packing_id) if item.packing_id else None)
        group_id = n.product_group_id if n else item.product_group_id
        group = db.get(ProductGroup, group_id) if group_id else None
        maker = db.get(Manufacturer, n.manufacturer_id) if n and n.manufacturer_id else None
        supplier = db.get(Counterparty, old.supplier_id) if old else None
        currency = db.get(Currency, old.currency_id) if old else None
        values = {
            "source_row": str(all_items.index(item) + 1),
            "supplier_code": str(supplier.internal_code) if supplier else "",
            "article": n.article if n else item.article,
            "name": n.name if n else item.description,
            # The registry number: the form names manufacturers by number.
            "manufacturer": str(maker.internal_code) if maker else (n.manufacturer if n else ""),
            "cas": n.cas if n else item.cas,
            "packing_value": p.value if p else "0",
            "packing_unit": p.unit if p else "0",
            "quantity": old.quantity if old else item.quantity,
            "unit_price": old.unit_price if old else "",
            "currency": currency.code if currency else "",
            "delivery_days": old.delivery_days if old else "",
            "product_group": group.name if group else "",
            "storage_temperature": n.storage_temperature if n else "",
            "transport_hazard": n.transport_hazard if n else "",
        }
        rows.append([values.get(key, "") for key in QUOTE_COLUMNS])
    book = load_workbook(io.BytesIO(xlsx([list(QUOTE_COLUMNS.values()), *rows])))
    sheet = book.active
    sheet.title = "Квоты"
    directory = book.create_sheet("Товарные группы")
    directory.append(["Товарная группа", "Код группы", "Системный код"])
    groups = list(
        db.scalars(select(ProductGroup).where(ProductGroup.active.is_(True)).order_by(ProductGroup.name))
    )
    for group in groups:
        directory.append([group.name, str(group.internal_code), group.slug])
    for row in directory:
        for cell in row:
            cell.data_type = "s"
            cell.number_format = "@"
    directory.column_dimensions["A"].width = 40
    directory.column_dimensions["B"].width = 28
    directory.freeze_panes = "A2"
    makers_sheet = book.create_sheet("Производители")
    makers_sheet.append(["Номер", "Производитель", "Зонтичный бренд", "Другие написания"])
    makers = list(db.scalars(select(Manufacturer).where(Manufacturer.merged_into_id.is_(None))
                             .order_by(Manufacturer.name)))
    umbrellas = {row.id: row.name for row in makers}
    spellings = defaultdict(list)
    for alias in db.scalars(select(ManufacturerAlias).order_by(ManufacturerAlias.name)):
        spellings[alias.manufacturer_id].append(alias.name)
    for row in makers:
        others = [name for name in spellings[row.id] if normalized(name) != normalized(row.name)]
        makers_sheet.append([str(row.internal_code), row.name, umbrellas.get(row.umbrella_id or "", ""),
                             ", ".join(others)])
    for row in makers_sheet:
        for cell in row:
            cell.data_type = "s"
            cell.number_format = "@"
    for letter, width in (("A", 10), ("B", 40), ("C", 30), ("D", 60)):
        makers_sheet.column_dimensions[letter].width = width
    makers_sheet.freeze_panes = "A2"
    maker_prompt = DataValidation(allow_blank=True)
    maker_prompt.showInputMessage = True
    maker_prompt.promptTitle = "Производитель новой номенклатуры"
    maker_prompt.prompt = ("Номер с листа «Производители» или название. Новое название добавит "
                           "производителя в реестр.")
    sheet.add_data_validation(maker_prompt)
    maker_column = sheet.cell(1, list(QUOTE_COLUMNS).index("manufacturer") + 1).column_letter
    maker_prompt.add(f"{maker_column}2:{maker_column}{MAX_ROWS + 1}")
    if groups:
        book.defined_names.add(
            DefinedName("QuoteProductGroups", attr_text=f"'Товарные группы'!$A$2:$A${len(groups) + 1}")
        )
        validation = DataValidation(type="list", formula1="QuoteProductGroups", allow_blank=True)
        validation.showInputMessage = True
        validation.promptTitle = "Группа новой номенклатуры"
        validation.prompt = "Выберите группу из списка или укажите её код с листа «Товарные группы»."
        # Codes and 0 are valid typed inputs too; the import preview validates every value.
        validation.showErrorMessage = False
        sheet.add_data_validation(validation)
        column = sheet.cell(1, list(QUOTE_COLUMNS).index("product_group") + 1).column_letter
        validation.add(f"{column}2:{column}{MAX_ROWS + 1}")
        sheet.column_dimensions[column].width = 40
    for key, prompt in (
        ("storage_temperature", "Температура или диапазон в °C: 2-8; -20; -70; 1-25. Неизвестное значение оставьте пустым и уточните."),
        ("transport_hazard", "Укажите UN, UN1234 либо явно «Не опасный». Не выбирайте «Не опасный», если данных нет."),
    ):
        index = list(QUOTE_COLUMNS).index(key) + 1
        letter = sheet.cell(1, index).column_letter
        sheet.column_dimensions[letter].width = 30
        sheet.column_dimensions[letter].number_format = "@"
        for row in range(2, max(2, len(rows) + 1) + 1):
            cell = sheet.cell(row, index)
            cell.number_format = "@"
            if cell.value is not None:
                cell.value, cell.data_type = str(cell.value), "s"
        message = DataValidation(allow_blank=True)
        message.showInputMessage = True
        message.promptTitle = "Обязательно, кроме колонок"
        message.prompt = prompt
        sheet.add_data_validation(message)
        message.add(f"{letter}2:{letter}{MAX_ROWS + 1}")
    instructions = book.create_sheet("Заполнение")
    column_group = next((group.name for group in groups if group.slug == "columns"), "Колонки")
    for line in [
        ["Параметр", "Правило"],
        ["Температурный режим", f"Для всех товаров, кроме группы «{column_group}»: температура или диапазон в °C, например 2-8; -20; -70; 1-25."],
        ["UN (опасность)", "Для всех товаров, кроме колонок: UN, номер UN1234 либо явно «Не опасный». Данные не выводятся из названия или CAS."],
        ["Неизвестные данные", "Не заполняйте предположениями. Уточните у поставщика; дополнить строку можно в окне проверки до записи квот."],
        ["Номенклатура", "Известные значения подставляются из справочника. Дополнение и изменение справочника требует права «Изменение каталога»."],
        ["Колонки", f"Освобождение определяется товарной группой «{column_group}», а не совпадением слова в названии товара."],
    ]:
        instructions.append(line)
    instructions.column_dimensions["A"].width = 28
    instructions.column_dimensions["B"].width = 120
    instructions.freeze_panes = "A2"
    stream = io.BytesIO()
    book.save(stream)
    book.close()
    return Response(
        stream.getvalue(),
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    )


@router.post("/requests/{request_id}/table-imports/{batch_id}/confirm")
def confirm(
    request_id: str,
    batch_id: str,
    body: Input,
    idempotency_key: str | None = Header(default=None),
    user: User = Depends(current_user),
    db: Session = Depends(get_db, scope="function"),
):
    owned_batch(db, user, request_id, batch_id)

    def operation():
        parent = lock(db, Request, request_id)
        batch = lock(db, TableImport, batch_id)
        if batch.status == "completed":
            return batch_view(batch)
        if parent.archived:
            raise DomainError("REQUEST_ARCHIVED", "Заявка в архиве", 409)
        if batch.summary["errors"]:
            raise DomainError("IMPORT_ERRORS", "Исправьте строки с ошибками и повторите проверку файла", 422)
        previous = db.scalars(
            select(TableImport).where(
                TableImport.request_id == request_id,
                TableImport.kind == batch.kind,
                TableImport.status == "completed",
                TableImport.id != batch.id,
            )
        )
        # Completing transport metadata in a legacy preview adds columns to its mapping;
        # these catalogue-only edits must not import the same price quotes a second time.
        transport_keys = {"storage_temperature", "transport_hazard"} if batch.kind == "quotes" else set()

        def quote_mapping(mapping):
            return {key: value for key, value in mapping.items() if value and key not in transport_keys}

        duplicate = next(
            (
                row
                for row in previous
                if (row.file_metadata["sha256"] == batch.file_metadata["sha256"]
                    or (batch.kind == "items" and row.columns == batch.columns and row.rows == batch.rows))
                and quote_mapping(row.mapping) == quote_mapping(batch.mapping)
                and (row.file_metadata or {}).get("price_reduction_id")
                == (batch.file_metadata or {}).get("price_reduction_id")
                # A file whose quotes were all deleted may be loaded again, e.g. to place its rows anew.
                and (batch.kind != "quotes" or live_quotes(db, row))
            ),
            None,
        )
        if duplicate:
            # The same file loaded again still corrects the groups and manufacturers it names; quotes are not
            # duplicated.
            if batch.kind == "quotes":
                if any(row["data"].get("transport_properties_changed") for row in batch.plan):
                    advisory(db, "catalog.article-import")
                    fresh = renumbered(quote_plan(
                        db, request_id, batch.columns, batch.rows, batch.mapping, can(db, user, "catalog.write"),
                        include_quote_only=bool((batch.file_metadata or {}).get("price_reduction_id"))
                    ), batch)
                    reduction = reduction_for_import(
                        db, user, request_id, (batch.file_metadata or {}).get("price_reduction_id")
                    )
                    attach_reduction_plan(db, reduction, fresh)
                    if fresh != batch.plan:
                        raise DomainError("IMPORT_STALE", "Данные изменились после проверки. Загрузите файл ещё раз", 409)
                regroup_nomenclatures(db, user, batch)
                fill_manufacturers(db, user, batch)
                fill_transport_properties(db, user, batch)
            batch.status = "completed"
            batch.result = {**duplicate.result, "already_imported": True}
            audit(db, user, "table_import", batch.id, "duplicate_skipped", after=batch.result)
            return batch_view(batch)
        created = 0
        if batch.kind == "items":
            for index, (entry, raw) in enumerate(zip(batch.plan, batch.rows, strict=True)):
                fields = structured_item_fields(db, ItemInput(**entry["data"]).model_dump())
                source_format = {}
                if batch.file_metadata.get('source_rows'):
                    source_format.update(import_id=batch.id, row_number=batch.file_metadata['source_rows'][index])
                if group_column := batch.mapping.get("rfq_group"):
                    source_format["rfq_group_column"] = group_column
                item = RequestItem(
                    request_id=request_id, **fields, source_columns=batch.columns, source_values=raw,
                    source_format=source_format,
                )
                db.add(item)
                db.flush()
                snapshot = serialize(item)
                db.add(RequestItemRevision(item_id=item.id, revision=1, snapshot=snapshot, author_id=user.id))
                audit(
                    db, user, "request_item", item.id, "imported", after=snapshot, reason=f"Импорт {batch.id}"
                )
        else:
            advisory(db, "catalog.article-import")
            fresh = renumbered(quote_plan(
                db, request_id, batch.columns, batch.rows, batch.mapping, can(db, user, "catalog.write"),
                include_quote_only=bool((batch.file_metadata or {}).get("price_reduction_id"))
            ), batch)
            reduction = reduction_for_import(
                db, user, request_id, (batch.file_metadata or {}).get("price_reduction_id")
            )
            attach_reduction_plan(db, reduction, fresh)
            if fresh != batch.plan:
                raise DomainError(
                    "IMPORT_STALE", "Данные изменились после проверки. Загрузите файл ещё раз", 409
                )
            regroup_nomenclatures(db, user, batch)
            filled_makers = fill_manufacturers(db, user, batch)
            fill_transport_properties(db, user, batch)
            if any(not row["data"]["nomenclature_id"] or not row["data"]["packing_id"] for row in fresh):
                require_permission(db, user, "catalog.write")
            groups = defaultdict(list)
            new_catalogue, new_packings, updated_sources = {}, {}, set()
            new_makers: set[str] = set(filled_makers)
            for entry in fresh:
                data = entry["data"]
                n_id = data["nomenclature_id"] or new_catalogue.get(data["article"].casefold())
                if not n_id:
                    fields = manufacturer_fields(db, user, {
                        key: data.get(key)
                        for key in ("name", "article", "manufacturer", "manufacturer_id", "cas", "linear_formula",
                                    "purity", "storage_temperature", "transport_hazard")
                    })
                    if data.get("manufacturer_new"):
                        new_makers.add(fields["manufacturer_id"])
                    n = Nomenclature(**fields, product_group_id=data["product_group_id"])
                    db.add(n)
                    db.flush()
                    n_id = n.id
                    new_catalogue[data["article"].casefold()] = n_id
                    created += 1
                    audit(db, user, "nomenclature", n.id, "imported", after=serialize(n))
                packing_id = data["packing_id"]
                packing_key = (n_id, str(Decimal(data["packing_value"]).normalize()), data["packing_unit"])
                if not packing_id:
                    packing_id = new_packings.get(packing_key)
                if not packing_id:
                    p = Packing(
                        nomenclature_id=n_id,
                        value=Decimal(data["packing_value"]),
                        unit=data["packing_unit"],
                        display_name=packing_name(Decimal(data["packing_value"]), data["packing_unit"]),
                    )
                    db.add(p)
                    db.flush()
                    packing_id = p.id
                    new_packings[packing_key] = packing_id
                    audit(db, user, "packing", p.id, "imported", after=serialize(p))
                source = db.get(RequestItem, data["source_request_item_id"]) if data["source_request_item_id"] else None
                if source is None:
                    source = RequestItem(request_id=request_id, description=data.get("name") or data["article"],
                                         nomenclature_id=n_id, packing_id=packing_id,
                                         product_group_id=data["product_group_id"], quantity=Decimal(data["quantity"]),
                                         unit="pcs", quote_only=True)
                    db.add(source)
                    db.flush()
                if source.id not in updated_sources and (
                    not source.nomenclature_id
                    or not source.packing_id
                    or source.quantity is None
                    or source.unit != "pcs"
                ):
                    fields = structured_item_fields(
                        db,
                        {
                            "nomenclature_id": n_id,
                            "packing_id": packing_id,
                            "quantity": Decimal(data["source_quantity"]),
                        },
                        source,
                    )
                    before = serialize(source)
                    for key, value in fields.items():
                        setattr(source, key, value)
                    source.version += 1
                    source.revision += 1
                    db.add(
                        RequestItemRevision(
                            item_id=source.id,
                            revision=source.revision,
                            snapshot=serialize(source),
                            author_id=user.id,
                            reason=f"Уточнение по квоте {batch.id}",
                        )
                    )
                    audit(db, user, "request_item", source.id, "structured", before, serialize(source))
                    updated_sources.add(source.id)
                groups[data["supplier_id"]].append(
                    QuoteItemInput(
                        source_request_item_id=source.id,
                        nomenclature_id=n_id,
                        packing_id=packing_id,
                        quantity=data["quantity"],
                        unit_price=data["unit_price"],
                        currency_id=data["currency_id"],
                        delivery_days=data["delivery_days"],
                    )
                )
            sheet_ids = []
            previous_batch = db.info.get("quote_import_batch")
            db.info["quote_import_batch"] = batch.id
            try:
                for supplier_id, entries in groups.items():
                    # Use the same invariants and audit trail as the regular quote editor.
                    for offset in range(0, len(entries), 100):
                        result = record_quote_sheet(
                            db, user, request_id,
                            QuoteSheetInput(supplier_id=supplier_id, items=entries[offset : offset + 100]),
                        )
                        sheet_ids.append(result["id"])
            finally:
                if previous_batch is None:
                    db.info.pop("quote_import_batch", None)
                else:
                    db.info["quote_import_batch"] = previous_batch
            reduction_map = apply_reduction_quotes(db, user, batch, fresh, sheet_ids)
            batch.result = {
                "quote_sheet_ids": sheet_ids,
                "manufacturers_created": len(new_makers),
                **({"price_reduction_map": reduction_map} if reduction_map else {}),
            }
        parent.version += 1
        batch.status = "completed"
        batch.result = {**batch.result, "imported": len(batch.rows), "nomenclatures_created": created}
        audit(db, user, "table_import", batch.id, "completed", after=batch.result)
        return batch_view(batch)

    return idem(db, user, idempotency_key, f"table-import:{batch_id}", {}, operation)
