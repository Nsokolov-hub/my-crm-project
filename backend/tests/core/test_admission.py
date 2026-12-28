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


def test_sse_event_streams_and_ai_calls_cannot_starve_crm():
    async def scenario():
        from contextlib import AsyncExitStack

        gate = Admission()
        async with AsyncExitStack() as stack:
            for _ in range(25):
                assert await stack.enter_async_context(gate.enter('/api/v1/events'))
            for _ in range(10):
                assert await stack.enter_async_context(gate.enter('/api/v1/ai/chat'))
            assert await stack.enter_async_context(gate.enter('/api/v1/requests/142/wave-expenses'))
            assert await stack.enter_async_context(gate.enter('/api/v1/auth/me'))
    asyncio.run(scenario())


def test_stock_burst_leaves_authenticated_crm_responsive(crm, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from datetime import UTC, datetime
    from threading import Event, Lock

    from app.crm import stock_catalog
    from tests.support.crm import login

    login(crm)
    client = crm['client']
    ready_one = Event()
    ready = Event()
    release = Event()
    lock = Lock()
    calls = 0

    def slow_site(**_fields):
        nonlocal calls
        with lock:
            calls += 1
            if calls == 1:
                ready_one.set()
            if calls == 2:
                ready.set()
        assert release.wait(10)
        return stock_catalog.SiteStockPage(as_of=datetime.now(UTC), items=[], has_more=False)

    monkeypatch.setattr(stock_catalog, 'ask', slow_site)
    with ThreadPoolExecutor(max_workers=3) as pool:
        first_call = pool.submit(client.get, '/api/v1/stock-catalog')
        try:
            assert ready_one.wait(5)
            second_call = pool.submit(client.get, '/api/v1/stock-catalog')
            pending = [first_call, second_call]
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
