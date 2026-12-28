import asyncio

from app.core.admission import Admission


def test_slow_stock_requests_cannot_starve_crm():
    async def scenario():
        gate = Admission()
        async with gate.enter('/api/v1/stock-catalog') as first:
            async with gate.enter('/api/v1/stock-catalog/export.xlsx') as second:
                assert first and second
                async with gate.enter('/api/v1/stock-catalog') as excess:
                    assert not excess
                async with gate.enter('/api/v1/auth/me') as crm:
                    assert crm
                async with gate.enter('/ready') as ready:
                    assert ready
        async with gate.enter('/api/v1/stock-catalog') as free:
            assert free
    asyncio.run(scenario())


def test_stock_burst_leaves_authenticated_crm_responsive(crm, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from datetime import UTC, datetime
    from threading import Event, Lock

    from app.crm import stock_catalog
    from tests.support.crm import login

    login(crm)
    client = crm['client']
    ready = Event()
    release = Event()
    lock = Lock()
    calls = 0

    def slow_site(**_fields):
        nonlocal calls
        with lock:
            calls += 1
            if calls == 2:
                ready.set()
        assert release.wait(10)
        return stock_catalog.SiteStockPage(as_of=datetime.now(UTC), items=[], has_more=False)

    monkeypatch.setattr(stock_catalog, 'ask', slow_site)
    with ThreadPoolExecutor(max_workers=3) as pool:
        pending = [pool.submit(client.get, '/api/v1/stock-catalog') for _ in range(2)]
        try:
            assert ready.wait(5)
            excess = client.get('/api/v1/stock-catalog')
            assert excess.status_code == 503
            assert excess.json()['code'] == 'CRM_BUSY'
            assert excess.headers['Retry-After'] == '5'
            assert client.get('/api/v1/auth/me').status_code == 200
        finally:
            release.set()
        assert all(future.result(timeout=10).status_code == 200 for future in pending)
    assert calls == 2
