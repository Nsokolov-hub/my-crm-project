#!/usr/bin/env python3
"""Measure the configured CRM assistant with one and five authenticated sessions.

The supplied account file is read locally, never logged. Run only against a designated test/acceptance CRM.
The script uses normal HTTP authentication and creates ordinary assistant turns; it provisions no accounts.
"""

import argparse
import asyncio
import json
import statistics
from pathlib import Path
from time import perf_counter
from urllib.parse import urlsplit

import httpx


async def authenticate(client: httpx.AsyncClient, account: dict) -> dict:
    body = {key: account[key] for key in ('email', 'password', 'otp') if key in account}
    response = await client.post('/api/v1/auth/login', json=body)
    response.raise_for_status()
    session = response.json()
    client.headers['X-CSRF-Token'] = session['csrf_token']
    return session


async def timed(call):
    start = perf_counter()
    try:
        response = await call()
        status = response.status_code
    except httpx.HTTPError:
        status = 0
    return {'status': status, 'seconds': round(perf_counter() - start, 3)}


async def execute(base: str, accounts: list[dict], question: str, rounds: int) -> dict:
    clients = [httpx.AsyncClient(base_url=base, timeout=httpx.Timeout(200, connect=10), trust_env=False)
               for _ in accounts]
    try:
        sessions = await asyncio.gather(*(authenticate(client, account) for client, account in zip(clients, accounts, strict=True)))
        ids = [session['user']['id'] for session in sessions]
        if len(set(ids)) != 5:
            raise ValueError('Five distinct accounts are required')

        async def chat(index: int):
            return await timed(lambda: clients[index].post('/api/v1/ai/chat', json={
                'scope': 'general', 'context_id': ids[index],
                'messages': [{'role': 'user', 'content': question}],
            }))

        one = [await chat(0)]
        five: list[dict] = []
        crm: list[dict] = []
        for _ in range(rounds):
            pending = [asyncio.create_task(chat(index)) for index in range(5)]
            while not all(task.done() for task in pending):
                crm.append(await timed(lambda: clients[0].get('/api/v1/auth/me')))
                await asyncio.sleep(0.5)
            five.extend(await asyncio.gather(*pending))
        return {
            'one_chat': summary(one), 'five_concurrent': summary(five), 'crm_while_ai_busy': summary(crm),
            'model_success': all(result['status'] == 200 for result in one + five),
            'crm_success': bool(crm) and all(result['status'] == 200 for result in crm),
        }
    finally:
        await asyncio.gather(*(client.aclose() for client in clients))


def summary(results: list[dict]) -> dict:
    latencies = sorted(result['seconds'] for result in results)
    p95 = latencies[max(0, (len(latencies) * 95 + 99) // 100 - 1)] if latencies else None
    return {'requests': len(results), 'status_counts': {str(code): sum(result['status'] == code for result in results)
            for code in sorted({result['status'] for result in results})},
            'median_seconds': round(statistics.median(latencies), 3) if latencies else None,
            'p95_seconds': p95, 'max_seconds': max(latencies) if latencies else None}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--base-url', required=True)
    parser.add_argument('--users-file', type=Path, required=True, help='Local JSON array of five test accounts')
    parser.add_argument('--rounds', type=int, default=1, choices=range(1, 11))
    parser.add_argument('--question', default='Объясни в трёх предложениях, что означает номер CAS.')
    args = parser.parse_args()
    url = urlsplit(args.base_url)
    if url.scheme not in ('http', 'https') or not url.hostname or url.username or url.password or url.query or url.fragment:
        parser.error('Provide the test CRM base URL without credentials or query parameters')
    try:
        accounts = json.loads(args.users_file.read_text())
        if not isinstance(accounts, list) or len(accounts) != 5 or any(not isinstance(account, dict) or
                not all(isinstance(account.get(key), str) and account[key] for key in ('email', 'password'))
                for account in accounts):
            raise ValueError('Five distinct test accounts are required')
        report = asyncio.run(execute(args.base_url.rstrip('/'), accounts, args.question, args.rounds))
    except (OSError, ValueError, KeyError, httpx.HTTPError):
        print('Load test could not start or authenticate. Check the local test endpoint and account file.')
        return 2
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report['model_success'] and report['crm_success'] else 1


if __name__ == '__main__':
    raise SystemExit(main())
