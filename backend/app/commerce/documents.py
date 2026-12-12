import copy
import re
from datetime import date, datetime, timedelta
from decimal import Decimal
from urllib.parse import quote
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Query
from fastapi.responses import Response
from sqlalchemy import func, select

from app.core.config import settings
from app.core.db import DB
from app.core.errors import DomainError, error
from app.core.security import Actor, check_request, has_request_permission, require_permission
from app.core.service import advisory, audit, check_version, idem, lock, prefetch, serialize
from app.crm.common import party_root
from app.crm.models import Counterparty, QuoteItem, QuoteSheet, RequestItem, Seller
from app.crm.models import Request as CRMRequest
from app.crm.stages import advance_stage

from .calculator import ROUNDING, convert, dec
from .commerce_summary import calculation_commerce_summary
from .files import (
    BELARUS_VAT_NOTE,
    PROPOSAL_NOTICE,
    PROPOSAL_SIGNATURE,
    document_date_label,
    document_files,
    proposal_number,
    read_file,
)
from .models import (
    Calculation,
    CommercialDocument,
    Execution,
    PaymentAllocation,
    Product,
    Quote,
    WaveAllocation,
)
from .procurement import check_quote, validate_quantity
from .schemas import AcceptanceIn, ExecutionCancelIn, InvoiceIn, ProposalIn, SentIn

router = APIRouter(tags=["Коммерческие документы"])


def document_date() -> date:
    return datetime.now(ZoneInfo(settings.company_timezone)).date()


def document_expiry(requested: date) -> date:
    today = document_date()
    if requested < today:
        error("DOCUMENT_EXPIRED", "Срок действия документа уже истёк")
    return min(requested, today + timedelta(days=5))


def document_view(document: CommercialDocument) -> dict:
    value = serialize(document)
    value["files"] = {
        name: {"sha256": data["sha256"], "size": data["size"]} for name, data in document.files.items()
    }
    value["display_number"] = document.snapshot.get("display_number", document.number)
    value["file_name"] = document_file_name(document)
    return value


def _invoice_calculation_snapshot(document: CommercialDocument, snapshot: dict) -> dict:
    """Scale source calculation lines to the quantities issued in this particular invoice."""
    source = {line.get("line_id"): line for line in snapshot.get("lines", [])}
    lines = []
    for issued in document.snapshot.get("lines", []):
        original = source.get(issued.get("line_id"))
        quantity = dec(issued.get("quantity") or "0")
        original_quantity = dec((original or {}).get("quantity") or "0")
        if not original or not original_quantity:
            continue
        factor = quantity / original_quantity
        line = copy.deepcopy(original)
        line["quantity"] = str(quantity)
        for key in ("net", "tax", "total"):
            if line.get(key) not in (None, ""):
                line[key] = str(dec(line[key]) * factor)
        detail = line.get("detail") or {}
        for key in ("purchase", "purchase_rub", "cost", "profit"):
            if detail.get(key) not in (None, ""):
                detail[key] = str(dec(detail[key]) * factor)
        line["detail"] = detail
        lines.append(line)
    return {**snapshot, "totals": {}, "lines": lines}


def document_commerce_view(db, user, document: CommercialDocument, access=None) -> dict:
    """Internal list columns only; the immutable customer snapshot and files stay untouched."""
    from .financial import RequestAccess, filter_calculation_snapshot

    result = document_view(document)
    calculation = db.get(Calculation, document.calculation_id) if document.calculation_id else None
    access = access or RequestAccess(db, user)
    result["can_download"] = access.allows(document.request_id, "exports.download")
    empty = {
        "supplier_names": [],
        "delivery_days": document.snapshot.get("delivery_days"),
        "profitability_percent": None,
        "purchase_amount": None,
        "purchase_currency": None,
        "sale_amount": format(document.total.quantize(Decimal("0.01")), "f"),
        "sale_currency": document.currency,
    }
    if not calculation:
        result.update(empty)
        return result
    snapshot = filter_calculation_snapshot(db, user, document.request_id, calculation.snapshot, access)
    if document.kind == "invoice":
        snapshot = _invoice_calculation_snapshot(document, snapshot)
    result.update(calculation_commerce_summary(
        snapshot, access.supplier_name
    ))
    # The invoice may be partial: its actual sale always comes from the document, not the full calculation.
    result["sale_amount"] = format(document.total.quantize(Decimal("0.01")), "f")
    result["sale_currency"] = document.currency
    return result


def document_file_name(document: CommercialDocument) -> str:
    """«Покупатель, КП №12, 15.10.2026»: buyer, number and issue date, as the files are sent to clients."""
    snapshot = document.snapshot or {}
    buyer = (snapshot.get("client") or {}).get("name") or "Покупатель"
    if document.kind == "proposal":
        number = f"КП №{proposal_number({'number': document.number, **snapshot})}"
    else:
        number = f"Счёт №{snapshot.get('number') or document.number}"
    issued = snapshot.get("date") or document.created_at.date().isoformat()
    name = f"{buyer}, {number}, {document_date_label(issued)}"
    # Characters that Windows and macOS refuse in file names become spaces.
    return re.sub(r"\s+", " ", re.sub(r'[\\/:*?"<>|\x00-\x1f]', " ", name)).strip()[:180]


def next_number(db, seller_id: str, kind: str) -> str:
    year = document_date().year
    advisory(db, f"document-number:{seller_id}:{kind}:{year}")
    prefix = f"{year}-{'KP' if kind == 'proposal' else 'INV'}-"
    count = (
        db.scalar(
            select(func.count())
            .select_from(CommercialDocument)
            .where(
                CommercialDocument.seller_id == seller_id,
                CommercialDocument.kind == kind,
                CommercialDocument.number.startswith(prefix),
            )
        )
        or 0
    )
    return f"{prefix}{count + 1:06d}"


def partial_amount(original: dict, quantity: Decimal, previous: list[dict], profile: dict) -> dict:
    """Final partial issuance absorbs rounding so all pieces exactly match the source."""
    previous_quantity = sum((dec(row["quantity"]) for row in previous), Decimal("0"))
    original_quantity = dec(original["quantity"])
    if quantity <= 0 or previous_quantity + quantity > original_quantity:
        error("QUANTITY_EXCEEDED", "Количество превышает оставшийся согласованный объём")
    quantum = Decimal(1).scaleb(-profile["currency_precision"][profile["sale_currency"]])
    result = copy.deepcopy(original)
    result["quantity"] = str(quantity)
    for column in ("net", "tax"):
        remaining = dec(original[column]) - sum((dec(row[column]) for row in previous), Decimal("0"))
        if previous_quantity + quantity == original_quantity:
            amount = remaining
        else:
            amount = (dec(original[column]) * quantity / original_quantity).quantize(
                quantum, rounding=ROUNDING[profile["rounding"]]
            )
            # Cannot issue more than remaining
            amount = min(amount, remaining)
        # Cannot issue negative amounts
        amount = max(amount, Decimal("0"))
        result[column] = str(amount)

    result["total"] = str(dec(result["net"]) + dec(result["tax"]))
    if dec(result["total"]) < 0:
        error("NEGATIVE_TOTAL", "Сумма не может быть отрицательной")
    return result


def issued_invoice_lines(db, execution_id: str) -> list[dict]:
    execution = db.get(Execution, execution_id)
    invoices = db.scalars(
        select(CommercialDocument).where(
            CommercialDocument.request_id == execution.request_id,
            CommercialDocument.kind == "invoice",
            CommercialDocument.status != "cancelled",
        )
    ).all()
    return [
        line
        for invoice in invoices
        for line in invoice.snapshot["lines"]
        if line["execution_id"] == execution_id
    ]


def _line_with_card_manufacturer(db, line: dict) -> dict:
    from app.crm.models import Nomenclature

    product = dict(line.get("product") or {})
    if not product.get("manufacturer") and line.get("quote_item_id"):
        quote = db.get(QuoteItem, line["quote_item_id"])
        nomenclature = db.get(Nomenclature, quote.nomenclature_id) if quote else None
        if nomenclature and nomenclature.manufacturer:
            product["manufacturer"] = nomenclature.manufacturer
            return {**line, "product": product}
    return line


def customer_line(line: dict, template: dict) -> dict:
    product = line["product"]
    group = line.get("product_group") or {}
    product_type = {"reference_standards": "Стандартный образец", "standards": "Стандартный образец",
                    "columns": "Колонка", "equipment": "Оборудование", "reagents": "Реактив",
                    "strains": "Штамм"}.get(group.get("slug"), group.get("name", ""))
    manufacturer = str(product.get("manufacturer") or "").strip("() ")
    description = " ".join(str(value) for value in (
        product_type, product["name"],
        f"({manufacturer})" if manufacturer and manufacturer != "0" else None,
        "(" + str(product["packaging"]).strip("() ") + ")" if product.get("packaging") else None,
        f"Арт. {product['article']}" if product.get("article") else None,
    ) if value)
    return {
        "line_id": line["line_id"],
        "item_id": line["item_id"],
        "description": description,
        "cas": product.get("cas") if template.get("show_cas") else None,
        "delivery_days": line.get("delivery_days"),
        **{
            field: line[field]
            for field in ("quantity", "unit", "unit_price", "net", "tax", "total", "tax_category")
        },
    }


def belarus_sale(calculation: Calculation) -> bool:
    """A calculation priced at VAT 0 % for a client in Belarus (business remark of 21 October 2026)."""
    return (calculation.snapshot.get("sale_vat") or {}).get("reason") == "belarus"


def base_snapshot(
    db,
    request: CRMRequest,
    calculation: Calculation,
    kind: str,
    number: str,
    lines: list[dict],
    valid_until: date,
    terms: str,
) -> dict:
    seller = db.get(Seller, request.seller_id) if request.seller_id else None
    client = db.get(Counterparty, request.client_id)
    if not seller or seller.archived:
        error("SELLER_REQUIRED", "Укажите действующую организацию продавца в заявке")
    profile = calculation.snapshot["profile"]
    title = (
        profile["template"].get("title", "Коммерческое предложение")
        if kind == "proposal"
        else profile["template"].get("invoice_title", "Счёт на оплату")
    )
    calculation_version = calculation.snapshot.get("version_number") or db.scalar(
        select(func.count(Calculation.id)).where(
            Calculation.request_id == request.id, Calculation.created_at <= calculation.created_at
        )
    ) or 1
    return {
        "title": title,
        "kind": kind,
        # Proposals and invoices are signed alike.
        "signature": PROPOSAL_SIGNATURE.copy(),
        "price_includes_vat": calculation.snapshot.get("algorithm_version") == "itemized-v2",
        **({"vat_rate": "0", "vat_note": BELARUS_VAT_NOTE} if belarus_sale(calculation) else {}),
        "number": number,
        "display_number": f"{request.number}-{calculation_version}" if kind == "proposal" else number,
        "date": document_date().isoformat(),
        **({"validity_notice": PROPOSAL_NOTICE, "website": "https://ogk-chem.ru",
            "contact_email": "info@ogk-chem.ru"} if kind == "proposal" else {}),
        "request_number": request.number,
        "calculation_number": calculation.snapshot.get("calculation_number"),
        "calculation_version": calculation.snapshot.get("version_number"),
        "delivery_days": calculation.snapshot.get("delivery_days"),
        "payment_terms": calculation.snapshot.get("payment_terms", {}),
        "seller": {"id": seller.id, "name": seller.name, "details": seller.details},
        **({"bank_details": {**(seller.details or {}), **((client.details or {}).get("seller_bank_details") or {})}} if kind == "invoice" else {}),
        "client": {"id": client.id, "name": client.name, "details": client.details, "tax_id": client.tax_id},
        "currency": profile["sale_currency"],
        "lines": lines,
        "totals": {
            key: str(sum((dec(row[key]) for row in lines), Decimal("0"))) for key in ("net", "tax", "total")
        },
        "valid_until": valid_until.isoformat(),
        "terms": terms,
        "template": profile["template"],
        "template_profile_id": calculation.profile_id,
    }


@router.post("/requests/{request_id}/proposals")
def issue_proposal(request_id: str, data: ProposalIn, db: DB, user: Actor):
    check_request(db, user, request_id)
    require_permission(db, user, "documents.write")
    if not has_request_permission(db, user, request_id, "documents.write"):
        raise DomainError("FORBIDDEN", "Нет права выпускать КП по этой заявке", 403)

    def operation():
        advisory(db, f"request-commerce:{request_id}")
        req = lock(db, CRMRequest, request_id)
        calc = db.get(Calculation, data.calculation_id)
        if not calc or calc.request_id != request_id:
            error("CALCULATION_REQUIRED", "Для выпуска КП нужен сохранённый расчёт этой заявки")
        from app.business.reviews import require_calculation_approved
        require_calculation_approved(db, calc)
        in_belarus = bool(db.get(Counterparty, req.client_id).in_belarus)
        if in_belarus != belarus_sale(calc):
            error("CALCULATION_VAT_CLIENT",
                  "Клиент находится в Республике Беларусь: сделайте новый расчёт, он будет с НДС 0 %" if in_belarus
                  else "Расчёт сделан с НДС 0 % для клиента из Беларуси, а клиент так больше не отмечен. "
                  "Сделайте новый расчёт", field="calculation_id")
        valid_until = document_expiry(data.valid_until)
        if data.previous_id:
            prior = db.get(CommercialDocument, data.previous_id)
            if not prior or prior.kind != "proposal" or prior.request_id != request_id:
                error("PREVIOUS_DOCUMENT", "Предыдущая версия КП не найдена", 404)
            if db.scalar(select(Execution.id).where(Execution.proposal_id == prior.id)):
                error(
                    "ACCEPTED_DOCUMENT",
                    "Принятый состав сохраняется; исправление требует отдельного решения по исполнению",
                )
            prior.status = "replaced"
            prior.version += 1
        if calc.snapshot.get("algorithm_version") != "itemized-v2":
            for line in calc.snapshot["lines"]:
                quote = db.get(Quote, line["quote_id"])
                check_quote(db, quote)
        else:
            for line in calc.snapshot["lines"]:
                quote = db.get(QuoteItem, line["quote_item_id"])
                sheet = db.get(QuoteSheet, quote.quote_id) if quote else None
                if not quote or quote.archived or not sheet or sheet.archived:
                    error("QUOTE_DELETED", "Квота расчёта удалена. Создайте расчёт по действующим квотам")
        number = next_number(db, req.seller_id, "proposal")
        snapshot = base_snapshot(
            db,
            req,
            calc,
            "proposal",
            number,
            [customer_line(_line_with_card_manufacturer(db, row), calc.snapshot["profile"]["template"]) for row in calc.snapshot["lines"]],
            valid_until,
            data.terms,
        )
        obj = CommercialDocument(
            request_id=request_id,
            seller_id=req.seller_id,
            client_id=req.client_id,
            kind="proposal",
            number=number,
            calculation_id=calc.id,
            previous_id=data.previous_id,
            currency=snapshot["currency"],
            total=dec(snapshot["totals"]["total"]),
            valid_until=valid_until,
            snapshot=snapshot,
            files=document_files(snapshot),
            author_id=user.id,
        )
        db.add(obj)
        db.flush()
        advance_stage(db, user, req, "proposal_sent")
        audit(
            db,
            user,
            "document",
            obj.id,
            "issue",
            after={"number": obj.number, "kind": obj.kind, "files": obj.files},
        )
        return document_view(obj)

    return idem(
        db, user, data.idempotency_key, f"proposal:{request_id}", data.model_dump(mode="json"), operation
    )


@router.post("/proposals/{proposal_id}/accept")
def accept_proposal(proposal_id: str, data: AcceptanceIn, db: DB, user: Actor):
    proposal = db.get(CommercialDocument, proposal_id)
    if not proposal or proposal.kind != "proposal":
        error("NOT_FOUND", "КП не найдено", 404)
    check_request(db, user, proposal.request_id, "documents.write")

    def operation():
        advisory(db, f"request-commerce:{proposal.request_id}")
        doc = lock(db, CommercialDocument, proposal_id)
        check_version(doc, data.version)
        if doc.status not in ("issued", "sent", "accepted") or doc.valid_until < document_date():
            error("PROPOSAL_STATE", "КП недоступно для принятия; выпустите актуальную версию")
        calc = db.get(Calculation, doc.calculation_id)
        profile = calc.snapshot["profile"]
        if len({row.line_id for row in data.lines}) != len(data.lines):
            error("DUPLICATE_LINE", "Строка указана повторно")
        result = []
        for selected in data.lines:
            source = next(
                (line for line in calc.snapshot["lines"] if line["line_id"] == selected.line_id), None
            )
            if source is None:
                error("PROPOSAL_LINE", "Строка не найдена в выбранном КП")
            itemized = bool(source.get("quote_item_id"))
            if itemized:
                quote_item = db.get(QuoteItem, source["quote_item_id"])
                item = db.get(RequestItem, source["item_id"])
                if not quote_item or not item or item.request_id != doc.request_id or item.archived:
                    error("PROPOSAL_LINE", "Исходная позиция заявки недоступна")
                supplier_id = quote_item.supplier_id
                if source["unit"] != "pcs" or selected.quantity != selected.quantity.to_integral_value():
                    error("PACKING_QUANTITY", "Количество фасовок должно быть целым числом")
                quote_id = None
                quote_item_id = quote_item.id
            else:
                quote = db.get(Quote, source["quote_id"])
                item = check_quote(db, quote)
                supplier_id = quote.supplier_id
                quote_id = quote.id
                quote_item_id = None
            if not item.quantity or not item.unit:
                error("DEMAND_INCOMPLETE", "Укажите согласованный объём потребности")
            if not itemized and quote.is_analogue and (not item.allow_analogue or len(selected.analogue_reason.strip()) < 3):
                error(
                    "ANALOGUE_APPROVAL",
                    "Для аналога нужны разрешение в потребности и основание согласия клиента",
                )
            if not itemized:
                product = db.get(Product, quote.product_id)
                validate_quantity(quote, product, selected.quantity, source["unit"])

            existing = db.scalars(select(Execution).where(Execution.item_id == item.id)).all()
            accepted = sum(
                (convert(ex.quantity - ex.cancelled_quantity, ex.unit, item.unit) for ex in existing),
                Decimal("0"),
            )
            requested = convert(selected.quantity, source["unit"], item.unit)
            if not itemized and accepted + requested > item.quantity:
                error("ACCEPTANCE_EXCEEDED", "Сумма принятых количеств превышает потребность")
            if not profile.get("allow_multiple_suppliers", True) and any(
                (
                    db.get(QuoteItem, ex.quote_item_id).supplier_id
                    if ex.quote_item_id else db.get(Quote, ex.quote_id).supplier_id
                ) != supplier_id
                for ex in existing
                if ex.cancelled_quantity < ex.quantity
            ):
                error("MULTIPLE_SUPPLIERS", "Профиль запрещает несколько поставщиков по одной потребности")
            if not profile.get("allow_partial_acceptance", True) and requested != (
                dec(source["quantity"]) if itemized else item.quantity - accepted
            ):
                error("PARTIAL_ACCEPTANCE", "Профиль требует принятия полного остатка потребности")
            same_line = [
                ex.snapshot for ex in existing if ex.proposal_id == doc.id and ex.line_id == selected.line_id
            ]
            # Historical cancellation does not silently permit reuse of the same released line.
            part = partial_amount(source, selected.quantity, same_line, profile)
            obj = Execution(
                request_id=doc.request_id,
                item_id=item.id,
                proposal_id=doc.id,
                quote_id=quote_id,
                quote_item_id=quote_item_id,
                line_id=selected.line_id,
                quantity=selected.quantity,
                unit=source["unit"],
                snapshot=part,
                acceptance_reason=data.reason
                + ("; " + selected.analogue_reason if selected.analogue_reason else ""),
                accepted_by=user.id,
            )
            db.add(obj)
            db.flush()
            audit(
                db,
                user,
                "execution",
                obj.id,
                "accept",
                after={"proposal_id": doc.id, "quantity": obj.quantity, "unit": obj.unit},
                reason=obj.acceptance_reason,
            )
            result.append({key: value for key, value in serialize(obj).items() if key != "snapshot"})
        doc.status = "accepted"
        doc.version += 1
        advance_stage(db, user, lock(db, CRMRequest, doc.request_id), "composition_agreed")
        return {"proposal": document_view(doc), "executions": result}

    return idem(
        db, user, data.idempotency_key, f"accept:{proposal_id}", data.model_dump(mode="json"), operation
    )


@router.post("/requests/{request_id}/invoices")
def issue_invoice(request_id: str, data: InvoiceIn, db: DB, user: Actor):
    check_request(db, user, request_id, "documents.write")

    def operation():
        advisory(db, f"request-commerce:{request_id}")
        req = lock(db, CRMRequest, request_id)
        valid_until = document_expiry(data.due_date)
        proposal = db.get(CommercialDocument, data.proposal_id)
        if (
            not proposal
            or proposal.kind != "proposal"
            or proposal.request_id != request_id
            or proposal.status != "accepted"
        ):
            error("ACCEPTED_PROPOSAL_REQUIRED", "Счёт создаётся только для принятого КП этой заявки")
        # A proposal issued to a duplicate stays valid after the duplicate is merged into the client.
        if req.seller_id != proposal.seller_id or party_root(db, req.client_id) != party_root(db, proposal.client_id):
            error("DOCUMENT_PARTIES_CHANGED", "Стороны заявки изменились. Согласуйте новое КП")
        if len({line.execution_id for line in data.lines}) != len(data.lines):
            error("DUPLICATE_LINE", "Позиция исполнения указана повторно")
        calc = db.get(Calculation, proposal.calculation_id)
        lines = []
        for selected in data.lines:
            execution = lock(db, Execution, selected.execution_id)
            if execution.request_id != request_id or execution.proposal_id != proposal.id:
                error("INVOICE_COMPOSITION", "Все позиции счёта должны относиться к одному принятому КП")
            if execution.cancelled_quantity:
                error(
                    "EXECUTION_CANCELLED", "По позиции есть отменённый объём; требуется исправляющий состав"
                )
            part = partial_amount(
                execution.snapshot,
                selected.quantity,
                issued_invoice_lines(db, execution.id),
                calc.snapshot["profile"],
            )
            line = customer_line(_line_with_card_manufacturer(db, part), calc.snapshot["profile"]["template"])
            line["execution_id"] = execution.id
            lines.append(line)
        number = next_number(db, req.seller_id, "invoice")
        snapshot = base_snapshot(db, req, calc, "invoice", number, lines, valid_until, data.terms)
        # Parties remain bound to the accepted proposal, including requisites.
        snapshot["seller"] = copy.deepcopy(proposal.snapshot["seller"])
        snapshot["client"] = copy.deepcopy(proposal.snapshot["client"])
        snapshot["delivery_days"] = proposal.snapshot.get("delivery_days")
        obj = CommercialDocument(
            request_id=request_id,
            seller_id=proposal.seller_id,
            client_id=proposal.client_id,
            kind="invoice",
            number=number,
            calculation_id=calc.id,
            proposal_id=proposal.id,
            currency=proposal.currency,
            total=dec(snapshot["totals"]["total"]),
            valid_until=valid_until,
            snapshot=snapshot,
            files=document_files(snapshot),
            author_id=user.id,
        )
        db.add(obj)
        db.flush()
        audit(
            db,
            user,
            "document",
            obj.id,
            "issue",
            after={"number": obj.number, "kind": obj.kind, "files": obj.files},
        )
        advance_stage(db, user, req, "awaiting_payment")
        return document_view(obj)

    return idem(
        db, user, data.idempotency_key, f"invoice:{request_id}", data.model_dump(mode="json"), operation
    )


def _document_list(db, user, request_id: str, kind: str):
    from .financial import RequestAccess

    rows = db.scalars(
        select(CommercialDocument)
        .where(CommercialDocument.request_id == request_id, CommercialDocument.kind == kind)
        .order_by(CommercialDocument.created_at.desc())
    ).all()
    prefetch(db, Calculation, (row.calculation_id for row in rows))
    return rows, RequestAccess(db, user)


@router.get("/requests/{request_id}/proposals")
def list_proposals(request_id: str, db: DB, user: Actor):
    check_request(db, user, request_id)
    rows, access = _document_list(db, user, request_id, "proposal")
    return {"items": [document_commerce_view(db, user, row, access) for row in rows]}


@router.get("/requests/{request_id}/invoices")
def list_invoices(request_id: str, db: DB, user: Actor):
    from .payments import invoice_balance

    check_request(db, user, request_id)
    rows, access = _document_list(db, user, request_id, "invoice")
    return {
        "items": [
            {
                **document_commerce_view(db, user, row, access),
                **(
                    {"paid": "0", "remaining": "0", "payment_status": "cancelled"}
                    if row.status == "cancelled"
                    else invoice_balance(db, row)
                ),
            }
            for row in rows
        ]
    }


@router.post("/invoices/{invoice_id}/cancel")
def cancel_invoice(invoice_id: str, data: ExecutionCancelIn, db: DB, user: Actor):
    """Void an unpaid, unallocated invoice while retaining its immutable snapshot."""
    from .payments import allocation_balance
    from .recalculate import recalculate_funding

    invoice = db.get(CommercialDocument, invoice_id)
    if not invoice or invoice.kind != "invoice":
        error("NOT_FOUND", "Счёт не найден", 404)
    check_request(db, user, invoice.request_id, "documents.write")

    def operation():
        advisory(db, f"request-commerce:{invoice.request_id}")
        document = lock(db, CommercialDocument, invoice_id)
        check_version(document, data.version)
        if document.status == "cancelled":
            error("ALREADY_CANCELLED", "Счёт уже аннулирован", 409)
        allocations = db.scalars(
            select(PaymentAllocation).where(PaymentAllocation.invoice_id == invoice_id)
        ).all()
        if any(allocation_balance(db, allocation) > 0 for allocation in allocations):
            error(
                "INVOICE_HAS_PAYMENT",
                "Сначала снимите распределение подтверждённой оплаты с этого счёта",
                409,
            )
        execution_ids = {line["execution_id"] for line in document.snapshot.get("lines", [])}
        if execution_ids and db.scalar(
            select(WaveAllocation.id).where(
                WaveAllocation.execution_id.in_(execution_ids), WaveAllocation.active.is_(True)
            ).limit(1)
        ):
            error(
                "INVOICE_HAS_WAVE",
                "Сначала завершите исправление распределённого исполнения в волне",
                409,
            )
        document.status = "cancelled"
        document.version += 1
        db.flush()
        audit(
            db,
            user,
            "document",
            document.id,
            "cancel",
            after={"number": document.number, "kind": document.kind, "status": document.status},
            reason=data.reason,
        )
        recalculate_funding(db, document.request_id)
        return document_view(document)

    def reconstruct(result):
        return document_view(db.get(CommercialDocument, result["id"]))

    return idem(
        db,
        user,
        data.idempotency_key,
        f"cancel-invoice:{invoice_id}",
        data.model_dump(mode="json"),
        operation,
        reconstruct,
    )


@router.get("/documents/{document_id}/file")
def download_document(
    document_id: str, db: DB, user: Actor, format: str = Query("pdf", pattern="^(pdf|xlsx)$"),
    inline: bool = False,
):
    obj = db.get(CommercialDocument, document_id)
    if not obj:
        error("NOT_FOUND", "Документ не найден", 404)
    check_request(db, user, obj.request_id)
    require_permission(db, user, "exports.download", obj.request_id)
    audit(db, user, "document", obj.id, "download", after={"format": format})
    media_type = (
        "application/pdf"
        if format == "pdf"
        else "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    )
    file_name = f"{document_file_name(obj)}.{format}"
    disposition = "inline" if inline and format == "pdf" else "attachment"
    return Response(
        read_file(obj.files[format]),
        media_type=media_type,
        headers={
            "Cache-Control": "private, no-store",
            "Content-Disposition": f'{disposition}; filename="{obj.number}.{format}"; '
            f"filename*=UTF-8''{quote(file_name)}"
        },
    )


def record_document_delivery(db, user, req, doc: CommercialDocument, sent_at: datetime, channel: str) -> None:
    if doc.status in ("cancelled", "replaced", "rejected"):
        error("DOCUMENT_STATE", "Документ недоступен для отправки")
    doc.sent_at, doc.sent_channel = sent_at, channel
    if doc.status == "issued":
        doc.status = "sent"
    doc.version += 1
    advance_stage(db, user, req, "proposal_sent" if doc.kind == "proposal" else "awaiting_payment")
    audit(db, user, "document", doc.id, "sent", after={"channel": channel, "sent_at": sent_at})


@router.post("/proposals/{document_id}/sent")
@router.post("/documents/{document_id}/sent")
def mark_sent(document_id: str, data: SentIn, db: DB, user: Actor):
    obj = db.get(CommercialDocument, document_id)
    if not obj:
        error("NOT_FOUND", "Документ не найден", 404)
    check_request(db, user, obj.request_id, "documents.write")

    def operation():
        advisory(db, f"request-commerce:{obj.request_id}")
        req = lock(db, CRMRequest, obj.request_id)
        doc = lock(db, CommercialDocument, document_id)
        check_version(doc, data.version)
        record_document_delivery(db, user, req, doc, data.sent_at, data.channel)
        return document_view(doc)

    return idem(
        db,
        user,
        data.idempotency_key,
        f"document-sent:{document_id}",
        data.model_dump(mode="json"),
        operation,
    )
