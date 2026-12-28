#!/usr/bin/env python3
"""Probe CRM readiness while the configured inference server handles a bounded load.

Run this script inside the CRM API container. It uses the container's AI credentials,
synthetic text and the real chat response schema. No CRM account or data is created.
This deliberately exercises the inference endpoint directly, including its queue.
"""

import argparse
import asyncio
import json
import math
import statistics
from datetime import date
from time import perf_counter
from typing import Any, Callable

import httpx

QUESTIONS = (
    'Объясни, для чего служит регистрационный номер CAS. Ответь не более чем 20 словами.',
    'Чем отличается концентрация раствора от его чистоты? Ответь не более чем 20 словами.',
    'Что обозначает фасовка 500 граммов? Ответь не более чем 20 словами.',
    'Объясни разницу между производителем и продавцом. Ответь не более чем 20 словами.',
    'Какие сведения нужно проверить перед сравнением двух цен? Ответь не более чем 20 словами.',
    'Переведи термин safety data sheet и объясни его назначение. Ответь не более чем 20 словами.',
    'Что означает срок действия коммерческого предложения? Ответь не более чем 20 словами.',
    'Что такое цена за единицу товара? Ответь не более чем 20 словами.',
)


def summary(samples: list[dict]) -> dict:
    latencies = sorted(sample['seconds'] for sample in samples)
    return {
        'requests': len(samples),
        'valid': sum(sample['ok'] for sample in samples),
        'status_counts': {
            str(code): sum(sample['status'] == code for sample in samples)
            for code in sorted({sample['status'] for sample in samples})
        },
        'median_seconds': round(statistics.median(latencies), 3) if latencies else None,
        'p95_seconds': latencies[math.ceil(len(latencies) * 0.95) - 1] if latencies else None,
        'max_seconds': max(latencies) if latencies else None,
    }


async def check_ready(client: httpx.AsyncClient, ready_limit: float) -> dict:
    started = perf_counter()
    status = 0
    ready = False
    try:
        response = await client.get('/ready')
        status = response.status_code
        ready = status == 200 and response.json().get('status') == 'ready'
    except (httpx.HTTPError, ValueError, AttributeError):
        pass
    elapsed = perf_counter() - started
    return {'status': status, 'seconds': round(elapsed, 3), 'ok': ready and elapsed <= ready_limit}


def number(value: Any) -> float | int | None:
    if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and value >= 0:
        return value
    return None


async def check_model(client: httpx.AsyncClient, payload: dict, validate_answer: Callable[[str], bool],
                      wall_timeout: int) -> dict:
    started = perf_counter()
    result: dict[str, Any] = {'status': 0, 'ok': False}
    try:
        async with asyncio.timeout(wall_timeout):
            response = await client.post('chat/completions', json=payload)
        result['status'] = response.status_code
        if response.status_code != 200:
            result['error'] = 'http_status'
        else:
            data = response.json()
            choice = data['choices'][0]
            finish = choice.get('finish_reason')
            # Store only metrics and known finish statuses, never prompts or model-generated text.
            result['finish_reason'] = finish if finish in ('stop', 'length', 'content_filter', 'tool_calls') else 'other'
            result['ok'] = finish == 'stop' and validate_answer(choice['message']['content'])
            if not result['ok']:
                result['error'] = 'incomplete_or_invalid_answer'
            usage = data.get('usage') or {}
            timings = data.get('timings') or {}
            if isinstance(usage, dict):
                result['prompt_tokens'] = number(usage.get('prompt_tokens'))
                result['completion_tokens'] = number(usage.get('completion_tokens'))
            if isinstance(timings, dict):
                prompt_ms = number(timings.get('prompt_ms'))
                generation_ms = number(timings.get('predicted_ms'))
                result['prompt_seconds'] = round(prompt_ms / 1000, 3) if prompt_ms is not None else None
                result['generation_seconds'] = round(generation_ms / 1000, 3) if generation_ms is not None else None
                result['generation_tokens_per_second'] = number(timings.get('predicted_per_second'))
    except (httpx.TimeoutException, TimeoutError):
        result['error'] = 'timeout'
    except httpx.HTTPError:
        result['error'] = 'transport_error'
    except (TypeError, AttributeError, KeyError, IndexError, ValueError):
        result['error'] = 'invalid_response'
        result['ok'] = False
    result['seconds'] = round(perf_counter() - started, 3)
    return result


async def monitor_ready(client: httpx.AsyncClient, finished: asyncio.Event,
                        ready_limit: float, interval: float) -> list[dict]:
    samples = []
    while True:
        samples.append(await check_ready(client, ready_limit))
        if finished.is_set():
            return samples
        try:
            await asyncio.wait_for(finished.wait(), interval)
        except TimeoutError:
            continue


async def execute(model_client: httpx.AsyncClient, readiness_client: httpx.AsyncClient,
                  payload: dict, validate_answer: Callable[[str], bool], *, max_concurrency: int = 5,
                  wall_timeout: int = 120, ready_limit: float = 2, interval: float = 1,
                  cooldown: float = 5) -> dict:
    report: dict[str, Any] = {
        'model': payload['model'], 'completion_token_limit': payload['max_tokens'],
        'crm_readiness_limit_seconds': ready_limit, 'preflight': {}, 'stages': [], 'passed': False,
    }
    preflight = await check_ready(readiness_client, ready_limit)
    report['preflight'] = preflight
    if not preflight['ok']:
        report['stopped_reason'] = 'crm_not_ready_before_load'
        return report

    levels = [level for level in (1, 2) if level < max_concurrency] + [max_concurrency]
    question_offset = 0
    for concurrency in levels:
        finished = asyncio.Event()
        monitor = asyncio.create_task(monitor_ready(readiness_client, finished, ready_limit, interval))
        started = perf_counter()
        tasks = []
        for index in range(concurrency):
            question = QUESTIONS[(question_offset + index) % len(QUESTIONS)]
            request = {**payload, 'messages': [*payload['messages'], {'role': 'user', 'content': question}]}
            tasks.append(asyncio.create_task(check_model(model_client, request, validate_answer, wall_timeout)))
        question_offset += concurrency
        try:
            calls = await asyncio.gather(*tasks)
        finally:
            finished.set()
        readiness = await monitor
        stage = {
            'concurrent_model_requests': concurrency,
            'seconds': round(perf_counter() - started, 3),
            'model': summary(calls), 'crm_ready': summary(readiness), 'model_samples': calls,
        }
        report['stages'].append(stage)
        if not all(sample['ok'] for sample in readiness):
            report['stopped_reason'] = 'crm_readiness_degraded'
            return report
        if not all(sample['ok'] for sample in calls):
            report['stopped_reason'] = 'model_request_failed'
            return report
        # Recover between load stages and verify readiness before increasing concurrency.
        if concurrency != levels[-1]:
            await asyncio.sleep(cooldown)
            if not (await check_ready(readiness_client, ready_limit))['ok']:
                report['stopped_reason'] = 'crm_not_ready_between_stages'
                return report
    report['postflight'] = await check_ready(readiness_client, ready_limit)
    report['passed'] = report['postflight']['ok']
    if not report['passed']:
        report['stopped_reason'] = 'crm_not_ready_after_load'
    return report


async def run(args: argparse.Namespace) -> dict:
    # Imports are intentionally local so the transport and escalation logic can be tested
    # offline without the live environment. The real run uses the deployed application.
    from app.assistant import chat
    from app.assistant.chat import ModelAnswer
    from app.assistant.inference import configured, model_options
    from app.core.config import settings

    if not configured():
        raise ValueError('AI service is not configured')
    timeout = max(1, min(settings.crm_ai_chat_timeout, 180))
    prompt = getattr(chat, 'GENERAL_PROMPT', None) or getattr(chat, 'GENERAL_SYSTEM_PROMPT')
    prompt = prompt.replace('{today}', date.today().isoformat())
    payload = {
        'model': settings.crm_ai_model,
        'max_tokens': args.max_tokens,
        'temperature': 0.5,
        **model_options(),
        'messages': [{'role': 'system', 'content': prompt}],
        'response_format': {'type': 'json_schema', 'json_schema': {
            'name': 'crm_chat_answer', 'strict': True, 'schema': ModelAnswer.model_json_schema(),
        }},
    }

    def validate_answer(value: str) -> bool:
        try:
            answer = ModelAnswer.model_validate_json(value).answer
            return not any(marker in answer for marker in ('◁think▷', '◁/think▷', '<think>', '</think>'))
        except (TypeError, ValueError):
            return False

    async with (
        httpx.AsyncClient(base_url=settings.crm_ai_base_url.rstrip('/') + '/', trust_env=False,
                          headers={'Authorization': f'Bearer {settings.crm_ai_api_key.get_secret_value()}'},
                          timeout=httpx.Timeout(timeout, connect=5),
                          limits=httpx.Limits(max_connections=args.max_concurrency)) as model_client,
        httpx.AsyncClient(base_url='http://127.0.0.1:8000', trust_env=False,
                          timeout=httpx.Timeout(3, connect=2)) as readiness_client,
    ):
        return await execute(model_client, readiness_client, payload, validate_answer,
                             max_concurrency=args.max_concurrency, wall_timeout=timeout,
                             ready_limit=args.ready_limit, cooldown=args.cooldown)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--max-concurrency', type=int, default=5, choices=range(1, 6))
    parser.add_argument('--max-tokens', type=int, default=128, choices=(64, 128, 256))
    parser.add_argument('--ready-limit', type=float, default=2.0, choices=(1.0, 2.0, 3.0))
    parser.add_argument('--cooldown', type=int, default=5, choices=range(0, 16))
    args = parser.parse_args()
    try:
        report = asyncio.run(run(args))
    except (ImportError, RuntimeError, ValueError, OSError, httpx.HTTPError):
        # Some configuration errors include environment values. Do not print the underlying exception.
        print(json.dumps({'passed': False, 'stopped_reason': 'model_or_container_configuration_unavailable'}))
        return 2
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report['passed'] else 1


if __name__ == '__main__':
    raise SystemExit(main())
