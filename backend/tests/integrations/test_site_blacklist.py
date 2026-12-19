"""Blacklist («Чёрный список») for spam and unresponsive contacts in site requests and counterparties."""

from uuid import uuid4

from sqlalchemy import select

from app.core.models import Notification
from app.crm.models import Task
from app.integrations.models import SiteRequest
from tests.support.crm import login, post
from tests.support.site import deliver, payload


def _spam_payload(*, name: str, email: str, phone: str, comment: str, company: str = '', inn: str | None = None):
    body = payload(kind='general', items=[])
    body['customer'].update(
        name=name,
        email=email,
        phone=phone,
        company=company,
        inn=inn,
        comment=comment,
    )
    return body


def test_blacklisting_site_request_rejects_open_duplicates_and_blocks_future_spam(site):
    # Reproduces the real CRM spam pattern: Иванова Анна / Ирина / Мария Сергеевна, WhatsApp bait, shared email.
    first = deliver(
        site,
        _spam_payload(
            name='Иванова Анна Сергеевна',
            email='oauajlviwztf@mail.ru',
            phone='+79027504609',
            comment='Здравствуйте, если не отвечу напишите в ватсап +79027504609',
        ),
    ).json()
    second = deliver(
        site,
        _spam_payload(
            name='Иванова Ирина Сергеевна',
            email='oauajlviwztf@mail.ru',
            phone='+79109437787',
            comment='Могу не ответить, если что, пишите в WhatsApp +79109437787',
        ),
    ).json()
    third = deliver(
        site,
        _spam_payload(
            name='Иванова Мария Сергеевна',
            email='borodinqa3bq@mail.ru',
            phone='+79202740651',
            company='Частное лицо',
            comment='напишите мне пожалуйста в Ватсапп',
        ),
    ).json()

    login(site)
    client = site['client']

    # Assign second request first to verify its open contact task gets cancelled when auto-rejected.
    assigned = client.post(
        f'/api/v1/site-requests/{second["id"]}/assign',
        json={'assignee_id': site['manager'].id, 'version': 1},
        headers={'Idempotency-Key': str(uuid4())},
    )
    assert assigned.status_code == 200

    # Blacklist from first request (email + phone + full name + WhatsApp phrase).
    blocked = client.post(
        f'/api/v1/site-requests/{first["id"]}/blacklist',
        json={
            'version': 1,
            'block_email': True,
            'block_phone': True,
            'block_name': True,
            'block_company': False,
            'block_inn': False,
            'phrase': 'напишите мне пожалуйста в ватсапп',
            'reason': 'Не отвечает, предлагает рекламу и пиар',
            'reject_matching_open': True,
        },
        headers={'Idempotency-Key': str(uuid4())},
    )
    assert blocked.status_code == 200, blocked.text
    body = blocked.json()
    assert body['status'] == 'rejected'
    assert body['blacklisted'] is True
    # Both W-2 (shared email oauajlviwztf@mail.ru) and W-3 (matching WhatsApp phrase) were rejected too!
    assert body['rejected_other_count'] == 2

    second_detail = client.get(f'/api/v1/site-requests/{second["id"]}').json()
    third_detail = client.get(f'/api/v1/site-requests/{third["id"]}').json()
    assert second_detail['status'] == 'rejected' and second_detail['blacklisted'] is True
    assert third_detail['status'] == 'rejected' and third_detail['blacklisted'] is True

    with site['sessions']() as db:
        task = db.scalar(select(Task).where(Task.entity_type == 'site_request', Task.entity_id == second['id']))
        assert task is not None and task.status == 'cancelled'

    # A new incoming spam request matching blacklisted contact is auto-rejected silently with NO notifications.
    incoming = deliver(
        site,
        _spam_payload(
            name='Иванова Анна Сергеевна',
            email='freshrandombot@mail.ru',
            phone='+79001112233',
            comment='Добрый день, позвоните',
        ),
    )
    assert incoming.status_code == 201, incoming.text
    receipt = incoming.json()
    assert receipt['status'] == 'rejected'
    with site['sessions']() as db:
        saved = db.get(SiteRequest, receipt['id'])
        assert saved is not None and saved.blacklisted is True and saved.status == 'rejected'
        assert not db.scalar(
            select(Notification).where(Notification.event_key == f'site-request-new:{receipt["id"]}')
        )

    # Registry lists the active rules with hit counts.
    registry = client.get('/api/v1/site-requests/blacklist').json()
    assert registry['counts']['active'] == 4
    assert any(item['value'] == 'Иванова Анна Сергеевна' and item['hits_count'] >= 2 for item in registry['items'])

    # Unblacklisting with reopen=True restores a request back to 'new'.
    unblocked = client.post(
        f'/api/v1/site-requests/{receipt["id"]}/unblacklist',
        json={'version': 1, 'reopen': True, 'reason': 'Проверка разблокировки'},
        headers={'Idempotency-Key': str(uuid4())},
    )
    assert unblocked.status_code == 200, unblocked.text
    assert unblocked.json()['status'] == 'new'
    assert unblocked.json()['blacklisted'] is False


def test_working_client_inn_is_protected_from_phrase_false_positive_and_counterparty_blacklist(site):
    login(site)
    client = site['client']

    # Loss reasons dictionary includes «Не отвечают».
    reasons = {row['name'] for row in client.get('/api/v1/dictionaries/loss_reasons').json()['items']}
    assert 'Не отвечают' in reasons

    # Real working client with INN 7707083893.
    real_client = post(site, '/counterparties', {'name': 'ООО Реальная Фарма', 'tax_id': '7707083893'})

    # Add a phrase rule manually.
    created_rule = client.post(
        '/api/v1/site-requests/blacklist',
        json={
            'kind': 'phrase',
            'value': 'напишите в ватсап',
            'reason': 'Спам в форму обратной связи',
            'reject_open_requests': False,
        },
        headers={'Idempotency-Key': str(uuid4())},
    )
    assert created_rule.status_code == 201, created_rule.text

    # Request from verified working client INN is NOT auto-blocked by phrase rule.
    legit = deliver(
        site,
        _spam_payload(
            name='Петров Сергей',
            email='zakupki@realpharma.ru',
            phone='+79161234567',
            company='ООО Реальная Фарма',
            inn=real_client['tax_id'],
            comment='Нужен стандарт, если занято напишите в ватсап',
        ),
    ).json()
    assert legit['status'] == 'new'

    # Blacklisting a spam counterparty card blocks future site requests from its email/phone.
    spam_cp = post(
        site,
        '/counterparties',
        {'name': 'ООО Спам Агентство', 'email': 'pr@spam-agency.ru', 'phone': '+7 905 555-44-33'},
    )
    cp_blocked = client.post(
        f'/api/v1/counterparties/{spam_cp["id"]}/blacklist',
        json={
            'version': spam_cp['version'],
            'blacklisted': True,
            'reason': 'Не отвечают, реклама и пиар',
            'idempotency_key': str(uuid4()),
        },
    )
    assert cp_blocked.status_code == 200, cp_blocked.text
    assert cp_blocked.json()['blacklisted'] is True

    filtered = client.get('/api/v1/counterparties?blacklisted=true').json()
    assert [row['id'] for row in filtered['items']] == [spam_cp['id']]

    blocked_delivery = deliver(
        site,
        _spam_payload(
            name='Менеджер Пиара',
            email='pr@spam-agency.ru',
            phone='+79990001122',
            comment='Предлагаем продвижение',
        ),
    ).json()
    assert blocked_delivery['status'] == 'rejected'
