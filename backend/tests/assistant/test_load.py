"""Exercise five isolated sessions and the ordinary CRM while inference is slow."""

import asyncio
from concurrent.futures import ThreadPoolExecutor
from threading import Event, Lock
from time import perf_counter

import pytest

from app.assistant import routes
from app.core.admission import Admission
from app.core.models import User
from tests.support.crm import login


def test_five_ai_admission_slots_leave_crm_available():
    async def scenario():
        admission = Admission()
        ready = asyncio.Event()
        release = asyncio.Event()
        active = 0

        async def chat():
            nonlocal active
            async with admission.enter('/api/v1/ai/chat') as accepted:
                assert accepted
                active += 1
                if active == 5:
                    ready.set()
                await release.wait()

        requests = [asyncio.create_task(chat()) for _ in range(5)]
        await asyncio.wait_for(ready.wait(), 2)
        async with admission.enter('/api/v1/requests') as accepted:
            assert accepted
        async with admission.enter('/ready') as accepted:
            assert accepted
        release.set()
        await asyncio.gather(*requests)

    asyncio.run(scenario())


@pytest.mark.postgres
def test_five_authenticated_chats_do_not_block_crm(crm, monkeypatch):
    if crm['sessions'].kw['bind'].dialect.name != 'postgresql':
        pytest.skip('requires independent PostgreSQL connections for concurrency')
    api = crm['client']
    with crm['sessions'].begin() as db:
        db.merge(crm['manager']).ai_enabled = True
        for i in range(3):
            db.add(User(email=f'ai-load-{i}@example.com', name=f'AI Load {i}', ai_enabled=True,
                        password_hash=crm['admin'].password_hash))
    sessions = []
    for email in ['owner@example.com', 'manager@example.com', *[f'ai-load-{i}@example.com' for i in range(3)]]:
        auth = login(crm, email)
        sessions.append((auth['user']['id'], {'Cookie': 'crm_session=' + api.cookies['crm_session'],
                                             'X-CSRF-Token': auth['csrf_token']}))
    api.cookies.clear()
    ready, release, lock = Event(), Event(), Lock()
    seen = 0

    def inference(context, messages):
        nonlocal seen
        assert context.mode == 'general'
        with lock:
            seen += 1
            if seen == 5:
                ready.set()
        assert release.wait(10)
        return 'Изолированный ответ'

    monkeypatch.setattr(routes, 'ask_model', inference)

    def submit(identity):
        user_id, headers = identity
        return api.post('/api/v1/ai/chat', headers=headers, json={
            'scope': 'general', 'context_id': user_id,
            'messages': [{'role': 'user', 'content': 'Проверка параллельности'}],
        })

    with ThreadPoolExecutor(max_workers=6) as pool:
        pending = [pool.submit(submit, identity) for identity in sessions]
        try:
            assert ready.wait(8), 'all five requests must reach the slow dependency'
            started = perf_counter()
            response = api.get('/api/v1/auth/me', headers=sessions[0][1])
            assert response.status_code == 200 and perf_counter() - started < 2
            assert api.get('/api/v1/requests?page_size=1', headers=sessions[0][1]).status_code == 200
        finally:
            release.set()
        results = [future.result(timeout=10) for future in pending]
    assert all(response.status_code == 200 for response in results), [response.status_code for response in results]
    assert len({response.json()['thread_id'] for response in results}) == 5
