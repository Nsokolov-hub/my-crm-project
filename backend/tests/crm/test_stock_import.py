"""Approval, transaction safety and delivery status of CRM stock catalogue imports."""

import json
from datetime import timedelta
from decimal import Decimal

import httpx
import pytest
from sqlalchemy import func, select

from app.core.config import settings
from app.core.db import utcnow
from app.core.models import AuditEvent, OutboxEvent, PermissionGrant
from app.crm import catalogue, manufacturers, stock_catalog
from app.crm.models import Nomenclature, Packing, ProductGroup
from app.integrations import site_events
from tests.support.crm import login

IMPORT = '/api/v1/stock-catalog/import'
AT = utcnow().replace(microsecond=0)


def stock_row(id: str, article: str, amount: str = '5'):
    product = f'site-{article}'
    return {
        'id': id, 'product_id': product, 'packaging_id': f'pack-{amount}',
        'name': f'Standard {article}', 'article': article, 'manufacturer': 'USP',
        'availability': 'in_stock', 'packaging': f'{amount} mg',
        'import_candidate': {
            'brand_id': 'site-usp', 'manufacturer': 'USP', 'article': article, 'identity': article.lower(),
            'name': f'Standard {article}', 'product_id': product, 'category': 'reference-standards/usp',
            'cas': '103-90-2', 'pack': {'key': f'{amount}-mg', 'amount': amount, 'unit': 'mg',
                                       'label': f'{amount} мг', 'article': f'{article}-{amount}MG'},
        },
    }


class FakeSite:
    def __init__(self):
        self.calls = []
        self.rows = []
        self.as_of = AT

    def reply(self, request):
        assert request.url.path == '/api/v1/crm/stock'
        signed = site_events.sign(request.headers['X-CRM-Timestamp'], request.content)
        assert request.headers['X-CRM-Signature'] == signed
        body = json.loads(request.content)
        assert body['include_import'] is True and body['include_sources'] is False
        self.calls.append(body)
        if 'selected_ids' in body:
            items = [row for row in self.rows if row['id'] in body['selected_ids']]
            cursor = None
        else:
            cursor = None if body.get('cursor') else 'page-2'
            items = self.rows[1:] if body.get('cursor') else self.rows[:1]
        return httpx.Response(200, json={'as_of': self.as_of.isoformat(), 'items': items,
                                        'has_more': cursor is not None, 'next_cursor': cursor})


@pytest.fixture
def fake(crm, monkeypatch):
    site = FakeSite()
    with crm['sessions'].begin() as db:
        db.add(ProductGroup(name='Прочее', slug='other', internal_code=99))
    monkeypatch.setattr(settings, 'site_events_url', 'https://site.test/api/v1/crm/events')
    monkeypatch.setattr(settings, 'site_events_secret', 'stock-import-test-secret')
    monkeypatch.setattr(stock_catalog, 'http_client', lambda: httpx.Client(transport=httpx.MockTransport(site.reply)))
    return site


def scope(ids: list[str] | None = None, **filters):
    return {'mode': 'catalog', 'q': '', 'brand': '', 'source': '', 'as_of': AT.isoformat(),
            'selection': 'all' if ids is None else 'selected', 'ids': ids or [], 'excluded_ids': [], **filters}


def stock_events(db):
    return [event for event in db.scalars(select(OutboxEvent).where(OutboxEvent.kind == site_events.KIND))
            if event.payload['type'] == site_events.STOCK_PRODUCT_IMPORTED]


def test_select_preview_confirms_once_with_owned_batch_and_exact_packings(crm, fake):
    fake.rows = [stock_row('product:first', '1000385'), stock_row('product:second', '1000385', '10')]
    payload = scope(['product:first', 'product:second', 'missing'], q='  Standard  ', brand='USP')
    client = crm['client']
    login(crm, email='manager@example.com')
    assert client.post(IMPORT + '/preview', json=payload).status_code == 403
    assert fake.calls == []
    login(crm)

    preview = client.post(IMPORT + '/preview', json=payload)
    assert preview.status_code == 200, preview.text
    plan = preview.json()
    assert (plan['selected'], plan['eligible'], plan['skipped'], plan['created'], plan['queued']) == (3, 2, 1, 1, 0)
    assert plan['issues'][0]['id'] == 'missing' and 'batch_id' not in plan
    assert fake.calls[-1]['q'] == 'Standard' and fake.calls[-1]['brand'] == 'USP'
    with crm['sessions']() as db:
        assert db.scalar(select(func.count()).select_from(Nomenclature)) == 0
        assert not stock_events(db)

    approved = {**payload, 'preview_token': plan['preview_token']}
    received = client.post(IMPORT, json=approved)
    assert received.status_code == 200, received.text
    applied = received.json()
    assert applied['queued'] == applied['created'] == 1 and 'preview_token' not in applied
    batch_path = f"{IMPORT}/{applied['batch_id']}"
    assert client.get(batch_path).json() == {'pending': 1, 'published': 0, 'failed': 0}
    call_count = len(fake.calls)
    assert client.post(IMPORT, json=approved).json() == applied
    assert len(fake.calls) == call_count

    with crm['sessions'].begin() as db:
        product = db.scalars(select(Nomenclature)).one()
        assert product.article == '1000385' and product.publish_to_site and product.site_product_id == 'site-1000385'
        packings = list(db.scalars(select(Packing).where(Packing.nomenclature_id == product.id)))
        assert {(pack.value, pack.unit) for pack in packings} == {(Decimal(5), 'мг'), (Decimal(10), 'мг')}
        event, = stock_events(db)
        assert event.event_key.endswith(f"{applied['batch_id']}:{product.id}")
        data = event.payload['data']
        assert data['crm_product_id'] == product.id
        assert data['crm_identity'] == {'article': product.article, 'manufacturer_id': product.manufacturer_id,
                                        'site_product_id': product.site_product_id, 'cas': product.cas}
        assert {(pack['id'], Decimal(pack['value']), pack['unit']) for pack in data['crm_packings']} == {
            (pack.id, pack.value, pack.unit) for pack in packings
        }
        assert [(row['id'], row['mode'], row['identity']) for row in data['rows']] == [
            ('product:first', 'catalog', ['site-usp', '1000385', '103-90-2', '5-mg', '1000385-5MG']),
            ('product:second', 'catalog', ['site-usp', '1000385', '103-90-2', '10-mg', '1000385-10MG']),
        ]
        assert all(row.payload['type'] != 'product.upserted' for row in db.scalars(select(OutboxEvent)))
        record = db.scalars(select(AuditEvent).where(AuditEvent.entity_id == applied['batch_id'])).one()
        assert record.actor_id == crm['admin'].id and record.after['queued'] == 1
        db.add_all(PermissionGrant(user_id=crm['manager'].id, code=permission, scope='all')
                   for permission in ('catalog.read', 'catalog.write'))
    login(crm, email='manager@example.com')
    assert client.get(batch_path).status_code == 404
    assert client.post(IMPORT, json=approved).status_code == 409


def test_filter_all_reads_every_page_excludes_rows_and_reports_worker_status(crm, fake, monkeypatch):
    login(crm)
    fake.rows = [stock_row('product:first', '1000385'), stock_row('product:second', '1000439'),
                 stock_row('product:third', '1000450')]
    request = scope(brand='USP', q='Standard', source='chimmed', excluded_ids=['product:second'])
    client = crm['client']
    plan = client.post(IMPORT + '/preview', json=request).json()
    assert (plan['selected'], plan['eligible']) == (2, 2)
    assert [call['cursor'] for call in fake.calls] == [None, 'page-2']
    assert all(call['source'] == 'chimmed' and call['as_of'] == AT.isoformat() for call in fake.calls)
    approval = {**request, 'preview_token': plan['preview_token']}
    operation = client.post(IMPORT, json=approval)
    assert operation.status_code == 200, operation.text
    batch_path = f"{IMPORT}/{operation.json()['batch_id']}"
    with crm['sessions'].begin() as db:
        assert {product.article for product in db.scalars(select(Nomenclature))} == {'1000385', '1000450'}
        first, second = stock_events(db)
        first.status, second.status = 'running', 'succeeded'
    assert client.get(batch_path).json() == {'pending': 1, 'published': 1, 'failed': 0}
    with crm['sessions'].begin() as db:
        failed = next(event for event in stock_events(db) if event.status == 'running')
        failed.status = 'failed'
    monkeypatch.setattr(settings, 'site_events_url', '')
    assert client.get(batch_path).json() == {'pending': 0, 'published': 1, 'failed': 1}
    assert client.post(IMPORT, json=approval).json() == operation.json()


def test_confirm_rejects_changed_snapshot_or_candidate_without_writes(crm, fake):
    login(crm)
    row = stock_row('product:first', '1000385')
    fake.rows = [row]
    client = crm['client']
    data = scope([row['id']])
    plan = client.post(IMPORT + '/preview', json=data).json()
    row['import_candidate']['cas'] = '56-81-5'
    response = client.post(IMPORT, json={**data, 'preview_token': plan['preview_token']})
    assert response.status_code == 409 and response.json()['code'] == 'STOCK_IMPORT_CHANGED'
    fake.as_of = AT + timedelta(seconds=1)
    changed = client.post(IMPORT + '/preview', json=scope())
    assert changed.status_code == 409 and changed.json()['code'] == 'STOCK_SELECTION_CHANGED'
    with crm['sessions']() as db:
        assert db.scalar(select(func.count()).select_from(Nomenclature)) == 0
        assert not stock_events(db)


def test_reuses_normalized_active_packing_and_leaves_archived_packing_alone(crm, fake):
    login(crm)
    with crm['sessions'].begin() as db:
        maker = manufacturers.ensure_manufacturer(db, None, 'USP')
        product = Nomenclature(name='Approved CRM name', article='1000-385', manufacturer_id=maker.id,
                               manufacturer=maker.name, product_group_id=catalogue.require_group(db, None).id)
        db.add(product)
        db.flush()
        active = Packing(nomenclature_id=product.id, value=Decimal(5), unit='MG', display_name='5 mg')
        archived = Packing(nomenclature_id=product.id, value=Decimal(10), unit='мг.', display_name='10 mg', active=False)
        db.add_all([active, archived])
        db.flush()
        ids = product.id, active.id, archived.id
    fake.rows = [stock_row('product:first', '1000385'), stock_row('product:second', '1000385', '10')]
    payload = scope(['product:first', 'product:second'])
    client = crm['client']
    plan = client.post(IMPORT + '/preview', json=payload).json()
    assert (plan['selected'], plan['eligible'], plan['skipped'], plan['created'], plan['existing']) == (2, 1, 1, 0, 1)
    assert plan['issues'] == [{'id': 'product:second', 'article': '1000385', 'reason': 'Совпадающая фасовка в CRM архивирована'}]
    response = client.post(IMPORT, json={**payload, 'preview_token': plan['preview_token']})
    assert response.status_code == 200, response.text
    with crm['sessions']() as db:
        product = db.scalars(select(Nomenclature)).one()
        assert product.id == ids[0] and product.name == 'Approved CRM name'
        assert {pack.id: pack.active for pack in db.scalars(select(Packing))} == {ids[1]: True, ids[2]: False}
        event, = stock_events(db)
        assert [row['id'] for row in event.payload['data']['rows']] == ['product:first']
        assert [pack['id'] for pack in event.payload['data']['crm_packings']] == [ids[1]]
