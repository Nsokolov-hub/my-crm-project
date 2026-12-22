from bisect import bisect_right
from copy import deepcopy
from datetime import date, datetime, timezone
from decimal import Decimal
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Query
from pydantic import ValidationError
from sqlalchemy import func, select

from app.core.config import settings
from app.core.db import DB
from app.core.errors import DomainError, error
from app.core.security import Actor, can, check_request, has_request_permission, require_permission
from app.core.service import advisory, audit, check_version, idem, lock, serialize
from app.core.service import page as paginate
from app.crm.models import (
    Counterparty,
    Country,
    Currency,
    Nomenclature,
    Packing,
    ProductGroup,
    QuoteItem,
    QuoteSheet,
    RequestItem,
)
from app.crm.models import (
    Request as CRMRequest,
)

from .calculator import calculate, dec, digest, example_profile, profitability_metrics, validate_profile
from .commerce_summary import calculation_commerce_summary
from .itemized import calculate_itemized, fixed_customs_fees, itemized_profile, profitability_warnings
from .logistics import normalize_logistics_expenses
from .models import (
    Calculation,
    CalculationProfile,
    CommercialDocument,
    Execution,
    ExpenseType,
    Product,
    Quote,
    Wave,
    WaveAllocation,
    WaveForecast,
)
from .procurement import check_quote, product_view, validate_quantity
from .schemas import CalculationIn, Expense, ExpenseTypeIn, ExpenseTypePatch, ProfileIn, Rate, RequestWaveIn
from .waves import OPEN_WAVES, usable

router = APIRouter(tags=["Расчёты и настраиваемые профили"])


def filter_profile_definition(definition: dict, *, purchase: bool, reward: bool, profit: bool) -> dict:
    definition = deepcopy(definition)
    if not reward:
        definition.pop("reward_enabled", None)
        definition.pop("reward_label", None)
        definition.pop("reward_basis", None)
        definition.pop("default_bonus_coefficient", None)
        definition.pop("bonus_withdrawal_percent", None)
    if not purchase:
        definition.pop("default_expenses", None)
        definition.pop("exchange_rates", None)
    if not profit:
        definition.pop("minimum_profitability_percent", None)
    # Profile variables and formulas are user-defined: their names do not identify
    # the financial information they contain or can be used to reconstruct.
    if not (purchase and reward and profit):
        definition.pop("constants", None)
        definition.pop("formulas", None)
        for field in ("customs_rules", "customs_fee_brackets", "customs_fee_overrides", "financing_annual_rate", "default_markup_coefficient"):
            definition.pop(field, None)
    return definition


def profile_view(db, user, profile: CalculationProfile) -> dict:
    data = serialize(profile)
    data["definition"] = filter_profile_definition(
        data.get("definition", {}),
        purchase=can(db, user, "finance.purchase.read"),
        reward=can(db, user, "finance.reward.read"),
        profit=can(db, user, "finance.profit.read"),
    )
    return data


class RequestAccess:
    """Answers request-scoped permission questions once per response (many snapshots ask the same)."""

    def __init__(self, db, user):
        self.db, self.user, self.answers = db, user, {}
        self.suppliers: dict[str, str | None] = {}

    def supplier_name(self, supplier_id: str) -> str | None:
        """Resolve legacy snapshot suppliers once per response, not once per calculation version."""
        if supplier_id not in self.suppliers:
            self.suppliers[supplier_id] = self.db.scalar(
                select(Counterparty.name).where(Counterparty.id == supplier_id)
            )
        return self.suppliers[supplier_id]

    def allows(self, request_id, permission) -> bool:
        key = (request_id, permission)
        if key not in self.answers:
            self.answers[key] = has_request_permission(self.db, self.user, request_id, permission)
        return self.answers[key]


# What people without every finance right may see of a saved calculation. Snapshots are filtered by
# these allow-lists, so a field added to snapshots later stays hidden until it is listed here.
SNAPSHOT_FIELDS = frozenset({
    "algorithm_version", "base_version_id", "calculation_number", "currency", "delivery_days", "lines",
    "management_currency", "origin_source_id", "origin_source_type", "profile_created_at", "profile_id",
    "request_number", "request_version", "source_id", "source_label", "source_type", "totals", "vat_deductible",
    "version_number", "wave",
})
LINE_FIELDS = frozenset({
    "calculation_type", "delivery_days", "description", "item_id", "line_id", "net", "packing", "product",
    "product_group", "quantity", "quote_id", "quote_item_id", "quote_revision", "tax", "tax_category", "total",
    "unit", "unit_price", "sale_unit_price",
})
PURCHASE_LINE_FIELDS = frozenset({"purchase_currency", "quote", "quote_item", "supplier_id", "supplier_name"})
WAVE_FIELDS = frozenset({"calculation_quantity", "divided", "existing_quantity", "financial_digest", "id", "number", "planned_volume",
                         "revision_digest"})


def filter_calculation_snapshot(db, user, request_id: str | None, snapshot: dict,
                                access: RequestAccess | None = None) -> dict:
    if not snapshot:
        return snapshot
    snapshot = deepcopy(snapshot)
    access = access or RequestAccess(db, user)

    can_purchase = access.allows(request_id, "finance.purchase.read")
    can_calculations = access.allows(request_id, "finance.calculations.read")
    can_reward = access.allows(request_id, "finance.reward.read")
    can_profit = access.allows(request_id, "finance.profit.read")
    all_finances = can_purchase and can_reward and can_profit

    if can_calculations and all_finances:
        return visible_wave_parts(db, snapshot, access)

    fields = SNAPSHOT_FIELDS | {"profile", "customs_fee_adjustment"} if can_calculations else SNAPSHOT_FIELDS
    if can_reward:
        fields |= {"internal_adjustment"}
    snapshot = {key: value for key, value in snapshot.items() if key in fields}

    line_fields = LINE_FIELDS | PURCHASE_LINE_FIELDS if can_purchase else LINE_FIELDS
    if can_calculations:
        line_fields |= {"detail"}
    snapshot["lines"] = [{key: value for key, value in line.items() if key in line_fields}
                         for line in snapshot.get("lines", [])]
    if can_calculations and not all_finances:
        # Expose only known outputs; arbitrary constants/intermediate
        # expressions may alias a denied price, reward or margin.
        allowed = {"quantity", "sale_net", "sale_tax"}
        if can_purchase:
            allowed.add("purchase")
            allowed.update(("purchase_foreign", "exchange_rate", "purchase_rub"))
        if can_reward:
            allowed.update((
                "reward", "manager_bonus", "internal_bonus", "bonus_coefficient", "service_fee",
                "bonus_withdrawal_percent", "bonus_withdrawal_fee", "additional_service_fee",
            ))
        if can_profit:
            allowed.update(("cost", "profit", "margin", "markup_amount", "profitability_percent", "margin_percent", "cost_profitability_percent"))
        for line in snapshot["lines"]:
            if "detail" in line:
                line["detail"] = {key: value for key, value in line["detail"].items() if key in allowed}

    if "totals" in snapshot and not all_finances:
        allowed = {"net", "tax", "total", "sale_net", "sale_tax", "sale_total"}
        if can_purchase:
            allowed.update(("purchase_foreign", "purchase_rub"))
        if can_reward:
            allowed.update(("internal_bonus", "service_fee"))
        if can_profit:
            allowed.update(("cost", "profit", "markup_amount", "profitability_percent", "margin_percent", "cost_profitability_percent"))
        snapshot["totals"] = {key: value for key, value in snapshot["totals"].items() if key in allowed}

    if "profile" in snapshot:
        snapshot["profile"] = filter_profile_definition(
            snapshot["profile"], purchase=can_purchase, reward=can_reward, profit=can_profit
        )

    if isinstance(snapshot.get("wave"), dict):
        wave_fields = WAVE_FIELDS | {"supplier_id"} if can_purchase else WAVE_FIELDS
        wave = snapshot["wave"]
        snapshot["wave"] = {key: value for key, value in wave.items() if key in wave_fields}
        if can_calculations and "expense_source_calculation_id" in wave:
            snapshot["wave"]["expense_source_calculation_id"] = visible_expense_source(
                db, wave["expense_source_calculation_id"], access)
    return snapshot


def visible_expense_source(db, calculation_id: str | None, access: RequestAccess) -> str | None:
    """The calculation whose wave expenses were reused, unless it belongs to a request the reader cannot see."""
    source = db.get(Calculation, calculation_id) if calculation_id else None
    if source and not access.allows(source.request_id, "finance.calculations.read"):
        return None
    return calculation_id


def visible_wave_parts(db, snapshot: dict, access: RequestAccess) -> dict:
    """A full-rights view still shows other requests of the wave only to those who may see them."""
    if "wave_distribution" not in snapshot:
        return snapshot
    distribution = snapshot["wave_distribution"]
    visible_quote_ids = {line.get("quote_item_id") for line in snapshot.get("lines", [])}
    visible_allocations = []
    for allocation in distribution.get("allocations", []):
        peer_id = allocation.get("request_id")
        visible = allocation.get("forecast", False) or (peer_id and all(
            access.allows(peer_id, permission)
            for permission in ("requests.read", "finance.purchase.read", "finance.calculations.read")
        ))
        if visible:
            visible_allocations.append(allocation)
            visible_quote_ids.add(allocation.get("quote_item_id"))
    distribution["allocations"] = visible_allocations
    for allocation in snapshot.get("expense_allocations", []):
        if "wave_parts" in allocation:
            allocation["wave_parts"] = {key: value for key, value in allocation["wave_parts"].items()
                                        if key in visible_quote_ids}
    for expenses in (snapshot.get("resolved_expenses", []), (snapshot.get("input") or {}).get("expenses") or []):
        for expense in expenses:
            if expense.get("method") == "MANUAL":
                expense["manual"] = {key: value for key, value in (expense.get("manual") or {}).items()
                                     if key in visible_quote_ids}
    wave = snapshot.get("wave") or {}
    if wave.get("expense_source_calculation_id"):
        wave["expense_source_calculation_id"] = visible_expense_source(db, wave["expense_source_calculation_id"], access)
    return snapshot


class CalculationListContext:
    """Work shared by the calculations of one response: rights, version numbers and wave state."""

    def __init__(self, db, user, ordinals: dict[str, int] | None = None):
        self.access = RequestAccess(db, user)
        self.ordinals = ordinals or {}
        self.waves: dict[str, tuple] = {}
        self.request_waves: dict[str, str | None] = {}

    def request_wave(self, db, request_id: str) -> str | None:
        """The wave a request is planned in now, read once per response."""
        if request_id not in self.request_waves:
            self.request_waves[request_id] = db.scalar(select(CRMRequest.wave_id).where(CRMRequest.id == request_id))
        return self.request_waves[request_id]

    @classmethod
    def for_request(cls, db, user, request_id: str) -> "CalculationListContext":
        # The version number of an older snapshot is its position among the request's calculations.
        rows = db.execute(select(Calculation.id, Calculation.created_at)
                          .where(Calculation.request_id == request_id)).all()
        created = sorted(created_at for _, created_at in rows)
        return cls(db, user, {row_id: bisect_right(created, created_at) for row_id, created_at in rows})

    def wave_state(self, db, wave_id: str) -> tuple:
        """(current digest, revision digest, error) of a wave, computed once per response."""
        if wave_id not in self.waves:
            try:
                current = wave_financial_summary(db, wave_id)
                self.waves[wave_id] = (current.get("digest"), wave_revision_digest(db, db.get(Wave, wave_id)), None)
            except DomainError as exc:
                self.waves[wave_id] = (None, None, exc.message)
        return self.waves[wave_id]


def calculation_view(db, user, calculation: Calculation, context: CalculationListContext | None = None) -> dict:
    context = context or CalculationListContext(db, user)
    result = serialize(calculation)

    snapshot = result.get("snapshot", {})
    created = calculation.created_at
    if created.tzinfo is None:
        created = created.replace(tzinfo=timezone.utc)
    version = snapshot.get("version_number") or context.ordinals.get(calculation.id) or db.scalar(
        select(func.count(Calculation.id)).where(
            Calculation.request_id == calculation.request_id, Calculation.created_at <= calculation.created_at
        )) or 1
    result["selection_label"] = (
        f"№{version or '—'} · {created.astimezone(ZoneInfo(settings.company_timezone)):%d.%m.%Y %H:%M}"
    )
    if snapshot:
        for name in ("calculation_number", "version_number", "base_version_id", "source_type", "source_id", "source_label", "request_number"):
            result[name] = snapshot.get(name)
        result["version_number"] = version
        wave_id = (snapshot.get("wave") or {}).get("id")
        current_wave = context.request_wave(db, calculation.request_id) if wave_id else None
        # The request was moved to another wave after this calculation: its costs are shared elsewhere now.
        result["wave_moved"] = bool(wave_id and current_wave and current_wave != wave_id)
        if wave_id and snapshot.get("algorithm_version") == "itemized-v2":
            current_digest, revision_digest, problem = context.wave_state(db, wave_id)
            if problem is None:
                result["wave_current_digest"] = current_digest
                result["wave_stale"] = snapshot["wave"].get("revision_digest") != revision_digest
            else:
                result["wave_stale"] = True
                result["wave_recalculation_error"] = problem
        result["snapshot"] = filter_calculation_snapshot(db, user, calculation.request_id, snapshot, context.access)
        result.update(calculation_commerce_summary(
            result["snapshot"], context.access.supplier_name
        ))

    if not context.access.allows(calculation.request_id, "finance.calculations.read"):
        result.pop("reason", None)

    return result


def latest_calculation(db, request_id: str) -> Calculation | None:
    return db.scalar(
        select(Calculation)
        .where(Calculation.request_id == request_id)
        .order_by(Calculation.created_at.desc(), Calculation.id.desc())
        .limit(1)
    )


def latest_wave_expenses(db, wave_id: str) -> tuple[list[dict] | None, str | None]:
    """Shared budgets are explicit wave data; saving a quotation cannot replace them."""
    wave = db.get(Wave, wave_id)
    return (deepcopy(wave.budget_expenses), None) if wave and wave.budget_expenses is not None else (None, None)


def existing_wave_components(db, wave_id: str, selected_quote_ids: list[str]) -> tuple:
    """Use accepted document snapshots as the basis of a wave-wide percentage."""
    quantity = dec("0")
    missing_basis_quantity = dec("0")
    components = {"purchase_rub": dec("0"), "duty": dec("0")}
    allocations = db.scalars(select(WaveAllocation).where(
        WaveAllocation.wave_id == wave_id, WaveAllocation.active.is_(True)
    )).all()
    for allocation in allocations:
        execution = db.get(Execution, allocation.execution_id)
        if not execution or execution.quote_item_id in selected_quote_ids:
            continue
        quantity += allocation.quantity
        proposal = db.get(CommercialDocument, execution.proposal_id)
        calculation = db.get(Calculation, proposal.calculation_id) if proposal else None
        if not calculation:
            missing_basis_quantity += allocation.quantity
            continue
        line = next((row for row in calculation.snapshot.get("lines", [])
                     if row.get("line_id") == execution.line_id), None)
        if not line or not dec(line.get("quantity", "0")) or "purchase_rub" not in (line.get("detail") or {}):
            missing_basis_quantity += allocation.quantity
            continue
        factor = allocation.quantity / dec(line["quantity"])
        detail = line.get("detail") or {}
        for key in components:
            components[key] += dec(detail.get(key, "0")) * factor
    return quantity, components, missing_basis_quantity


def selection_from_saved_line(line: dict, request_id: str, quantity=None, input_selection=None) -> dict | None:
    """Use immutable recorded purchases; repricing a wave never rewrites accepted prices."""
    detail = line.get("detail") or {}
    quote = line.get("quote_item")
    if not quote or not line.get("product_group") or "purchase_rub" not in detail:
        return None
    quote = deepcopy(quote)
    original_quantity = dec(line["quantity"])
    if not original_quantity:
        return None
    quantity = original_quantity if quantity is None else dec(quantity)
    quote["quantity"] = str(quantity)
    return {
        "quote_item": quote,
        "nomenclature": deepcopy(line["product"]),
        "packing": {"display_name": line.get("packing") or line["product"].get("packaging", "")},
        "product_group": deepcopy(line["product_group"]),
        "currency_code": line["purchase_currency"],
        "calculation_type": line.get("calculation_type", "IMPORT"),
        "markup_coefficient": detail.get("markup_coefficient"),
        "bonus_coefficient": detail.get("bonus_coefficient"),
        "sale_unit_price": line.get("sale_unit_price"),
        "weight": str(dec(input_selection["weight"]) * quantity / original_quantity) if (input_selection or {}).get("weight") is not None else None,
        "_exchange_rate": detail.get("exchange_rate", "1"),
        "_purchase_rub": str(dec(detail["purchase_rub"]) * quantity / original_quantity),
        "_request_id": request_id,
    }


def wave_selections(db, wave_id: str, *, exclude_request_id=None, exclude_quote_ids=(), replacement_quantities=None) -> tuple:
    """Only active procurement allocations belong to the real wave composition."""
    result, unknown_quantity = [], dec("0")
    replacements = dict(replacement_quantities or {})
    for allocation in db.scalars(select(WaveAllocation).where(
        WaveAllocation.wave_id == wave_id, WaveAllocation.active.is_(True)
    ).order_by(WaveAllocation.id)):
        execution = db.get(Execution, allocation.execution_id)
        if not execution or execution.quantity <= execution.cancelled_quantity:
            continue
        quantity = allocation.quantity
        # Recalculating an already accepted line replaces its own quantity in the scenario.
        # Other executions and any excess allocated quantity must still be counted.
        if execution.request_id == exclude_request_id and execution.quote_item_id in replacements:
            removed = min(quantity, replacements[execution.quote_item_id])
            quantity -= removed
            replacements[execution.quote_item_id] -= removed
        if not quantity:
            continue
        proposal = db.get(CommercialDocument, execution.proposal_id)
        calculation = db.get(Calculation, proposal.calculation_id) if proposal else None
        line = next((row for row in (calculation.snapshot.get("lines", []) if calculation else [])
                     if row.get("line_id") == execution.line_id), None)
        input_selection = next((row for row in (calculation.snapshot.get("input") or {}).get("selections", [])
                                if row.get("quote_item_id") == execution.quote_item_id), None) if calculation else None
        selection = selection_from_saved_line(line, execution.request_id, quantity, input_selection) if line else None
        if not selection:
            unknown_quantity += quantity
            continue
        # Allocations, not quote IDs, are unique: partial executions can share a quotation.
        selection["quote_item"]["id"] = "allocation:" + allocation.id
        selection["_execution_id"] = execution.id
        result.append(selection)
    return result, unknown_quantity, {}


def _wave_existing_group(selections: list[dict], existing_quantity) -> str | None:
    """The only product group an aggregate of unrestorable accepted positions can belong to."""
    if not dec(existing_quantity):
        return None
    groups = {row["product_group"]["id"] for row in selections}
    if len(groups) != 1:
        error("WAVE_BASIS_REQUIRED",
              "Для планового объёма необходимо восстановить товарные группы ранее принятых позиций волны",
              field="planned_volume")
    return next(iter(groups))


def forecast_selections(db, wave: Wave, selections: list[dict], targets: dict | None = None,
                        existing_quantity=dec("0"), existing_group_id: str | None = None) -> list[dict]:
    """The planned volume not ordered yet. `targets` replaces the planned pieces of some product groups."""
    quantities = {}
    for row in selections:
        group_id = row["product_group"]["id"]
        quantities[group_id] = quantities.get(group_id, dec("0")) + dec(row["quote_item"]["quantity"])
    forecasts = db.scalars(select(WaveForecast).where(
        WaveForecast.wave_id == wave.id, WaveForecast.active.is_(True)
    )).all()
    if forecasts and dec(existing_quantity):
        group_id = existing_group_id or _wave_existing_group(selections, existing_quantity)
        quantities[group_id] = quantities.get(group_id, dec("0")) + dec(existing_quantity)
    result = []
    for forecast in forecasts:
        group = db.get(ProductGroup, forecast.product_group_id)
        target = (targets or {}).get(group.id, forecast.target_quantity)
        quantity = max(dec("0"), target - quantities.get(group.id, dec("0")))
        if not quantity:
            continue
        result.append({
            "quote_item": {"id": "forecast:" + forecast.id, "quote_id": forecast.id,
                           "supplier_id": wave.supplier_id, "quantity": str(quantity),
                           "unit_price": str(forecast.unit_price_rub), "delivery_days": 0},
            "nomenclature": {"name": "Прогноз — " + group.name},
            "packing": {"display_name": "плановые единицы"},
            "product_group": serialize(group), "currency_code": "RUB", "calculation_type": "IMPORT",
            "_forecast": True, "_exchange_rate": "1",
            "_purchase_rub": str(forecast.unit_price_rub * quantity),
            "weight": str(forecast.weight_per_unit * quantity),
        })
    return result


def fee_is_independent_of_unknown_value(profile: dict) -> bool:
    brackets = profile.get("customs_fee_brackets") or []
    return (len(brackets) == 1 and dec(brackets[0].get("from_amount", "0")) == 0
            and brackets[0].get("to_amount") is None)


def validate_unknown_wave_basis(profile: dict, expenses: list[dict], unknown_quantity) -> None:
    if not unknown_quantity:
        return
    if not fee_is_independent_of_unknown_value(profile) or any(
        row.get("scope", "WAVE") == "WAVE" and (
            row.get("calculation_type") in ("PERCENTAGE", "BRACKET")
            or row.get("method", "BY_QUANTITY") != "BY_QUANTITY"
        ) for row in expenses
    ):
        error("WAVE_PERCENT_BASIS_UNAVAILABLE",
              "Для общих расходов нет сохранённой базы части ранее принятых позиций волны", 409,
              field="expenses")


def wave_revision_digest(db, wave: Wave) -> str:
    """A preview guard also detects another request replacing the common FX/budget."""
    allocations = [(row.id, row.version, format(row.quantity.normalize(), "f")) for row in db.scalars(
        select(WaveAllocation).where(WaveAllocation.wave_id == wave.id, WaveAllocation.active.is_(True))
    )]
    forecasts = [serialize(row) for row in db.scalars(select(WaveForecast).where(WaveForecast.wave_id == wave.id).order_by(WaveForecast.id))]
    return digest({"wave_version": wave.version, "allocations": sorted(allocations),
                   "forecasts": forecasts, "budget": wave.budget_expenses, "rates": wave.budget_rates,
                   "profile_id": wave.budget_profile_id})


def wave_financial_digest(selections: list[dict], expenses: list[dict], profile: dict, unknown_quantity="0", rates=None) -> str:
    basis = sorted([{
        "id": row["quote_item"]["id"], "quantity": str(dec(row["quote_item"]["quantity"])),
        "purchase_rub": str(dec(row.get("_purchase_rub", "0"))),
        "group": row["product_group"]["slug"], "calculation_type": row.get("calculation_type", "IMPORT"), "weight": str(dec(row.get("weight") or "0")),
    } for row in selections], key=lambda row: row["id"])
    # Fixed decimal spelling is canonical: 2 and 2.000000 represent one plan.
    for row in basis:
        for key in ("quantity", "purchase_rub", "weight"):
            row[key] = format(dec(row[key]).normalize(), "f")
    expense_currencies = {row.get("currency", "RUB") for row in expenses if row.get("scope", "WAVE") == "WAVE"}
    expense_currencies.update(row.get("minimum_currency", "RUB") for row in expenses
                              if row.get("scope", "WAVE") == "WAVE" and dec(row.get("minimum_amount", "0")))
    effective_rates = {row["currency"]: format((dec(row["management_per_unit"]) / dec(row.get("quoted_units", "1"))).normalize(), "f")
                       for row in rates or [] if row["currency"] in expense_currencies}
    if "RUB" in expense_currencies:
        effective_rates["RUB"] = "1"
    return digest({"rows": basis, "effective_expense_rates": effective_rates, "unknown_quantity": format(dec(unknown_quantity).normalize(), "f"),
                   "expenses": [row for row in expenses if row.get("scope", "WAVE") == "WAVE"],
                   "customs_rules": profile.get("customs_rules"),
                   "customs_fee_brackets": profile.get("customs_fee_brackets"),
                   "customs_fee_overrides": profile.get("customs_fee_overrides"),
                   "vat_rate": profile.get("vat_rate"), "rounding": profile.get("rounding"),
                   "dated_bracket_day": date.today().isoformat() if any(
                       bracket.get("valid_from") or bracket.get("valid_to")
                       for bracket in [*profile.get("customs_fee_brackets", []),
                                       *[entry for expense in expenses for entry in expense.get("brackets", [])]]
                   ) else None})


def wave_financial_summary(db, wave_id: str) -> dict:
    wave = db.get(Wave, wave_id)
    configured = db.get(CalculationProfile, wave.budget_profile_id) if wave.budget_profile_id else None
    if configured:
        profile = deepcopy(configured.definition)
        expenses, source_id = latest_wave_expenses(db, wave_id)
        rates = wave.budget_rates or profile.get("exchange_rates") or []
    else:
        published = db.scalar(select(CalculationProfile).where(
            CalculationProfile.status == "published", CalculationProfile.effective_from <= date.today(),
            (CalculationProfile.effective_until.is_(None)) | (CalculationProfile.effective_until >= date.today()),
            CalculationProfile.definition["methodology"].as_string() == "itemized_v2",
        ).order_by(CalculationProfile.created_at.desc(), CalculationProfile.id.desc()).limit(1))
        if not published:
            return {"status": "unconfigured", "provisional": True, "total_quantity": "0", "allocations": []}
        profile = deepcopy(published.definition)
        expenses = [row for row in normalize_logistics_expenses(profile.get("default_expenses", []))
                    if row.get("scope", "WAVE") == "WAVE"]
        wave = db.get(Wave, wave_id)
        logistics = supplier_logistics(db, wave.supplier_id) if wave else None
        if logistics:
            expenses = [row for row in expenses if row.get("stage") != "INTERNATIONAL_LOGISTICS"] + [logistics]
        rates = profile.get("exchange_rates") or []
        source_id = None
    selections, unknown_quantity, components = wave_selections(db, wave_id)
    validate_unknown_wave_basis(profile, expenses or [], unknown_quantity)
    real_quantity = sum((dec(row["quote_item"]["quantity"]) for row in selections), unknown_quantity)
    selections += forecast_selections(db, wave, selections, existing_quantity=unknown_quantity)
    if not selections:
        from .itemized import _bracket_amount, _money, _rate_map
        fee = _money(_bracket_amount(profile["customs_fee_brackets"], dec("0"), field="customs_fee_brackets"), profile.get("rounding", "half_up"))
        fx = _rate_map(rates, [])
        provisional_expenses = fee
        for expense in expenses or []:
            currency = expense.get("currency", "RUB")
            if currency not in fx:
                error("RATE_REQUIRED", f"Для расхода {expense['name']} отсутствует курс {currency} к RUB")
            kind = expense.get("calculation_type", "FIXED")
            if kind == "PERCENTAGE":
                minimum_currency = expense.get("minimum_currency", "RUB")
                minimum = dec(expense.get("minimum_amount", "0"))
                if minimum and minimum_currency not in fx:
                    error("RATE_REQUIRED", f"Для минимума расхода {expense['name']} отсутствует курс {minimum_currency} к RUB")
                amount = minimum * fx.get(minimum_currency, dec("1"))
            elif kind == "BRACKET":
                amount = _bracket_amount(expense.get("brackets") or [], dec("0"), field="expenses") * fx[currency]
            else:
                amount = dec(expense.get("amount", "0")) * fx[currency]
            if expense.get("include_in_cost", True):
                provisional_expenses += _money(amount, profile.get("rounding", "half_up"))
        return {"status": "provisional", "provisional": True, "total_quantity": str(unknown_quantity),
                "real_quantity": str(real_quantity), "forecast_quantity": "0",
                "customs_value": "0", "customs_fee": str(fee), "import_vat": "0", "expenses_total": str(provisional_expenses),
                "allocations": [], "source_calculation_id": source_id,
                "digest": wave_financial_digest([], expenses or [], profile, unknown_quantity, rates)}
    # Only shared costs belong to the wave ledger; individual adjustments stay in saved requests.
    calculated = calculate_itemized(profile, selections, expenses or [], rates,
                                    wave_existing_quantity=unknown_quantity, wave_existing_components=components)
    summary = calculated["wave_distribution"]
    summary["real_quantity"] = str(real_quantity)
    summary["selected_quantity"] = "0"
    for row in summary["allocations"]:
        request = db.get(CRMRequest, row.get("request_id")) if row.get("request_id") else None
        row["request_number"] = request.number if request else None
    summary.update(status="partial" if unknown_quantity else "current", provisional=bool(unknown_quantity),
                   source_calculation_id=source_id,
                   digest=wave_financial_digest(selections, expenses or [], profile, unknown_quantity, rates))
    summary["actual"] = wave_actual_summary(db, wave_id, profile, expenses or [], rates,
                                            budgeted=configured is not None)
    return summary


def supplier_logistics(db, supplier_id: str) -> dict | None:
    supplier = db.get(Counterparty, supplier_id)
    details = supplier.details if supplier and isinstance(supplier.details, dict) else {}
    amount = details.get("Логистика по умолчанию")
    if not amount:
        return None
    currency = str(details.get("Валюта логистики") or "RUB").strip().upper()
    try:
        return Expense.model_validate({
            "name": "Международная логистика", "amount": str(amount).replace(",", "."),
            "currency": currency, "method": "BY_QUANTITY", "scope": "WAVE",
            "stage": "INTERNATIONAL_LOGISTICS", "basis": f"Тариф поставщика {supplier.name}",
        }).model_dump(mode="json")
    except ValidationError:
        error("SUPPLIER_LOGISTICS_INVALID", "Проверьте сумму и валюту логистики в карточке поставщика")


@router.get("/requests/{request_id}/wave-expenses")
def request_wave_expenses(request_id: str, db: DB, user: Actor):
    check_request(db, user, request_id, "finance.calculations.read")
    require_permission(db, user, "finance.purchase.read", request_id)
    request = db.get(CRMRequest, request_id)
    if not request.wave_id:
        return {"expenses": None, "source_calculation_id": None, "planned_volume": []}
    expenses, source_id = latest_wave_expenses(db, request.wave_id)
    if expenses is None:
        wave = db.get(Wave, request.wave_id)
        profile = db.scalar(select(CalculationProfile).where(
            CalculationProfile.status == "published", CalculationProfile.effective_from <= date.today(),
            (CalculationProfile.effective_until.is_(None)) | (CalculationProfile.effective_until >= date.today()),
            CalculationProfile.definition["methodology"].as_string() == "itemized_v2",
        ).order_by(CalculationProfile.created_at.desc(), CalculationProfile.id.desc()).limit(1))
        expenses = [row for row in normalize_logistics_expenses(profile.definition.get("default_expenses", []))
                    if row.get("scope", "WAVE") == "WAVE"] if profile else None
        default_logistics = supplier_logistics(db, wave.supplier_id) if wave else None
        if default_logistics:
            expenses = [row for row in expenses or [] if row.get("stage") != "INTERNATIONAL_LOGISTICS"] + [default_logistics]
    return {"expenses": expenses, "source_calculation_id": source_id, "complete_budget": expenses is not None,
            "wave_version": db.get(Wave, request.wave_id).version,
            "planned_volume": planned_volume_rows(db, db.get(Wave, request.wave_id))}


def expense_type_view(db, row: ExpenseType) -> dict:
    value = serialize(row)
    currency = db.get(Currency, row.currency_id)
    value["currency_code"] = currency.code if currency else None
    return value


@router.get("/expense-types")
def list_expense_types(db: DB, user: Actor, q: str = "", active: bool = True, page: int = 1, page_size: int = 100):
    if not can(db, user, "profiles.write"):
        require_permission(db, user, "finance.calculations.read")
        require_permission(db, user, "finance.purchase.read")
    stmt = select(ExpenseType).where(ExpenseType.active == active)
    if q:
        stmt = stmt.where(ExpenseType.name.ilike(f"%{q}%"))
    result = paginate(db, stmt.order_by(ExpenseType.name, ExpenseType.id), page, page_size)
    result["items"] = [expense_type_view(db, db.get(ExpenseType, row["id"])) for row in result["items"]]
    return result


@router.post("/expense-types", status_code=201)
def create_expense_type(data: ExpenseTypeIn, db: DB, user: Actor):
    require_permission(db, user, "profiles.write")

    def operation():
        if not data.name.strip():
            error("EXPENSE_TYPE_NAME", "Укажите название вида расхода", field="name")
        currency = db.get(Currency, data.currency_id)
        if not currency or not currency.active:
            error("CURRENCY_REQUIRED", "Выберите действующую валюту расхода", field="currency_id")
        if data.calculation_type in ("PERCENTAGE", "BRACKET") and not data.percent_base:
            error("PERCENT_BASE_REQUIRED", "Выберите базу начисления расхода", field="percent_base")
        if data.calculation_type == "BRACKET" and not data.brackets:
            error("EXPENSE_BRACKET_REQUIRED", "Укажите диапазоны расхода", field="brackets")
        advisory(db, "expense_type.name")
        if db.scalar(select(ExpenseType.id).where(func.lower(ExpenseType.name) == data.name.strip().lower())):
            error("EXPENSE_TYPE_EXISTS", "Вид расхода с таким названием уже есть", 409, "name")
        fields = data.model_dump(exclude={"idempotency_key"})
        fields["name"] = data.name.strip()
        fields["brackets"] = [bracket.model_dump(mode="json") for bracket in data.brackets]
        row = ExpenseType(**fields)
        db.add(row)
        db.flush()
        audit(db, user, "expense_type", row.id, "created", after=serialize(row))
        return {"id": row.id}

    def reconstruct(result):
        return expense_type_view(db, db.get(ExpenseType, result["id"]))

    return idem(db, user, data.idempotency_key, "expense-types.create", data.model_dump(mode="json"), operation, reconstruct)


@router.patch("/expense-types/{expense_type_id}")
def change_expense_type(expense_type_id: str, data: ExpenseTypePatch, db: DB, user: Actor):
    require_permission(db, user, "profiles.write")
    row = lock(db, ExpenseType, expense_type_id)
    check_version(row, data.version)
    before = serialize(row)
    row.active = data.active
    row.version += 1
    db.flush()
    audit(db, user, "expense_type", row.id, "updated", before, serialize(row))
    return expense_type_view(db, row)


def stamp_version(db, request_id: str, snapshot: dict, previous: Calculation | None) -> tuple[dict, str]:
    if previous:
        version_number = int(previous.snapshot.get("version_number") or db.scalar(
            select(func.count(Calculation.id)).where(Calculation.request_id == request_id)
        )) + 1
        snapshot["origin_source_type"] = snapshot["source_type"]
        snapshot["origin_source_id"] = snapshot["source_id"]
        snapshot["source_type"] = "PREVIOUS_VERSION"
        snapshot["source_id"] = previous.id
        snapshot["source_label"] = f"Версия №{version_number - 1} от {previous.created_at.date().isoformat()}"
    else:
        version_number = 1
    snapshot["version_number"] = version_number
    snapshot["base_version_id"] = previous.id if previous else None
    snapshot["calculation_number"] = f"{snapshot['request_number']}-V{version_number}"
    reason = (
        f"На основе версии №{version_number - 1}"
        if previous else f"Создано из {'квоты' if snapshot['source_type'] == 'QUOTE' else 'заявки'} {snapshot['request_number']}"
    )
    return snapshot, reason


def mark_copy(db, request_id: str, snapshot: dict, reason: str, copy_of_id: str | None) -> tuple[dict, str]:
    """A copy keeps the numbering of the request's versions and names the calculation it was copied from."""
    if not copy_of_id:
        return snapshot, reason
    source = db.get(Calculation, copy_of_id)
    if not source or source.request_id != request_id:
        error("CALCULATION_REQUIRED", "Копируемый расчёт не найден в этой заявке", 404, field="copy_of_id")
    number = source.snapshot.get("calculation_number") or source.id
    snapshot["copy_of"] = {"id": source.id, "number": number}
    snapshot["source_label"] = f"Копия расчёта {number}"
    return snapshot, f"Копия расчёта {number}"


def itemized_selection(db, request_id: str, selection, index: int) -> dict:
    quote = db.get(QuoteItem, selection.quote_item_id)
    if not quote or quote.archived:
        error("QUOTE_ITEM_NOT_FOUND", "Позиция квоты не найдена", 404, f"selections.{index}.quote_item_id")
    sheet = db.get(QuoteSheet, quote.quote_id)
    if not sheet or sheet.archived or sheet.request_id != request_id:
        error("QUOTE_ITEM_NOT_FOUND", "Позиция квоты не относится к этой заявке", 404, f"selections.{index}.quote_item_id")
    if quote.valid_until.replace(tzinfo=quote.valid_until.tzinfo or timezone.utc) <= datetime.now(timezone.utc):
        error("QUOTE_EXPIRED", "Срок действия выбранной позиции квоты истёк", field=f"selections.{index}.quote_item_id")
    if quote.delivery_days is None:
        error("DELIVERY_DAYS_REQUIRED", "Закупщик должен указать срок поставки в квоте", field=f"selections.{index}.quote_item_id")
    nomenclature = db.get(Nomenclature, quote.nomenclature_id)
    packing = db.get(Packing, quote.packing_id)
    currency = db.get(Currency, quote.currency_id)
    if not nomenclature or not packing or packing.nomenclature_id != nomenclature.id:
        error("NOMENCLATURE_PACKING", "У позиции квоты не найдена номенклатура или фасовка", field=f"selections.{index}.quote_item_id")
    if not currency or not currency.active:
        error("CURRENCY_REQUIRED", f"Для позиции {nomenclature.name} {packing.display_name} отсутствует валюта закупки", field=f"selections.{index}.quote_item_id")
    group = db.get(ProductGroup, nomenclature.product_group_id) if nomenclature.product_group_id else None
    if not group:
        error("PRODUCT_GROUP_REQUIRED", f"У позиции {nomenclature.name} {packing.display_name} не определена товарная группа", field=f"selections.{index}.quote_item_id")
    quote_data = serialize(quote)
    # The supplier may use a different brand or article. Preserve the linked catalogue record.
    offered = quote_data.pop("offer_details", None) or {}
    product = serialize(nomenclature)
    if offered.get("product_group_id"):
        group = db.get(ProductGroup, offered["product_group_id"]) or group
        product["product_group_id"] = group.id
    for field in ("manufacturer", "article", "storage_temperature", "transport_hazard"):
        if offered.get(field):
            product[field] = offered[field]
    # Business remark of 21 October 2026: unless the user enters another quantity, the demand of the request
    # position is priced (in packings of the quote), one packing when the request states none.
    if selection.quantity is not None:
        quote_data["quantity"] = str(selection.quantity)
    else:
        from app.crm.quotes import requested_packings

        source = db.get(RequestItem, quote.source_request_item_id) if quote.source_request_item_id else None
        quote_data["quantity"] = str(requested_packings(db, source, packing) or 1)
    return {
        "quote_item": quote_data,
        "nomenclature": product,
        "packing": serialize(packing),
        "product_group": serialize(group),
        "currency_code": currency.code,
        "supplier_name": db.get(Counterparty, quote.supplier_id).name,
        "calculation_type": (db.get(Counterparty, quote.supplier_id).details or {}).get("calculation_type", "IMPORT"),
        "markup_coefficient": str(selection.markup_coefficient) if selection.markup_coefficient is not None else None,
        "bonus_coefficient": str(selection.bonus_coefficient) if selection.bonus_coefficient is not None else None,
        "sale_unit_price": str(selection.sale_unit_price) if selection.sale_unit_price is not None else None,
        "weight": str(selection.weight) if selection.weight is not None else None,
    }


def build_calculation(db, user, request_id: str, data: CalculationIn) -> dict:
    advisory(db, f"request-commerce:{request_id}")
    req = lock(db, CRMRequest, request_id)
    check_version(req, data.request_version)
    from app.crm.restrictions import enforce

    enforce(db, request_id, (s.quote_item_id or s.quote_id for s in data.selections))
    profile = db.get(CalculationProfile, data.profile_id)
    if (
        not profile
        or profile.status != "published"
        or profile.effective_from > date.today()
        or (profile.effective_until and profile.effective_until < date.today())
    ):
        error(
            "PROFILE_NOT_EFFECTIVE", "Выберите активный опубликованный профиль, действующий на дату расчёта"
        )
    itemized = profile.definition.get("methodology") == "itemized_v2"
    # Business remark of 21 October 2026: a client in Belarus is sold to with VAT 0 % (Annex 18 to the EAEU
    # Treaty), and a calculation with VAT deduction is not offered for it.
    client = db.get(Counterparty, req.client_id)
    belarus = bool(client and client.in_belarus)
    if data.vat_deductible is None:
        data = data.model_copy(update={"vat_deductible": itemized and not belarus})
    if belarus and data.vat_deductible:
        error("VAT_DEDUCTION_BELARUS", "Клиент находится в Республике Беларусь: продажа с НДС 0 %, "
              "расчёт с вычетом НДС для него недоступен", field="vat_deductible")
    if belarus and not itemized:
        error("PROFILE_METHOD", "Для клиента из Республики Беларусь выберите профиль новой методики",
              field="profile_id")
    if itemized:
        if data.internal_adjustment or any(selection.bonus_coefficient is not None
                                           for selection in data.selections):
            require_permission(db, user, "finance.reward.read", request_id)
        if not all(selection.quote_item_id for selection in data.selections):
            error("QUOTE_ITEM_REQUIRED", "Для выбранной методики используйте позиции табличной квоты", field="selections")
        country = db.get(Country, profile.definition.get("import_country_id"))
        try:
            profile_rates = [Rate.model_validate(rate).model_dump(mode="json") for rate in profile.definition.get("exchange_rates", [])]
        except ValidationError:
            error("PROFILE_RATES_INVALID", "Проверьте курсы в профиле расчёта", field="profile_id")
        rates = [rate.model_dump(mode="json") for rate in data.rates] or profile_rates
        for index, rate in enumerate(rates):
            currency = db.scalar(select(Currency).where(Currency.code == rate["currency"]))
            if not currency or not currency.active:
                error("CURRENCY_REQUIRED", f"Валюта курса {rate['currency']} не найдена в справочнике", field=f"rates.{index}.currency")
        selections = [itemized_selection(db, request_id, selection, index) for index, selection in enumerate(data.selections)]
        importing = any(row['calculation_type'] == 'IMPORT' for row in selections)
        # The wave and its shared expenses belong to imports only; DAP and resale in Russia need no wave.
        if importing and any(row['calculation_type'] != 'IMPORT' for row in selections):
            error('CALCULATION_TYPES_MIXED', 'Импорт и DAP или перепродажу внутри РФ посчитайте отдельными расчётами: '
                  'волна и её расходы относятся только к импорту', field='selections')
        if importing and (not country or not country.active):
            error('IMPORT_COUNTRY_REQUIRED', 'Выберите действующую страну ввоза из справочника', field='profile_id')
        wave, planned_volume, quantity_record = None, None, None
        peer_selections, existing_quantity, existing_components = [], dec('0'), {}
        existing_share = dec('1')
        wave_expenses, wave_expense_source = None, None
        if not data.divide_wave_expenses:
            if not importing:
                error("WAVE_NOT_USED", "Расходы волны делятся только в импортном расчёте", field="divide_wave_expenses")
            require_permission(db, user, "waves.write", request_id)
        if data.calculation_quantity is not None:
            if not importing or not data.divide_wave_expenses:
                error('CALCULATION_QUANTITY_UNUSED', 'Расчётное количество используется при делении расходов импортной волны',
                      field='calculation_quantity')
            if data.planned_volume:
                error('CALCULATION_QUANTITY_CONFLICT', 'Укажите одно общее расчётное количество', field='calculation_quantity')
        if importing:
            if not req.wave_id:
                error('WAVE_REQUIRED', 'Руководитель должен назначить волну поставки до расчёта', field='wave_id')
            wave = db.get(Wave, req.wave_id)
            suppliers = {row['quote_item']['supplier_id'] for row in selections}
            if not wave or suppliers != {wave.supplier_id}:
                error('WAVE_SUPPLIER', 'Волна должна относиться к поставщику всех выбранных позиций', field='wave_id')
            advisory(db, f'wave:{wave.id}')
            wave = usable(lock(db, Wave, wave.id), field='wave_id')
            if wave.status not in OPEN_WAVES:
                error('WAVE_CLOSED', 'Для расчёта выберите открытую волну', field='wave_id')
            # Undivided: the wave's other orders and planned volume take no share of its expenses.
            if data.divide_wave_expenses:
                peer_selections, existing_quantity, existing_components = wave_selections(
                    db, wave.id, exclude_request_id=request_id,
                    replacement_quantities={row["quote_item"]["id"]: dec(row["quote_item"]["quantity"]) for row in selections})
                # Business remark of 22 October 2026: requests gathered into a working wave still assembled
                # share its costs with its orders and with the rest of its plan, as the wave counts itself.
                volume_targets, extra_volume, planned_volume = calculation_planned_volume(
                    db, wave, data, selections, peer_selections, existing_quantity=existing_quantity)
                counted = [*selections, *peer_selections]
                if planned_volume:
                    existing_share = calculation_shares(
                        selections, [*counted, *other_plan_orders(db, wave)],
                        {**(volume_targets or {}), **(extra_volume or {})}, planned_volume,
                        wave_rows=counted, existing_quantity=existing_quantity)
                peer_selections += (planned_rest(db, wave, counted, volume_targets,
                                                 existing_quantity=existing_quantity)
                                    if wave.kind == "work" and wave.plan_id
                                    else forecast_selections(db, wave, counted, volume_targets,
                                                             existing_quantity=existing_quantity))
                peer_selections += manual_forecasts(selections, counted, extra_volume,
                                                    existing_quantity=existing_quantity)
                if data.calculation_quantity is not None:
                    existing_share, quantity_record = common_calculation_quantity(
                        selections, peer_selections, existing_quantity, data.calculation_quantity,
                        data.planned_volume_comment)
            elif data.planned_volume is not None:
                calculation_planned_volume(db, wave, data, selections)
            wave_expenses, wave_expense_source = latest_wave_expenses(db, wave.id)
        missing_basis = existing_quantity
        if data.expenses is not None:
            effective_expenses = [expense.model_dump(mode="json") for expense in data.expenses]
        elif wave_expenses is not None:
            request_defaults = [row for row in normalize_logistics_expenses(profile.definition.get("default_expenses", []))
                                if row.get("scope") == "REQUEST"]
            effective_expenses = wave_expenses + request_defaults
        else:
            effective_expenses = normalize_logistics_expenses(profile.definition.get("default_expenses", []))
            default_logistics = supplier_logistics(db, wave.supplier_id) if wave else None
            if not importing:
                effective_expenses = [row for row in effective_expenses if row.get("scope") == "REQUEST"]
            if default_logistics:
                effective_expenses = [row for row in effective_expenses
                                      if row.get("stage") != "INTERNATIONAL_LOGISTICS"] + [default_logistics]
        from app.business.supplier_orders import delivery_expense
        delivery = delivery_expense(db, req, data.delivery_city, data.delivery_required)
        effective_expenses = [row for row in effective_expenses if not row.get('name', '').startswith('Доставка СДЭК до 15 кг:') and row.get('name') != 'НДС доставки СДЭК']
        if delivery:
            delivery_vat = (dec(delivery['amount']) * dec(profile.definition['vat_rate']) / 100).quantize(dec('.01'))
            effective_expenses += [delivery, {**delivery, 'name': 'НДС доставки СДЭК', 'amount': str(delivery_vat),
                                             'include_in_cost': not data.vat_deductible, 'basis': 'НДС тарифа СДЭК'}]
        effective_expenses = normalize_logistics_expenses(effective_expenses)
        validate_unknown_wave_basis(profile.definition, effective_expenses, missing_basis)
        effective_profile = deepcopy(profile.definition)
        effective_profile["vat_deduction_mode"] = data.vat_deductible
        customs_fee_adjustment = calculation_customs_fees(data, selections, profile.definition)
        if customs_fee_adjustment:
            effective_profile["customs_fee_charged"] = customs_fee_adjustment.pop("charged")
        if belarus:
            effective_profile.update(sale_vat_rate="0", tax_category="НДС 0%")
        for selection in selections:
            selection["_request_id"] = request_id
        snapshot = calculate_itemized(
            effective_profile,
            selections,
            effective_expenses,
            [{**rate, "author_id": user.id} for rate in rates],
            data.internal_adjustment,
            data.payment_terms,
            wave_existing_quantity=existing_quantity,
            wave_existing_components=existing_components,
            wave_existing_selections=peer_selections,
            wave_existing_share=existing_share,
        )
        if wave:
            snapshot["wave"] = {"id": wave.id, "number": wave.number, "supplier_id": wave.supplier_id,
                                "existing_quantity": str(existing_quantity),
                                "divided": data.divide_wave_expenses,
                                "expense_source_calculation_id": wave_expense_source,
                                "revision_digest": wave_revision_digest(db, wave)}
            if planned_volume:
                snapshot["wave"]["planned_volume"] = planned_volume
            if quantity_record:
                snapshot['wave']['calculation_quantity'] = quantity_record
            digest_rows = [selection_from_saved_line(line, request_id) for line in snapshot["lines"]]
            for index, row in enumerate(digest_rows):
                row["weight"] = selections[index].get("weight")
            snapshot["wave"]["financial_digest"] = wave_financial_digest(
                [*digest_rows, *peer_selections], effective_expenses, effective_profile, existing_quantity, rates)
            snapshot["wave_distribution"]["digest"] = digest({
                "financial_digest": snapshot["wave"]["financial_digest"],
                "wave_revision": wave_revision_digest(db, wave),
            })
        else:
            snapshot['wave_distribution']['digest'] = digest({'selections': selections, 'expenses': effective_expenses, 'profile': effective_profile})
        snapshot["vat_deductible"] = data.vat_deductible
        if customs_fee_adjustment:
            snapshot["customs_fee_adjustment"] = customs_fee_adjustment
        snapshot["sale_vat"] = {"rate": "0", "reason": "belarus"} if belarus else None
        # The person checks and enters the total delivery term; quotes no longer fill it in.
        snapshot["delivery_days"] = data.delivery_days
        snapshot["resolved_expenses"] = effective_expenses
        snapshot["request_number"] = req.number
        snapshot["source_type"] = "QUOTE" if len({row["quote_item"]["quote_id"] for row in selections}) == 1 else "REQUEST"
        snapshot["source_id"] = selections[0]["quote_item"]["quote_id"] if snapshot["source_type"] == "QUOTE" else request_id
        if snapshot["source_type"] == "QUOTE":
            sheet = db.get(QuoteSheet, snapshot["source_id"])
            snapshot["source_label"] = f"Квота №{sheet.number}"
        else:
            snapshot["source_label"] = f"Заявка №{req.number}"
        snapshot["input"] = {**data.model_dump(mode="json"), "expenses": effective_expenses}
        snapshot["request_version"] = req.version
        snapshot["profile_id"] = profile.id
        snapshot["profile_created_at"] = profile.created_at.isoformat()
        return snapshot
    if data.vat_deductible:
        error("PROFILE_METHOD", "Для расчёта с вычетом НДС выберите профиль новой методики", field="profile_id")
    if any(selection.quote_item_id for selection in data.selections):
        error("PROFILE_METHOD", "Для табличной квоты выберите профиль новой методики", field="profile_id")
    if any(selection.sale_unit_price is not None for selection in data.selections):
        error("PROFILE_METHOD", "Для ручной цены продажи выберите табличную квоту и профиль новой методики",
              field="selections")
    selections = []
    for selection in data.selections:
        quote = lock(db, Quote, selection.quote_id)
        if quote.request_id != request_id:
            error("QUOTE_NOT_FOUND", "Квота не найдена в заявке", 404)
        if quote.revision != selection.quote_revision:
            error("QUOTE_REVISION_CONFLICT", "Редакция квоты изменилась", 409)
        check_quote(db, quote, require_verified=False)
        if (db.get(Counterparty, quote.supplier_id).details or {}).get('calculation_type', 'IMPORT') != 'IMPORT':
            error('PROFILE_METHOD', 'Для DAP и закупок в РФ используйте табличные квоты и профиль новой методики')
        product = db.get(Product, quote.product_id)
        validate_quantity(quote, product, selection.quantity, selection.unit)
        if quote.sample and not profile.definition["allow_samples"]:
            error("SAMPLES_DISABLED", "Профиль не разрешает нулевую стоимость образцов")
        selections.append(
            {
                **selection.model_dump(mode="json"),
                "quote": serialize(quote),
                "product": product_view(db, product),
            }
        )
    snapshot = calculate(
        profile.definition,
        selections,
        [expense.model_dump(mode="json") for expense in (data.expenses or [])],
        [{**rate.model_dump(mode="json"), "author_id": user.id} for rate in data.rates],
    )
    snapshot["vat_deductible"] = data.vat_deductible
    snapshot["delivery_days"] = data.delivery_days
    snapshot["input"] = data.model_dump(mode="json")
    snapshot["request_version"] = req.version
    snapshot["profile_id"] = profile.id
    snapshot["profile_created_at"] = profile.created_at.isoformat()
    snapshot["request_number"] = req.number
    snapshot["source_type"] = "QUOTE" if len({row["quote"]["id"] for row in selections}) == 1 else "REQUEST"
    snapshot["source_id"] = selections[0]["quote"]["id"] if snapshot["source_type"] == "QUOTE" else request_id
    snapshot["source_label"] = f"Квота по заявке №{req.number}" if snapshot["source_type"] == "QUOTE" else f"Заявка №{req.number}"
    return snapshot


@router.get("/profiles/example")
def sample_profile(db: DB, user: Actor):
    require_permission(db, user, "profiles.write")
    return {
        "is_test": True,
        "notice": "Условный арифметический пример A08. Пользователь задаёт собственные действующие формулы и ставки.",
        "definition": example_profile(),
    }


@router.get("/profiles/example-v2")
def sample_itemized_profile(db: DB, user: Actor):
    require_permission(db, user, "profiles.write")
    return {
        "notice": "Сбор 1: шкала 2026 года по обычным товарам. Сбор 2: 73 800 ₽ на колонки, пошлина 0%. Штаммы: пошлина 12%.",
        "definition": itemized_profile(),
    }


@router.put("/requests/{request_id}/wave")
def assign_request_wave(request_id: str, data: RequestWaveIn, db: DB, user: Actor):
    require_permission(db, user, "waves.write", request_id)

    def operation():
        advisory(db, f"request-commerce:{request_id}")
        req = lock(db, CRMRequest, request_id)
        check_version(req, data.request_version)
        for wave_id in sorted({value for value in (req.wave_id, data.wave_id) if value}):
            advisory(db, f"wave:{wave_id}")
        wave = lock(db, Wave, data.wave_id) if data.wave_id else None
        if data.wave_id and (not wave or not wave.supplier_id or wave.status not in OPEN_WAVES):
            error("WAVE_REQUIRED", "Выберите открытую волну с указанным поставщиком", field="wave_id")
        if wave and wave.id != req.wave_id:
            usable(wave, field="wave_id")
        before = {"wave_id": req.wave_id}
        req.wave_id = wave.id if wave else None
        req.version += 1
        db.flush()
        audit(db, user, "request", req.id, "assign_wave", before=before,
              after={"wave_id": req.wave_id}, reason="Планирование поставки")
        return {"wave_id": req.wave_id, "version": req.version}

    return idem(db, user, data.idempotency_key, f"assign-wave:{request_id}",
                data.model_dump(mode="json"), operation)


@router.get("/profiles")
def list_profiles(db: DB, user: Actor):
    require_permission(db, user, "finance.calculations.read")
    return {
        "items": [
            profile_view(db, user, profile)
            for profile in db.scalars(
                select(CalculationProfile).order_by(CalculationProfile.created_at.desc())
            ).all()
        ]
    }


@router.post("/profiles")
def create_profile(data: ProfileIn, db: DB, user: Actor):
    require_permission(db, user, "profiles.write")
    require_permission(db, user, "templates.write")

    def operation():
        definition = data.definition.model_dump(mode="json")
        if definition.get("minimum_profitability_percent") is None:
            definition.pop("minimum_profitability_percent", None)
        if definition.get("methodology") == "itemized_v2":
            try:
                definition["default_expenses"] = [
                    Expense.model_validate(expense).model_dump(mode="json")
                    for expense in definition.get("default_expenses", [])
                ]
                definition["exchange_rates"] = [
                    Rate.model_validate(rate).model_dump(mode="json")
                    for rate in definition.get("exchange_rates", [])
                ]
            except ValidationError:
                error("PROFILE_INPUTS_INVALID", "Проверьте расходы и курсы профиля", field="definition")
        validate_profile(definition)
        if definition.get("methodology") == "itemized_v2":
            country = db.get(Country, definition["import_country_id"])
            if not country or not country.active:
                error("IMPORT_COUNTRY_REQUIRED", "Выберите действующую страну ввоза из справочника", field="definition.import_country_id")
            for rule in definition["customs_rules"]:
                group = db.scalar(select(ProductGroup).where(
                    ProductGroup.slug == rule["product_group_slug"], ProductGroup.active.is_(True),
                ))
                if not group:
                    error("PRODUCT_GROUP_REQUIRED", "Таможенное правило ссылается на неизвестную товарную группу", field="definition.customs_rules")
        if data.effective_until and data.effective_until < data.effective_from:
            error("PROFILE_DATES", "Дата окончания должна быть не раньше даты начала")
        if data.previous_id and not db.get(CalculationProfile, data.previous_id):
            error("PROFILE_NOT_FOUND", "Исходный профиль не найден", 404)
        profile = CalculationProfile(
            name=data.name,
            previous_id=data.previous_id,
            effective_from=data.effective_from,
            effective_until=data.effective_until,
            definition=definition,
            reason=data.reason,
            author_id=user.id,
        )
        db.add(profile)
        db.flush()
        audit(
            db,
            user,
            "calculation_profile",
            profile.id,
            "create",
            after=serialize(profile),
            reason=data.reason,
        )
        return {"id": profile.id}

    def reconstruct(result: dict) -> dict:
        profile = db.get(CalculationProfile, result["id"])
        return profile_view(db, user, profile)

    return idem(
        db, user, data.idempotency_key, "create-profile", data.model_dump(mode="json"), operation, reconstruct
    )


@router.post("/profiles/{profile_id}/publish")
def publish_profile(profile_id: str, db: DB, user: Actor):
    require_permission(db, user, "profiles.write")
    require_permission(db, user, "templates.write")
    profile = db.get(CalculationProfile, profile_id)
    if not profile:
        error("PROFILE_NOT_FOUND", "Профиль не найден", 404)
    if profile.status == "published":
        error("PROFILE_ALREADY_PUBLISHED", "Профиль уже опубликован", 400)

    # Архивируем предыдущий опубликованный профиль, если это новая версия
    if profile.previous_id:
        prev = db.get(CalculationProfile, profile.previous_id)
        if prev and prev.status == "published":
            prev.status = "archived"
            prev.effective_until = date.today()

    profile.status = "published"
    profile.effective_from = date.today()
    db.flush()
    audit(db, user, "calculation_profile", profile.id, "publish", after=serialize(profile))
    return profile_view(db, user, profile)


@router.post("/requests/{request_id}/calculations/preview")
def preview_calculation(request_id: str, data: CalculationIn, db: DB, user: Actor):
    check_request(db, user, request_id, "calculations.write")
    require_permission(db, user, "finance.purchase.read", request_id)
    require_permission(db, user, "finance.calculations.read", request_id)
    result = build_calculation(db, user, request_id, data)
    previous = latest_calculation(db, request_id)
    if "previous_id" in data.model_fields_set and data.previous_id != (previous.id if previous else None):
        error("CALCULATION_VERSION_CONFLICT", "Основание версии изменилось. Обновите расчёт", 409)
    result, _ = stamp_version(db, request_id, result, previous)
    result, _ = mark_copy(db, request_id, result, "", data.copy_of_id)
    access = RequestAccess(db, user)
    snapshot = filter_calculation_snapshot(db, user, request_id, result, access)
    response = {"saved": False, "snapshot": snapshot}
    if snapshot.get("algorithm_version") == "itemized-v2" and access.allows(request_id, "finance.profit.read"):
        response["profitability_warnings"] = profitability_warnings(snapshot)
    return response


@router.post("/requests/{request_id}/calculations")
def save_calculation(request_id: str, data: CalculationIn, db: DB, user: Actor):
    check_request(db, user, request_id, "calculations.write")
    require_permission(db, user, "finance.purchase.read", request_id)
    require_permission(db, user, "finance.calculations.read", request_id)

    def operation():
        snapshot = build_calculation(db, user, request_id, data)
        if snapshot.get("algorithm_version") == "itemized-v2" and data.delivery_days is None:
            error("DELIVERY_DAYS_REQUIRED", "Проверьте и укажите общий срок поставки", field="delivery_days")
        if data.expected_wave_digest is not None and data.expected_wave_digest != (snapshot.get("wave_distribution") or {}).get("digest"):
            error("WAVE_CHANGED", "Состав или расходы волны изменились. Выполните расчёт заново перед сохранением", 409)
        previous = latest_calculation(db, request_id)
        if "previous_id" in data.model_fields_set and data.previous_id != (previous.id if previous else None):
            error("CALCULATION_VERSION_CONFLICT", "Основание версии изменилось. Обновите расчёт", 409)
        snapshot, reason = stamp_version(db, request_id, snapshot, previous)
        snapshot, reason = mark_copy(db, request_id, snapshot, reason, data.copy_of_id)
        obj = Calculation(
            request_id=request_id,
            profile_id=data.profile_id,
            previous_id=previous.id if previous else None,
            snapshot=snapshot,
            digest=digest(snapshot),
            reason=reason,
            author_id=user.id,
        )
        db.add(obj)
        db.flush()
        from app.business.reviews import review_calculation
        review_calculation(db, user, obj)
        audit(
            db,
            user,
            "calculation",
            obj.id,
            "save",
            after={"digest": obj.digest, "profile_id": obj.profile_id},
            reason=reason,
        )
        return {"id": obj.id}

    def reconstruct(result: dict) -> dict:
        obj = db.get(Calculation, result["id"])
        return calculation_view(db, user, obj)

    return idem(
        db,
        user,
        data.idempotency_key,
        f"save-calculation:{request_id}",
        data.model_dump(mode="json"),
        operation,
        reconstruct,
    )


@router.get("/requests/{request_id}/calculations")
def list_calculations(request_id: str, db: DB, user: Actor,
                      page: int = Query(1, ge=1), page_size: int = Query(100, ge=1, le=100)):
    check_request(db, user, request_id)
    total = db.scalar(select(func.count()).select_from(Calculation).where(Calculation.request_id == request_id)) or 0
    rows = db.scalars(select(Calculation).where(Calculation.request_id == request_id)
                      .order_by(Calculation.created_at.desc(), Calculation.id.desc())
                      .offset((page - 1) * page_size).limit(page_size)).all()
    context = CalculationListContext.for_request(db, user, request_id)
    return {"items": [calculation_view(db, user, row, context) for row in rows],
            "total": total, "page": page, "page_size": page_size}


COSTS_SOURCES = {
    "budget": "общие расходы — бюджет волны",
    "plan": "общие расходы — бюджет плановой волны",
    "proposal": "общие расходы — как в последнем принятом КП волны (бюджет волны не задан)",
    "default": "общие расходы — тариф поставщика и расходы профиля (бюджет волны не задан)",
}


def actual_costs(db, wave: Wave, calculations: list[Calculation], profile, expenses, rates) -> tuple:
    """Shared costs of a wave without a budget of its own: the budget of its plan or, without one, the shared
    costs its latest accepted proposal was priced with, at the current rates. The supplier tariff and the profile
    defaults are the last resort only: a proposal also carries the declarant, the terminal and the like."""
    plan = db.get(Wave, wave.plan_id) if wave.plan_id else None
    configured = db.get(CalculationProfile, plan.budget_profile_id) if plan and plan.budget_profile_id else None
    if configured and plan.budget_expenses is not None:
        definition = deepcopy(configured.definition)
        return (definition, deepcopy(plan.budget_expenses), plan.budget_rates or definition.get("exchange_rates") or [],
                "plan")
    snapshot = max(calculations, key=lambda row: (row.created_at, row.id)).snapshot
    priced = [row for row in normalize_logistics_expenses(
        snapshot.get("resolved_expenses", (snapshot.get("input") or {}).get("expenses")) or [])
        if row.get("scope", "WAVE") == "WAVE"]
    if not priced:
        return profile, expenses, rates, "default"
    # A currency the profile no longer quotes keeps the rate of the proposal.
    known = {row["currency"] for row in rates}
    return profile, priced, [*rates, *(row for row in snapshot.get("rates") or [] if row["currency"] not in known)], \
        "proposal"


def planned_rest(db, wave: Wave, selections: list[dict], targets: dict | None = None,
                 existing_quantity=dec("0")) -> list[dict]:
    """The planned volume not ordered yet, while the wave still takes orders: a working wave shares its costs
    with the rest of its plan, as the proposals priced on the plan did. A closed wave carries them alone."""
    if wave.status not in OPEN_WAVES:
        return []
    plan = wave if wave.kind == "plan" else db.get(Wave, wave.plan_id) if wave.plan_id else None
    if not plan or plan.archived:
        return []
    current_groups = {row["product_group"]["id"] for row in selections}
    existing_group_id = next(iter(current_groups)) if dec(existing_quantity) and len(current_groups) == 1 else None
    return forecast_selections(db, plan, [*selections, *other_plan_orders(db, wave)], targets,
                               existing_quantity=existing_quantity, existing_group_id=existing_group_id)


def other_plan_orders(db, wave: Wave) -> list[dict]:
    """Orders of the wave's plan in its other waves still taking orders: they fill the same planned volume."""
    plan = db.get(Wave, wave.plan_id) if wave.kind == "work" and wave.plan_id else None
    if wave.status not in OPEN_WAVES or not plan or plan.archived:
        return []
    ordered = []
    for other in [plan.id, *db.scalars(select(Wave.id).where(
            Wave.plan_id == plan.id, Wave.archived.is_(False), Wave.status.in_(OPEN_WAVES)))]:
        if other != wave.id:
            ordered += wave_selections(db, other)[0]
    return ordered


def common_calculation_quantity(selections: list[dict], peers: list[dict], existing: Decimal,
                                target: Decimal, comment: str) -> tuple[Decimal, dict]:
    """One scenario volume for the whole supply, including every product group and existing order."""
    if len(comment.strip()) < 3:
        error('PLANNED_VOLUME_COMMENT', 'Укажите причину изменения расчётного количества',
              field='planned_volume_comment')
    rows = [*selections, *peers]
    base = sum((dec(row['quote_item']['quantity']) for row in rows), existing)
    existing_share = dec('1')
    if target < base:
        existing_share = target / base
        for row in rows:
            row['_share'] = str(existing_share)
            row['_scenario_volume'] = True
    elif target > base:
        offered = sum((dec(row['quote_item']['quantity']) for row in selections), dec('0'))
        factor = (target - base) / offered
        for model in selections:
            row = deepcopy(model)
            quote = row['quote_item']
            quote.update(id='scenario:' + quote['id'], quantity=str(dec(quote['quantity']) * factor))
            row['_forecast'] = True
            row['_scenario_volume'] = True
            if row.get('weight') is not None:
                row['weight'] = str(dec(row['weight']) * factor)
            peers.append(row)
    return existing_share, {'quantity': str(target), 'base_quantity': str(base), 'comment': comment.strip()}


def calculation_shares(selections: list[dict], ordered: list[dict], targets: dict, record: dict,
                       *, wave_rows: list[dict] | None = None, existing_quantity=dec("0")) -> Decimal:
    """Business remark of 3 November 2026: «клиент просит КП на 5 шт., но возьмёт только 3».

    The entered volume is the denominator for the scenario, even when it is below the orders already in the
    working wave (remark of 14 November). First reduce this calculation's counted pieces; below the other orders
    reduce every position's counted share proportionally. Offered and allocated quantities stay unchanged.
    Zero retains its earlier meaning: no additional planned pieces. The snapshot records both quantities.

    An aggregate of accepted positions without recoverable rows joins the same scenario in an unambiguous
    one-group wave. Its actual quantity remains unchanged; the returned share scales only its expense basis.
    """
    existing_share = dec("1")
    current_rows = wave_rows if wave_rows is not None else ordered
    existing_group = _wave_existing_group(current_rows, existing_quantity) if targets else None
    for group_id, target in targets.items():
        own = [row for row in selections if row["product_group"]["id"] == group_id
               and row.get("calculation_type", "IMPORT") == "IMPORT"]
        own_quantity = sum((dec(row["quote_item"]["quantity"]) for row in own), dec("0"))
        if not own_quantity:
            continue
        own_ids = {row["quote_item"]["id"] for row in own}
        peers = [row for row in ordered
                 if row["product_group"]["id"] == group_id and row["quote_item"]["id"] not in own_ids
                 and not row.get("_forecast")]
        aggregate = dec(existing_quantity) if group_id == existing_group else dec("0")
        others = sum((dec(row["quote_item"]["quantity"]) for row in peers), aggregate)
        if target >= own_quantity + others or target == 0:
            continue
        if target <= others:
            # Sibling working waves consume the common plan, but they are not part of this supply's
            # expense denominator. Only scale positions actually included in this scenario.
            peers = [row for row in current_rows
                     if row["product_group"]["id"] == group_id and row["quote_item"]["id"] not in own_ids
                     and not row.get("_forecast")]
            others = sum((dec(row["quote_item"]["quantity"]) for row in peers), aggregate)
            if target >= own_quantity + others:
                continue
            share = target / (own_quantity + others)
            for row in [*own, *peers]:
                row["_share"] = str(share)
                row["_scenario_volume"] = True
            if aggregate:
                existing_share = share
            counted = own_quantity * share
        else:
            counted = target - others
            for row in own:
                row["_share"] = str(counted / own_quantity)
        for entry in record["rows"]:
            if entry["product_group_id"] == group_id:
                entry.update(offered_quantity=str(own_quantity), counted_quantity=str(counted))
    return existing_share


def calculation_customs_fees(data: CalculationIn, selections: list[dict], profile: dict) -> dict | None:
    """Business remark of 3 November 2026: the fixed customs fee of a group (73 800 ₽ for columns) changed for
    this calculation, e.g. «клиент оплатил всю пошлину, новым клиентам колонки считаем без неё — поедет одной
    волной». Kept only with a comment; the profile and the wave do not change."""
    if not data.customs_fees:
        return None
    fees = fixed_customs_fees(profile)
    groups = {row["product_group"]["id"]: row["product_group"] for row in selections
              if row.get("calculation_type", "IMPORT") == "IMPORT"}
    charged, rows = {}, []
    for index, entry in enumerate(data.customs_fees):
        group = groups.get(entry.product_group_id)
        if not group or group["slug"] not in fees:
            error("CUSTOMS_FEE_GROUP", "У позиций этой товарной группы в расчёте нет фиксированного таможенного сбора",
                  field=f"customs_fees.{index}.product_group_id")
        if any(row["product_group_id"] == group["id"] for row in rows) or group["slug"] in charged:
            error("CUSTOMS_FEE_GROUP", "Товарная группа указана повторно", field=f"customs_fees.{index}.product_group_id")
        if entry.amount == fees[group["slug"]]:
            continue
        charged[group["slug"]] = str(entry.amount)
        rows.append({"product_group_id": group["id"], "product_group_name": group["name"],
                     "profile_amount": str(fees[group["slug"]]), "amount": str(entry.amount)})
    if not charged:
        return None
    comment = data.customs_fee_comment.strip()
    if len(comment) < 3:
        error("CUSTOMS_FEE_COMMENT", "Таможенный сбор в расчёте меняется только с комментарием: укажите причину",
              field="customs_fee_comment")
    return {"comment": comment, "rows": rows, "charged": charged}


def volume_plan(db, wave: Wave) -> Wave | None:
    """The wave whose planned volume a calculation on `wave` divides its costs by."""
    if wave.kind == "plan":
        return wave
    plan = db.get(Wave, wave.plan_id) if wave.plan_id else None
    return plan if plan and not plan.archived else None


def planned_volume_rows(db, wave: Wave) -> list[dict]:
    """Planned pieces by product group, without prices: what the calculation form offers to change."""
    plan = volume_plan(db, wave)
    if not plan:
        return []
    rows = []
    for forecast in db.scalars(select(WaveForecast).where(WaveForecast.wave_id == plan.id, WaveForecast.active.is_(True))
                               .order_by(WaveForecast.created_at, WaveForecast.id)):
        group = db.get(ProductGroup, forecast.product_group_id)
        rows.append({"product_group_id": group.id, "product_group_name": group.name,
                     "wave_quantity": str(forecast.target_quantity), "plan_id": plan.id, "plan_number": plan.number})
    return rows


def calculation_planned_volume(db, wave: Wave, data: CalculationIn, selections: list[dict], peers=(),
                               existing_quantity=dec("0")) -> tuple:
    """Business remark of 28 October 2026: the planned volume of the wave is changed by hand inside a
    calculation. It changes only this calculation, never the wave, and is kept only with a comment.

    A product group of the calculation the plan has no volume for may get one too (remark of 30 October):
    its planned pieces are priced and weighed like the calculation's own position of that group.

    Returns the pieces by product group of the plan, the pieces of groups outside the plan, and what the
    snapshot records."""
    if not data.planned_volume:
        return None, None, None
    existing_group = _wave_existing_group([*selections, *peers], existing_quantity)
    known = {row["product_group_id"]: row for row in planned_volume_rows(db, wave)}
    for row in selections:
        group = row["product_group"]
        if row.get("calculation_type", "IMPORT") == "IMPORT" and group["id"] not in known:
            known[group["id"]] = {"product_group_id": group["id"], "product_group_name": group["name"],
                                  "wave_quantity": "0", "in_plan": False}
    targets = {}
    for index, row in enumerate(data.planned_volume):
        if row.product_group_id not in known:
            error("PLANNED_VOLUME_GROUP", "Этой товарной группы нет ни в плановой волне, ни в позициях расчёта",
                  field=f"planned_volume.{index}.product_group_id")
        if row.product_group_id in targets:
            error("PLANNED_VOLUME_GROUP", "Товарная группа указана повторно", field=f"planned_volume.{index}.product_group_id")
        targets[row.product_group_id] = row.quantity
    ordered = {}
    for row in [*selections, *peers]:
        group_id = row["product_group"]["id"]
        ordered[group_id] = ordered.get(group_id, dec("0")) + dec(row["quote_item"]["quantity"])
    if existing_group is not None:
        ordered[existing_group] = ordered.get(existing_group, dec("0")) + dec(existing_quantity)
    changed = {group_id: quantity for group_id, quantity in targets.items()
               if quantity != dec(known[group_id]["wave_quantity"])
               or 0 < quantity < ordered.get(group_id, dec("0"))}
    if not changed:
        return None, None, None
    if not data.divide_wave_expenses:
        error("PLANNED_VOLUME_UNDIVIDED", "Плановый объём не учитывается, когда расходы волны не делятся",
              field="planned_volume")
    comment = data.planned_volume_comment.strip()
    if len(comment) < 3:
        error("PLANNED_VOLUME_COMMENT", "Плановый объём в расчёте сохраняется только с комментарием: "
              "укажите, почему он отличается от волны", field="planned_volume_comment")
    record = {"comment": comment, "rows": [
        {**{key: known[group_id][key] for key in ("product_group_id", "product_group_name", "wave_quantity")},
         "quantity": str(quantity), **({"in_plan": False} if known[group_id].get("in_plan") is False else {})}
        for group_id, quantity in changed.items()]}
    in_plan = {group_id: quantity for group_id, quantity in changed.items() if known[group_id].get("in_plan") is not False}
    extra = {group_id: quantity for group_id, quantity in changed.items() if known[group_id].get("in_plan") is False}
    return in_plan, extra, record


def manual_forecasts(selections: list[dict], counted: list[dict], extra: dict | None,
                     existing_quantity=dec("0")) -> list[dict]:
    """Planned pieces of a group outside the plan: the rest of the entered volume, priced and weighed per piece
    like the calculation's first position of that group."""
    existing_group = _wave_existing_group(counted, existing_quantity) if extra else None
    result = []
    for group_id, target in (extra or {}).items():
        model = next(row for row in selections if row["product_group"]["id"] == group_id)
        aggregate = dec(existing_quantity) if group_id == existing_group else dec("0")
        ordered = sum((dec(row["quote_item"]["quantity"]) for row in counted
                       if row["product_group"]["id"] == group_id), aggregate)
        rest = target - ordered
        if rest <= 0:
            continue
        row = deepcopy(model)
        quantity = dec(model["quote_item"]["quantity"])
        row["quote_item"].update(id="planned:" + group_id, quote_id="planned:" + group_id, quantity=str(rest))
        row["nomenclature"] = {**row["nomenclature"], "name": "План в расчёте — " + row["product_group"]["name"]}
        row["packing"] = {**row["packing"], "display_name": "плановые единицы"}
        row["_forecast"] = True
        if row.get("weight") is not None:
            row["weight"] = str(dec(row["weight"]) * rest / quantity)
        result.append(row)
    return result


def accepted_costs(accepted: list[tuple], calculated: dict) -> Decimal:
    """Costs of the accepted lines: their own part as saved, the shared costs as `calculated` spreads them."""
    current_lines = {line['line_id']: line for line in calculated['lines']}
    costs = dec('0')
    for allocation, old, snapshot, _ in accepted:
        quantity = allocation.quantity
        factor = quantity / dec(old['quantity'])
        detail = old['detail']
        new = current_lines['allocation:' + allocation.id]
        current_factor = quantity / dec(new['quantity'])
        wave_names = {expense['name'] for expense in normalize_logistics_expenses(
            snapshot.get('resolved_expenses', snapshot.get('input', {}).get('expenses', []) or []))
                      if expense.get('scope', 'WAVE') == 'WAVE' and expense.get('include_in_cost', True)}
        old_shared = sum((dec(old.get('expense_details', {}).get(name, '0')) for name in wave_names), dec('0'))
        old_vat = dec('0') if snapshot.get('vat_deductible', snapshot.get('profile', {}).get('vat_deduction_mode', True)) else dec(detail.get('import_vat', '0'))
        new_vat = dec('0') if snapshot.get('vat_deductible', snapshot.get('profile', {}).get('vat_deduction_mode', True)) else dec(new['detail']['import_vat'])
        old_base = (dec(detail['cost']) - old_shared - dec(detail['customs_fee']) - dec(detail['duty']) - old_vat) * factor
        new_shared = dec(new['detail']['international_logistics']) + dec(new['detail']['general_expenses'])
        costs += old_base + (new_shared + dec(new['detail']['customs_fee']) + dec(new['detail']['duty']) + new_vat) * current_factor
    return costs


def wave_actual_summary(db, wave_id, profile, expenses, rates, budgeted=True):
    """Accepted sales keep their prices; only shared wave costs are redistributed.

    Business remark of 19 October 2026: a wave without a budget takes the shared costs of its plan or of its
    latest accepted proposal (`actual_costs`), and while it still takes orders the planned volume not ordered
    yet shares them (`planned_rest`), as when the proposals were priced. What the accepted lines would earn
    shipped alone is given apart as `accepted_only_*`.
    """
    wave = db.get(Wave, wave_id)
    selections, accepted, calculations = {}, [], []
    for allocation in db.scalars(select(WaveAllocation).where(WaveAllocation.wave_id == wave_id, WaveAllocation.active.is_(True))):
        execution = db.get(Execution, allocation.execution_id)
        proposal = db.get(CommercialDocument, execution.proposal_id)
        if not proposal:
            return {'status': 'incomplete', 'message': 'Для принятой позиции отсутствует исходный документ'}
        calculation = db.get(Calculation, proposal.calculation_id)
        line = next((line for line in calculation.snapshot.get('lines', []) if line['line_id'] == execution.line_id), None)
        if not line:
            return {'status': 'incomplete', 'message': 'Нет сохранённого расчёта принятой позиции'}
        input_selection = next((row for row in (calculation.snapshot.get("input") or {}).get("selections", [])
                                if row.get("quote_item_id") == execution.quote_item_id), None)
        selection = selection_from_saved_line(line, execution.request_id, allocation.quantity, input_selection)
        if not selection:
            return {'status': 'incomplete', 'message': 'Для старой позиции нет базы таможенной стоимости'}
        key = "allocation:" + allocation.id
        selection["quote_item"]["id"] = key
        selections[key] = selection
        accepted.append((allocation, line, calculation.snapshot, execution))
        calculations.append(calculation)
    if not accepted:
        return {'status': 'empty', 'message': 'В волну ещё не распределены принятые позиции'}
    source = "budget"
    if not budgeted:
        profile, expenses, rates, source = actual_costs(db, wave, calculations, profile, expenses, rates)
    planned = planned_rest(db, wave, list(selections.values()))
    current = calculate_itemized(profile, [*selections.values(), *planned], expenses, rates)
    costs = accepted_costs(accepted, current)
    sales = sale_net = prepaid = deferred = dec('0')
    for allocation, _, snapshot, execution in accepted:
        # Execution amounts preserve document rounding, including partial acceptance.
        execution_factor = allocation.quantity / execution.quantity
        total = dec(execution.snapshot['total']) * execution_factor
        net = dec(execution.snapshot['net']) * execution_factor
        sales += total
        sale_net += net
        terms = snapshot.get('payment_terms') or {}
        prepaid += total * dec(terms.get('prepayment_percent', '100')) / 100
        deferred += total * dec(terms.get('deferred_percent', '0')) / 100
    profit = sale_net - costs
    planned_quantity = sum((dec(row["quote_item"]["quantity"]) for row in planned), dec('0'))
    basis = ['Принятые и распределённые позиции: цены документов', COSTS_SOURCES[source]]
    if planned_quantity:
        basis.append(f'пока волна комплектуется, общие расходы делятся и на плановый остаток '
                     f'{format(planned_quantity.normalize(), "f")} шт., как в КП')
    basis.append('финансирование и бонусы по сохранённому расчёту')
    result = {key: format(value.quantize(dec('.01')), 'f') for key, value in {
        'sales': sales, 'sale_net': sale_net, 'cost': costs, 'profit': profit,
        'prepayment_total': prepaid, 'deferred_total': deferred,
        **profitability_metrics(profit, sale_net, costs),
    }.items()} | {'status': 'current', 'customs_fee_1': current['wave_distribution']['customs_fee_1'],
                 'customs_fee_2': current['wave_distribution']['customs_fee_2'], 'costs_source': source,
                 'planned_quantity': format(planned_quantity.normalize(), 'f') if planned_quantity else '0',
                 'basis': '; '.join(basis)}
    if planned_quantity:
        # Shipped with the accepted lines only, the wave carries all its shared costs alone.
        alone = accepted_costs(accepted, calculate_itemized(profile, list(selections.values()), expenses, rates))
        result |= {key: format(value.quantize(dec('.01')), 'f') for key, value in {
            'accepted_only_cost': alone, 'accepted_only_profit': sale_net - alone,
            'accepted_only_profitability_percent': profitability_metrics(
                sale_net - alone, sale_net, alone)['profitability_percent'],
        }.items()}
    return result
