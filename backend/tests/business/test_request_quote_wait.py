from datetime import date, datetime, timezone

from app.business.models import SupplierMail
from app.commerce.models import SupplierRequest
from app.core.production_calendar import elapsed_workdays, workday_cutoff
from app.crm import requests as request_routes
from app.crm.models import Request
from tests.support.business import structured
from tests.support.crm import post


def at(day: int, hour: int = 12) -> datetime:
    return datetime(2026, 6, day, hour, tzinfo=timezone.utc)


def test_quote_wait_calendar_respects_a_working_saturday():
    start = date(2027, 2, 19)
    today = date(2027, 2, 24)
    assert elapsed_workdays(start, today) == 2
    assert workday_cutoff(today, 2) == start


def test_quote_wait_filters_before_pagination_and_counts_company_working_days(crm, monkeypatch):
    quoted, _, _, supplier = structured(crm)
    monkeypatch.setattr(request_routes.settings, 'company_timezone', 'Europe/Moscow')
    monkeypatch.setattr(request_routes, 'utcnow', lambda: at(15))

    def create(title: str) -> str:
        return post(crm, '/requests', {'title': title, 'client_id': quoted['client_id']})['id']

    overdue = create('Поставщик не ответил')
    four_days = create('Ровно четыре рабочих дня')
    manual = create('Отправка вне CRM')
    refused = create('Все поставщики отказались')
    closed = create('Закрыта')
    no_sent_rfq = create('Отправка не записана')

    def mail(request_id: str, sent: datetime, reply: datetime | None = None):
        return SupplierMail(request_id=request_id, supplier_id=supplier['id'], sent_at=sent, replied_at=reply,
                            recipient='sales@example.com', subject='RFQ', body='', html_body='',
                            status='sent', author_id=crm['admin'].id)

    with crm['sessions'].begin() as db:
        for request_id in (overdue, manual, refused, closed, no_sent_rfq, quoted['id']):
            db.get(Request, request_id).created_at = at(1)
        # 22:00 UTC on Sunday is Monday in Moscow. Friday 12 June is a holiday.
        db.get(Request, four_days).created_at = at(7, 22)
        db.get(Request, closed).commercial_stage = 'closed_lost'
        db.get(Request, quoted['id']).commercial_stage = 'collecting_quotes'
        db.get(Request, no_sent_rfq).created_at = at(15)
        db.add_all([
            mail(overdue, at(5)),
            mail(overdue, at(10)),
            mail(refused, at(5), at(8)),
            SupplierRequest(request_id=manual, supplier_id=supplier['id'], sent_at=at(10),
                            sent_channel='email', snapshot={}, file_key='fixture.xlsx', sha256='fixture',
                            author_id=crm['admin'].id),
        ])

    def requests(**params):
        response = crm['client'].get('/api/v1/requests', params=params)
        assert response.status_code == 200, response.text
        return response.json()

    rows = {row['id']: row['quote_wait_days'] for row in requests()['items']}
    assert rows == {overdue: 5, four_days: 4, manual: 2, refused: None, closed: None,
                    no_sent_rfq: 0, quoted['id']: None}
    waiting = requests(quote_wait_min_days=0, summary=True)
    assert {row['id'] for row in waiting['items']} == {overdue, four_days, manual, no_sent_rfq}
    result = requests(quote_wait_min_days=5, page_size=1)
    assert result['total'] == 1
    assert [row['id'] for row in result['items']] == [overdue]
