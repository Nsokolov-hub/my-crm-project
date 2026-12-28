"""Wave «Расходы» tab: shared expenses laid into approved calculations in work and their coverage by КП.

Business specification (17 December 2026):
- Expenses appear once a calculation is approved and put into work (active wave allocations).
- For each wave-scoped expense (e.g. international logistics of 40 000), shows how much of that target is
  covered by the approved commercial proposals in the wave and how much still needs to be covered.
- When a later approved calculation in the wave sets a new amount for an expense (e.g. 80 000 INR instead of
  40 000), the amounts are NOT summed: the latest calculation's amount (80 000 INR) supersedes the earlier one,
  and coverage percentage and remaining balance are shown against that 80 000 INR target.
"""

from dataclasses import dataclass, field
from datetime import datetime, timezone
from decimal import Decimal
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.models import User
from app.core.security import can, has_request_permission
from app.core.service import plain, prefetch
from app.crm.models import Counterparty
from app.crm.models import Request as CRMRequest

from .calculator import dec
from .logistics import normalize_logistics_expenses
from .models import Approval, Calculation, CommercialDocument, Execution, Wave, WaveAllocation
from .waves import OPEN_WAVES

STAGE_PRIORITY: dict[str, int] = {
    'INTERNATIONAL_LOGISTICS': 0,
    'DOMESTIC_LOGISTICS': 1,
    'GENERAL': 2,
    'CUSTOMS_FEE': 3,
}


def _money_str(value: Decimal) -> str:
    return format(value.quantize(Decimal('0.01')), 'f')


def _qty_str(value: Decimal) -> str:
    if not value:
        return '0'
    return format(value.normalize(), 'f')


def _utc(moment: datetime | None) -> datetime:
    if moment is None:
        return datetime.min.replace(tzinfo=timezone.utc)
    return moment if moment.tzinfo is not None else moment.replace(tzinfo=timezone.utc)


def _fx_rates(snapshot: dict[str, Any]) -> dict[str, Decimal]:
    rates: dict[str, Decimal] = {'RUB': Decimal('1')}
    for row in snapshot.get('rates') or []:
        code = str(row.get('currency') or '').strip().upper()
        if not code:
            continue
        quoted = dec(row.get('quoted_units') or '1')
        per_unit = dec(row.get('management_per_unit') or '0')
        if quoted > 0 and per_unit > 0:
            rates[code] = per_unit / quoted
    return rates


@dataclass
class _CalcExpenseSpec:
    name: str
    stage: str
    calculation_type: str
    method: str
    currency: str
    target_amount: Decimal
    target_rub: Decimal
    fx_rate: Decimal
    parts_rub: dict[str, Decimal] = field(default_factory=dict)


@dataclass
class _ProposalContribution:
    proposal_id: str
    proposal_number: str
    request_id: str
    request_number: str
    client_name: str | None
    calculation_id: str
    calculation_number: str | None
    calculated_at: str | None
    quantity: Decimal = Decimal('0')
    amount_rub: Decimal = Decimal('0')
    orig_currency: str = 'RUB'
    orig_target: Decimal = Decimal('0')
    orig_target_rub: Decimal = Decimal('0')


def _extract_wave_expense_specs(snapshot: dict[str, Any]) -> dict[str, _CalcExpenseSpec]:
    resolved_raw = snapshot.get('resolved_expenses') or (snapshot.get('input') or {}).get('expenses') or []
    resolved = normalize_logistics_expenses(list(resolved_raw)) if isinstance(resolved_raw, list) else []
    resolved_by_name = {
        str(row.get('name') or '').strip(): row for row in resolved if str(row.get('name') or '').strip()
    }
    fx = _fx_rates(snapshot)
    specs: dict[str, _CalcExpenseSpec] = {}

    for alloc in snapshot.get('expense_allocations') or []:
        if (alloc.get('scope') or 'WAVE') != 'WAVE':
            continue
        name = str(alloc.get('name') or '').strip()
        if not name:
            continue
        res = resolved_by_name.get(name, {})
        if res.get('scope') == 'REQUEST':
            continue
        stage = str(alloc.get('stage') or res.get('stage') or 'GENERAL')
        calc_type = str(alloc.get('calculation_type') or res.get('calculation_type') or 'FIXED')
        method = str(alloc.get('method') or res.get('method') or 'BY_QUANTITY')
        raw_currency = str(res.get('currency') or alloc.get('currency') or 'RUB').strip().upper() or 'RUB'
        target_rub = dec(alloc.get('amount') or '0')

        if calc_type in ('FIXED', 'MANUAL'):
            currency = raw_currency
            if currency == 'RUB':
                target_orig = target_rub
                rate = Decimal('1')
            else:
                raw_input_amount = res.get('amount')
                res_amount = dec(raw_input_amount) if raw_input_amount not in (None, '') else Decimal('0')
                if res_amount > 0:
                    target_orig = res_amount
                    rate = (target_rub / res_amount) if target_rub > 0 else fx.get(currency, Decimal('1'))
                else:
                    rate = fx.get(currency, Decimal('1'))
                    target_orig = (target_rub / rate) if rate > 0 else target_rub
        elif calc_type == 'BRACKET' and raw_currency != 'RUB' and raw_currency in fx and fx[raw_currency] > 0:
            currency = raw_currency
            rate = fx[raw_currency]
            target_orig = target_rub / rate
        else:
            currency = 'RUB'
            rate = Decimal('1')
            target_orig = target_rub

        parts = {
            str(key): dec(val or '0')
            for key, val in (alloc.get('parts') or {}).items()
            if val not in (None, '')
        }
        specs[name] = _CalcExpenseSpec(
            name=name,
            stage=stage,
            calculation_type=calc_type,
            method=method,
            currency=currency,
            target_amount=target_orig,
            target_rub=target_rub,
            fx_rate=rate if rate > 0 else Decimal('1'),
            parts_rub=parts,
        )

    wave_dist = snapshot.get('wave_distribution') or {}
    wave_fee_rub = dec(wave_dist.get('customs_fee') or '0')
    fee_parts: dict[str, Decimal] = {}
    for line in snapshot.get('lines') or []:
        detail = line.get('detail') or {}
        if detail.get('customs_fee') not in (None, ''):
            fee_val = dec(detail['customs_fee'])
            for key_field in ('line_id', 'quote_item_id'):
                key_val = line.get(key_field)
                if key_val:
                    fee_parts[str(key_val)] = fee_val
    if (wave_fee_rub > 0 or any(val > 0 for val in fee_parts.values())) and 'Таможенный сбор' not in specs:
        specs['Таможенный сбор'] = _CalcExpenseSpec(
            name='Таможенный сбор',
            stage='CUSTOMS_FEE',
            calculation_type='BRACKET',
            method='BY_QUANTITY',
            currency='RUB',
            target_amount=wave_fee_rub,
            target_rub=wave_fee_rub,
            fx_rate=Decimal('1'),
            parts_rub=fee_parts,
        )

    return specs


def _line_share_rub(
    spec: _CalcExpenseSpec,
    line: dict[str, Any] | None,
    execution: Execution,
    factor: Decimal,
) -> Decimal:
    candidate_keys: list[str] = []
    if line:
        for field_name in ('line_id', 'quote_item_id'):
            val = line.get(field_name)
            if val:
                candidate_keys.append(str(val))
    for val in (execution.line_id, execution.quote_item_id):
        if val and str(val) not in candidate_keys:
            candidate_keys.append(str(val))
    for key in candidate_keys:
        if key in spec.parts_rub:
            return spec.parts_rub[key] * factor
    if line:
        exp_details = line.get('expense_details') or {}
        if spec.name in exp_details:
            return dec(exp_details[spec.name] or '0') * factor
        detail = line.get('detail') or {}
        if spec.stage == 'CUSTOMS_FEE' and 'customs_fee' in detail:
            return dec(detail['customs_fee'] or '0') * factor
    return Decimal('0')


def _build_working_wave_expenses(db: Session, user: User, wave: Wave) -> dict[str, Any]:
    raw_allocations = list(
        db.scalars(
            select(WaveAllocation)
            .where(WaveAllocation.wave_id == wave.id, WaveAllocation.active.is_(True))
            .order_by(WaveAllocation.created_at, WaveAllocation.id)
        )
    )
    if not raw_allocations:
        return {
            'kind': 'work',
            'status': 'empty',
            'wave_id': wave.id,
            'wave_number': wave.number,
            'items': [],
            'proposals': [],
            'totals_rub': None,
        }

    executions = prefetch(db, Execution, (row.execution_id for row in raw_allocations))
    live_allocations = [
        row
        for row in raw_allocations
        if (ex := executions.get(row.execution_id)) is not None and ex.quantity > ex.cancelled_quantity
    ]
    if not live_allocations:
        return {
            'kind': 'work',
            'status': 'empty',
            'wave_id': wave.id,
            'wave_number': wave.number,
            'items': [],
            'proposals': [],
            'totals_rub': None,
        }

    request_ids = {executions[row.execution_id].request_id for row in live_allocations}
    for request_id in request_ids:
        if not (
            has_request_permission(db, user, request_id, 'requests.read')
            and has_request_permission(db, user, request_id, 'finance.purchase.read')
            and has_request_permission(db, user, request_id, 'finance.calculations.read')
        ):
            return {
                'kind': 'work',
                'status': 'restricted',
                'wave_id': wave.id,
                'wave_number': wave.number,
                'items': [],
                'proposals': [],
                'totals_rub': None,
            }

    requests = prefetch(db, CRMRequest, request_ids)
    clients = prefetch(db, Counterparty, (req.client_id for req in requests.values()))
    proposals = prefetch(db, CommercialDocument, (executions[row.execution_id].proposal_id for row in live_allocations))
    calculations = prefetch(db, Calculation, (doc.calculation_id for doc in proposals.values() if doc.calculation_id))
    approvals = prefetch(db, Approval, (row.approval_id for row in live_allocations))

    calc_Specs: dict[str, dict[str, _CalcExpenseSpec]] = {}
    calc_order_key: dict[str, tuple[datetime, datetime, str]] = {}

    for alloc in live_allocations:
        ex = executions[alloc.execution_id]
        doc = proposals.get(ex.proposal_id)
        calc = calculations.get(doc.calculation_id) if doc else None
        if not calc:
            continue
        if calc.id not in calc_Specs:
            calc_Specs[calc.id] = _extract_wave_expense_specs(calc.snapshot or {})
        approval = approvals.get(alloc.approval_id)
        approved_at = _utc(approval.decided_at if approval and approval.decided_at else alloc.created_at)
        calc_at = _utc(calc.created_at)
        key = (calc_at, approved_at, calc.id)
        if calc.id not in calc_order_key or key > calc_order_key[calc.id]:
            calc_order_key[calc.id] = key

    ordered_calc_ids = sorted(calc_Specs.keys(), key=lambda cid: calc_order_key[cid])

    # Determine latest active target per expense name across chronologically ordered calculations.
    latest_spec_by_name: dict[str, tuple[_CalcExpenseSpec, str]] = {}
    appearance_order: list[str] = []
    for cid in ordered_calc_ids:
        for name, spec in calc_Specs[cid].items():
            if name not in appearance_order:
                appearance_order.append(name)
            if name not in latest_spec_by_name or spec.target_amount > 0:
                latest_spec_by_name[name] = (spec, cid)

    # Accumulate covered amounts per expense and per proposal.
    per_expense_proposals: dict[str, dict[str, _ProposalContribution]] = {
        name: {} for name in appearance_order
    }
    proposal_summaries: dict[str, dict[str, Any]] = {}

    for alloc in live_allocations:
        ex = executions[alloc.execution_id]
        doc = proposals.get(ex.proposal_id)
        calc = calculations.get(doc.calculation_id) if doc else None
        req = requests.get(ex.request_id)
        client = clients.get(req.client_id) if req else None
        if not doc or not calc:
            continue
        snapshot = calc.snapshot or {}
        lines = snapshot.get('lines') or []
        line = next(
            (
                candidate
                for candidate in lines
                if candidate.get('line_id') == ex.line_id
                or (ex.quote_item_id and candidate.get('quote_item_id') == ex.quote_item_id)
            ),
            None,
        )
        line_qty = dec(line.get('quantity') or '0') if line else dec(ex.quantity)
        factor = (alloc.quantity / line_qty) if line_qty > 0 else Decimal('0')
        calc_number = str(snapshot.get('calculation_number') or f'V{snapshot.get("version_number") or 1}')

        p_summary = proposal_summaries.setdefault(
            doc.id,
            {
                'proposal_id': doc.id,
                'proposal_number': doc.number,
                'request_id': ex.request_id,
                'request_number': req.number if req else '—',
                'client_name': client.name if client else None,
                'calculation_id': calc.id,
                'calculation_number': calc_number,
                'calculated_at': plain(calc.created_at),
                'quantity': Decimal('0'),
                'covered_rub': Decimal('0'),
            },
        )
        p_summary['quantity'] += alloc.quantity

        specs_for_calc = calc_Specs.get(calc.id, {})
        for name, spec in specs_for_calc.items():
            share_rub = _line_share_rub(spec, line, ex, factor)
            p_summary['covered_rub'] += share_rub
            bucket = per_expense_proposals[name].setdefault(
                doc.id,
                _ProposalContribution(
                    proposal_id=doc.id,
                    proposal_number=doc.number,
                    request_id=ex.request_id,
                    request_number=req.number if req else '—',
                    client_name=client.name if client else None,
                    calculation_id=calc.id,
                    calculation_number=calc_number,
                    calculated_at=plain(calc.created_at),
                    orig_currency=spec.currency,
                    orig_target=spec.target_amount,
                    orig_target_rub=spec.target_rub,
                ),
            )
            bucket.quantity += alloc.quantity
            bucket.amount_rub += share_rub

    sorted_names = sorted(
        appearance_order,
        key=lambda n: (STAGE_PRIORITY.get(latest_spec_by_name[n][0].stage, 9), appearance_order.index(n)),
    )

    items: list[dict[str, Any]] = []
    total_target_rub = Decimal('0')
    total_covered_rub = Decimal('0')

    for name in sorted_names:
        target_spec, source_cid = latest_spec_by_name[name]
        source_calc = calculations[source_cid]
        source_snap = source_calc.snapshot or {}
        source_req = requests.get(source_calc.request_id)
        currency = target_spec.currency
        target_amount = target_spec.target_amount.quantize(Decimal('0.01'))
        target_rub = target_spec.target_rub.quantize(Decimal('0.01'))

        covered_amount = Decimal('0')
        covered_rub = Decimal('0')
        breakdown: list[dict[str, Any]] = []

        # Order breakdown chronologically by calculation.
        contributions = sorted(
            per_expense_proposals[name].values(),
            key=lambda c: calc_order_key.get(c.calculation_id, (_utc(None), _utc(None), c.calculation_id)),
        )
        for contrib in contributions:
            c_rub = contrib.amount_rub
            if currency == 'RUB':
                c_amount = c_rub
            elif contrib.orig_currency == currency and contrib.orig_target > 0 and contrib.orig_target_rub > 0:
                c_amount = c_rub * (contrib.orig_target / contrib.orig_target_rub)
            else:
                c_amount = (c_rub / target_spec.fx_rate) if target_spec.fx_rate > 0 else c_rub

            covered_amount += c_amount
            covered_rub += c_rub
            share_pct = (
                (c_amount / target_amount * Decimal('100')).quantize(Decimal('0.01'))
                if target_amount > 0
                else Decimal('0.00')
            )
            breakdown.append(
                {
                    'proposal_id': contrib.proposal_id,
                    'proposal_number': contrib.proposal_number,
                    'request_id': contrib.request_id,
                    'request_number': contrib.request_number,
                    'client_name': contrib.client_name,
                    'calculation_number': contrib.calculation_number,
                    'calculated_at': contrib.calculated_at,
                    'quantity': _qty_str(contrib.quantity),
                    'covered_amount': _money_str(c_amount),
                    'covered_rub': _money_str(c_rub),
                    'currency': currency,
                    'fill_percent': _money_str(share_pct),
                    'is_target_source': contrib.calculation_id == source_cid,
                }
            )

        covered_q = covered_amount.quantize(Decimal('0.01'))
        covered_rub_q = covered_rub.quantize(Decimal('0.01'))
        remaining_q = max(Decimal('0'), target_amount - covered_q)
        remaining_rub_q = max(Decimal('0'), target_rub - covered_rub_q)
        over_q = max(Decimal('0'), covered_q - target_amount)
        pct = (
            (covered_q / target_amount * Decimal('100')).quantize(Decimal('0.01'))
            if target_amount > 0
            else (Decimal('100.00') if covered_q > 0 else Decimal('0.00'))
        )

        total_target_rub += target_rub
        total_covered_rub += covered_rub_q

        items.append(
            {
                'name': name,
                'stage': target_spec.stage,
                'calculation_type': target_spec.calculation_type,
                'method': target_spec.method,
                'currency': currency,
                'target_amount': _money_str(target_amount),
                'target_rub': _money_str(target_rub),
                'covered_amount': _money_str(covered_q),
                'covered_rub': _money_str(covered_rub_q),
                'remaining_amount': _money_str(remaining_q),
                'remaining_rub': _money_str(remaining_rub_q),
                'overcovered_amount': _money_str(over_q),
                'fill_percent': _money_str(pct),
                'filled': covered_q >= target_amount and target_amount > 0,
                'source_calculation_id': source_cid,
                'source_calculation_number': source_snap.get('calculation_number'),
                'source_request_id': source_calc.request_id,
                'source_request_number': source_req.number if source_req else None,
                'source_calculated_at': plain(source_calc.created_at),
                'proposals': breakdown,
            }
        )

    total_remaining_rub = max(Decimal('0'), total_target_rub - total_covered_rub)
    total_pct = (
        (total_covered_rub / total_target_rub * Decimal('100')).quantize(Decimal('0.01'))
        if total_target_rub > 0
        else Decimal('0.00')
    )

    ordered_proposals = sorted(
        proposal_summaries.values(),
        key=lambda row: calc_order_key.get(row['calculation_id'], (_utc(None), _utc(None), row['calculation_id'])),
    )

    return {
        'kind': 'work',
        'status': 'current' if items else 'empty',
        'wave_id': wave.id,
        'wave_number': wave.number,
        'calculations_count': len(ordered_calc_ids),
        'proposals_count': len(ordered_proposals),
        'items': items,
        'proposals': [
            {
                **row,
                'quantity': _qty_str(row['quantity']),
                'covered_rub': _money_str(row['covered_rub']),
            }
            for row in ordered_proposals
        ],
        'totals_rub': {
            'target_rub': _money_str(total_target_rub),
            'covered_rub': _money_str(total_covered_rub),
            'remaining_rub': _money_str(total_remaining_rub),
            'fill_percent': _money_str(total_pct),
            'filled': total_covered_rub >= total_target_rub and total_target_rub > 0,
        }
        if items
        else None,
    }


def build_wave_expenses_tab(db: Session, user: User, wave: Wave) -> dict[str, Any] | None:
    if not (can(db, user, 'finance.purchase.read') and can(db, user, 'finance.calculations.read')):
        return None
    if wave.kind == 'plan':
        working_rows = list(
            db.scalars(
                select(Wave)
                .where(Wave.plan_id == wave.id, Wave.archived.is_(False), Wave.status.in_(OPEN_WAVES))
                .order_by(Wave.created_at, Wave.id)
            )
        )
        working_summaries = [_build_working_wave_expenses(db, user, child) for child in working_rows]
        return {
            'kind': 'plan',
            'status': 'plan',
            'wave_id': wave.id,
            'wave_number': wave.number,
            'items': [],
            'proposals': [],
            'totals_rub': None,
            'working_waves': working_summaries,
        }
    return _build_working_wave_expenses(db, user, wave)
