"""Wave «Расходы» tab: expense target from latest approved calculation and coverage percentage by КП."""

from sqlalchemy import select

from app.crm.models import Currency, QuoteItem, RequestItem
from tests.support.business import cmd, handoff, peer_request, release, structured, wave_row
from tests.support.crm import login


def test_wave_expenses_tab_tracks_coverage_and_replaces_target_with_latest_calculation(crm):
    req1, data1, seller, supplier = structured(crm, mode='IMPORT', wave_kind='plan')
    plan_id = req1['wave_id']
    plan = wave_row(crm, plan_id)

    # Ensure INR currency exists in directory for the 80 000 INR second calculation.
    with crm['sessions'].begin() as db:
        if not db.scalar(select(Currency.id).where(Currency.code == 'INR')):
            db.add(Currency(name='Индийская рупия', code='INR', active=True))
        quote = db.get(QuoteItem, data1['selections'][0]['quote_item_id'])
        group_id = db.get(RequestItem, quote.source_request_item_id).product_group_id
        item_template = {
            'nomenclature_id': quote.nomenclature_id,
            'packing_id': quote.packing_id,
            'quantity': '1',
            'unit_price': '1000',
            'currency_id': quote.currency_id,
            'delivery_days': 7,
        }

    # Planned wave volume = 8 pcs so 5 pcs in calculation 1 cover 5/8 = 25 000 of 40 000!
    cmd(
        crm,
        f'/waves/{plan_id}/forecasts',
        {
            'version': plan['version'],
            'product_group_id': group_id,
            'target_quantity': '8',
            'unit_price_rub': '1000',
            'reason': 'Плановый объём 8 шт.',
        },
        method='put',
    )

    # Before any calculation is approved into work, the plan has no open working waves yet.
    assert wave_row(crm, plan_id)['expenses_tab']['working_waves'] == []

    # First calculation: 40 000 RUB laid on international logistics, 5 pcs out of 8 -> КП 1 covers 25 000 RUB, remaining 15 000 RUB.
    req1_fresh = crm['client'].get(f'/api/v1/requests/{req1["id"]}').json()
    calc1 = cmd(
        crm,
        f'/requests/{req1["id"]}/calculations',
        {
            **data1,
            'request_version': req1_fresh['version'],
            'selections': [{'quote_item_id': data1['selections'][0]['quote_item_id'], 'quantity': '5'}],
            'expenses': [
                {
                    'name': 'Международная логистика',
                    'amount': '40000',
                    'currency': 'RUB',
                    'method': 'BY_QUANTITY',
                    'stage': 'INTERNATIONAL_LOGISTICS',
                    'scope': 'WAVE',
                    'calculation_type': 'FIXED',
                },
                {
                    'name': 'Декларант',
                    'amount': '16000',
                    'currency': 'RUB',
                    'method': 'BY_QUANTITY',
                    'stage': 'GENERAL',
                    'scope': 'WAVE',
                    'calculation_type': 'FIXED',
                },
            ],
        },
    )
    _, exec1 = release(crm, req1_fresh, calc1, '5')

    # Approve and put into work -> creates open working wave and active allocation.
    handoff(crm, req1_fresh, exec1)
    [working_summary] = wave_row(crm, plan_id)['working_waves']
    work_wave = wave_row(crm, working_summary['id'])
    tab1 = work_wave['expenses_tab']
    assert tab1['status'] == 'current'
    assert tab1['calculations_count'] == 1

    logistics1 = next(item for item in tab1['items'] if item['name'] == 'Международная логистика')
    assert logistics1['currency'] == 'RUB'
    assert logistics1['target_amount'] == '40000.00'
    assert logistics1['covered_amount'] == '25000.00'
    assert logistics1['remaining_amount'] == '15000.00'
    assert logistics1['fill_percent'] == '62.50'
    assert logistics1['filled'] is False

    # Second calculation in the same working wave: 80 000 INR laid on international logistics (2 pcs out of 8 = 20 000 INR).
    # Target must NOT sum (40k + 80k) and must NOT show 40k: it shows ONLY 80 000 INR and fill % against 80 000 INR!
    req2, quote2 = peer_request(crm, seller, supplier, item_template, working_summary['id'])
    calc2 = cmd(
        crm,
        f'/requests/{req2["id"]}/calculations',
        {
            'request_version': req2['version'],
            'profile_id': data1['profile_id'],
            'delivery_days': 14,
            'selections': [{'quote_item_id': quote2['id'], 'quantity': '2'}],
            'rates': [
                {
                    'currency': 'INR',
                    'management_per_unit': '1',
                    'quoted_units': '1',
                    'date': '2026-12-17',
                    'source': 'ЦБ',
                }
            ],
            'expenses': [
                {
                    'name': 'Международная логистика',
                    'amount': '80000',
                    'currency': 'INR',
                    'method': 'BY_QUANTITY',
                    'stage': 'INTERNATIONAL_LOGISTICS',
                    'scope': 'WAVE',
                    'calculation_type': 'FIXED',
                }
            ],
            'delivery_required': False,
        },
    )
    _, exec2 = release(crm, req2, calc2, '2')
    handoff(crm, req2, exec2)

    work_wave2 = wave_row(crm, working_summary['id'])
    tab2 = work_wave2['expenses_tab']
    assert tab2['status'] == 'current'
    assert tab2['calculations_count'] == 2
    assert tab2['proposals_count'] == 2

    logistics2 = next(item for item in tab2['items'] if item['name'] == 'Международная логистика')
    assert logistics2['currency'] == 'INR'
    assert logistics2['target_amount'] == '80000.00'
    # КП 1 covered 25 000 RUB (= 25 000 INR at 1:1) + КП 2 covered 20 000 INR = 45 000 INR (56.25% of 80 000 INR), remaining 35 000 INR.
    assert logistics2['covered_amount'] == '45000.00'
    assert logistics2['remaining_amount'] == '35000.00'
    assert logistics2['fill_percent'] == '56.25'
    assert len(logistics2['proposals']) == 2
    assert logistics2['proposals'][1]['is_target_source'] is True

    # Declarant (16 000 RUB from Calc 1, omitted in Calc 2) retains its 16 000 RUB target with 10 000 RUB covered (5/8).
    declarant = next(item for item in tab2['items'] if item['name'] == 'Декларант')
    assert declarant['target_amount'] == '16000.00'
    assert declarant['covered_amount'] == '10000.00'
    assert declarant['remaining_amount'] == '6000.00'

    # Manager without finance rights on foreign requests does not see private wave expense figures.
    login(crm, 'manager@example.com')
    restricted = wave_row(crm, working_summary['id'])
    assert restricted['expenses_tab'] is None or restricted['expenses_tab']['status'] == 'restricted'
