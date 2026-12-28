"""Run the host probe against synthetic transports without model credentials or network."""

import json
import runpy
import subprocess
from argparse import Namespace
from pathlib import Path
from threading import Lock
from time import sleep

probe = runpy.run_path(str(Path(__file__).parents[3] / 'scripts' / 'assistant_inference_host_load.py'))
execute = probe['execute']


def settings(**changes):
    return Namespace(**{'model_url': 'http://127.0.0.1:18080/v1', 'model': None, 'max_tokens': 128,
                        'max_concurrency': 5, 'timeout': 120, 'cooldown': 0,
                        'crm_ready_url': 'https://crm.test/ready', 'ready_limit': 2.0,
                        'require_crm_ready': False, **changes})


def answer():
    return 200, {'choices': [{'finish_reason': 'stop', 'message': {'content': '{"answer":"synthetic"}'}}],
                 'usage': {'prompt_tokens': 16, 'completion_tokens': 8},
                 'timings': {'predicted_per_second': 12}}, None


def test_host_probe_discovers_current_model_and_runs_model_only_when_crm_unavailable(monkeypatch):
    active = total = peak = 0
    lock = Lock()

    def request(url, *, key=None, payload=None, timeout=5):
        nonlocal active, total, peak
        if url.endswith('/ready'):
            assert key is None
            return 0, None, 'transport_error'
        assert key == 'test-key'
        if url.endswith('/models'):
            return 200, {'data': [{'id': 'actual-qwen-vl'}]}, None
        assert url.endswith('/chat/completions')
        assert payload['model'] == 'actual-qwen-vl' and payload['max_tokens'] == 128
        with lock:
            active += 1
            total += 1
            peak = max(peak, active)
        sleep(0.02)
        with lock:
            active -= 1
        return answer()

    monkeypatch.setitem(execute.__globals__, 'request_json', request)
    report = execute(settings(), 'test-key')
    assert report['passed'] and report['model_success'] and report['model'] == 'actual-qwen-vl'
    assert report['crm_monitoring'] == 'unavailable_at_preflight' and report['crm_success'] is None
    assert total == 8 and peak == 5
    assert [stage['concurrent_model_requests'] for stage in report['stages']] == [1, 2, 5]
    assert 'test-key' not in json.dumps(report) and 'synthetic' not in json.dumps(report)


def test_host_probe_stops_if_initially_available_crm_degrades(monkeypatch):
    ready_calls = model_calls = 0

    def request(url, **kwargs):
        nonlocal ready_calls, model_calls
        if url.endswith('/ready'):
            ready_calls += 1
            return (200, {'status': 'ready'}, None) if ready_calls == 1 else (503, None, 'http_status')
        if url.endswith('/models'):
            return 200, {'data': [{'id': 'current'}]}, None
        model_calls += 1
        return answer()

    monkeypatch.setitem(execute.__globals__, 'request_json', request)
    report = execute(settings(), 'test-key')
    assert not report['passed'] and report['crm_success'] is False
    assert report['stopped_reason'] == 'crm_readiness_degraded' and model_calls == 1


def test_host_probe_reads_docker_secret_without_secret_argv(monkeypatch, capsys):
    def run(command, **kwargs):
        assert command == ['docker', 'exec', 'test-container', 'cat', '/run/secrets/llama-api-key']
        assert kwargs['capture_output'] and kwargs['check']
        return subprocess.CompletedProcess(command, 0, stdout=b'not-a-real-key\n', stderr=b'')

    monkeypatch.setattr(subprocess, 'run', run)
    assert probe['read_key']('test-container') == 'not-a-real-key'
    assert capsys.readouterr() == ('', '')
