"""The live-model probe must stop before increasing load if a dependency fails."""

import asyncio
import json
import runpy
from pathlib import Path

import httpx

probe = runpy.run_path(str(Path(__file__).parents[3] / 'scripts' / 'assistant_model_load.py'))
execute = probe['execute']
PAYLOAD = {'model': 'test-current-model', 'max_tokens': 128, 'messages': []}


def validate(value):
    return json.loads(value).get('answer') == 'synthetic'


def test_real_model_load_probe_starts_with_one_and_measures_five_concurrent_calls():
    async def scenario():
        active = peak = total = 0
        ready_during_model = False

        async def model(request):
            nonlocal active, peak, total
            assert request.url.path == '/v1/chat/completions'
            data = json.loads(request.content)
            assert data['model'] == PAYLOAD['model'] and data['max_tokens'] == 128
            active += 1
            total += 1
            peak = max(peak, active)
            try:
                await asyncio.sleep(0.02)
                return httpx.Response(200, json={
                    'choices': [{'finish_reason': 'stop', 'message': {'content': '{"answer":"synthetic"}'}}],
                    'usage': {'prompt_tokens': 20, 'completion_tokens': 8},
                    'timings': {'prompt_ms': 12, 'predicted_ms': 100, 'predicted_per_second': 80},
                })
            finally:
                active -= 1

        async def ready(request):
            nonlocal ready_during_model
            assert request.url.path == '/ready'
            ready_during_model = ready_during_model or active > 0
            return httpx.Response(200, json={'status': 'ready'})

        async with (
            httpx.AsyncClient(transport=httpx.MockTransport(model), base_url='http://model/v1/') as model_client,
            httpx.AsyncClient(transport=httpx.MockTransport(ready), base_url='http://crm/') as readiness_client,
        ):
            report = await execute(model_client, readiness_client, PAYLOAD, validate, cooldown=0, interval=0.005)

        assert report['passed'] and ready_during_model and peak == 5 and total == 8
        assert [stage['concurrent_model_requests'] for stage in report['stages']] == [1, 2, 5]
        assert report['stages'][-1]['model']['valid'] == 5
        assert report['stages'][-1]['model_samples'][0]['generation_tokens_per_second'] == 80
        assert 'synthetic' not in json.dumps(report)

    asyncio.run(scenario())


def test_real_model_load_probe_does_not_invoke_model_if_crm_not_ready():
    async def scenario():
        async def model(_request):
            raise AssertionError('model must not be called before preflight succeeds')

        async with (
            httpx.AsyncClient(transport=httpx.MockTransport(model), base_url='http://model/v1/') as model_client,
            httpx.AsyncClient(transport=httpx.MockTransport(lambda _: httpx.Response(503)),
                              base_url='http://crm/') as readiness_client,
        ):
            report = await execute(model_client, readiness_client, PAYLOAD, validate, cooldown=0)

        assert not report['passed'] and report['stopped_reason'] == 'crm_not_ready_before_load'
        assert not report['stages']

    asyncio.run(scenario())


def test_real_model_load_probe_stops_on_incomplete_structured_response():
    async def scenario():
        async def model(_request):
            return httpx.Response(200, json={
                'choices': [{'finish_reason': 'length', 'message': {'content': '{"answer":"synthetic"}'}}],
            })

        async with (
            httpx.AsyncClient(transport=httpx.MockTransport(model), base_url='http://model/v1/') as model_client,
            httpx.AsyncClient(transport=httpx.MockTransport(lambda _: httpx.Response(200, json={'status': 'ready'})),
                              base_url='http://crm/') as readiness_client,
        ):
            report = await execute(model_client, readiness_client, PAYLOAD, validate, cooldown=0)

        assert not report['passed'] and report['stopped_reason'] == 'model_request_failed'
        assert len(report['stages']) == 1 and report['stages'][0]['model']['valid'] == 0

    asyncio.run(scenario())
