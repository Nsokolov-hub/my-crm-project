#!/usr/bin/env python3
"""Run a bounded real-model load test on the inference host, with no Python packages.

Reads the running llama server container's API key into memory, discovers its current
model and sends synthetic requests in increasing concurrency. No CRM data or account
is created. Optionally monitor CRM readiness when its public URL is available.
"""

import argparse
import json
import math
import socket
import statistics
import subprocess
from concurrent.futures import ThreadPoolExecutor, wait
from time import perf_counter, sleep
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

QUESTIONS = (
    'Объясни, для чего служит регистрационный номер CAS.',
    'Чем отличается концентрация раствора от его чистоты?',
    'Что обозначает фасовка 500 граммов?',
    'Объясни разницу между производителем и продавцом.',
    'Какие сведения нужно проверить перед сравнением двух цен?',
    'Переведи термин safety data sheet и объясни его назначение.',
    'Что означает срок действия коммерческого предложения?',
    'Что такое цена за единицу товара?',
)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def request_json(url, *, key=None, payload=None, timeout=5):
    headers = {'Accept': 'application/json'}
    if key is not None:
        headers['Authorization'] = f'Bearer {key}'
    body = None
    if payload is not None:
        headers['Content-Type'] = 'application/json'
        body = json.dumps(payload, ensure_ascii=False).encode('utf-8')
    # Never follow a redirect carrying the model's key or use environment proxies.
    opener = build_opener(ProxyHandler({}), NoRedirect())
    try:
        with opener.open(Request(url, data=body, headers=headers), timeout=timeout) as response:
            status = response.getcode()
            if status != 200:
                return status, None, 'http_status'
            raw = response.read(128 * 1024 + 1)
            if len(raw) > 128 * 1024:
                return status, None, 'response_too_large'
            try:
                return status, json.loads(raw), None
            except (ValueError, UnicodeError):
                return status, None, 'invalid_json'
    except HTTPError as exc:
        # Do not print headers, error bodies, request objects or URLs with credentials.
        status = exc.code
        exc.close()
        return status, None, 'http_status'
    except (TimeoutError, socket.timeout):
        return 0, None, 'timeout'
    except URLError as exc:
        return 0, None, 'timeout' if isinstance(exc.reason, TimeoutError) else 'transport_error'
    except (OSError, ValueError):
        return 0, None, 'transport_error'


def read_key(container):
    result = subprocess.run(['docker', 'exec', container, 'cat', '/run/secrets/llama-api-key'],
                            capture_output=True, timeout=10, check=True)
    key = result.stdout.decode('utf-8').strip()
    if not key or any(ord(char) < 33 or ord(char) > 126 for char in key):
        raise ValueError('Model key is unavailable')
    return key


def model_payload(model, question, max_tokens):
    options = {'reasoning_effort': 'none'}
    if 'qwen' in model.casefold():
        options['chat_template_kwargs'] = {'enable_thinking': False}
    if 'qwen4' in model.casefold():
        options['cache_prompt'] = True
    return {
        'model': model, 'max_tokens': max_tokens, 'temperature': 0.5, **options,
        'messages': [
            {'role': 'system', 'content': 'Ответь на русском, не более 20 слов. Верни JSON с полем answer, без рассуждений.'},
            {'role': 'user', 'content': question},
        ],
        'response_format': {'type': 'json_schema', 'json_schema': {
            'name': 'crm_chat_answer', 'strict': True, 'schema': {
                'type': 'object', 'properties': {'answer': {'type': 'string', 'minLength': 1, 'maxLength': 12000}},
                'required': ['answer'], 'additionalProperties': False,
            },
        }},
    }


def number(value):
    if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and value >= 0:
        return value
    return None


def validate_answer(content):
    try:
        result = json.loads(content)
        if not isinstance(result, dict) or result.keys() != {'answer'}:
            return False
        answer = result['answer']
        return (isinstance(answer, str) and 0 < len(answer.strip()) <= 12000
                and not any(marker in answer for marker in ('◁think▷', '◁/think▷', '<think>', '</think>')))
    except (TypeError, ValueError):
        return False


def model_call(url, key, model, question, max_tokens, timeout):
    started = perf_counter()
    status, data, error = request_json(url + '/chat/completions', key=key,
                                       payload=model_payload(model, question, max_tokens), timeout=timeout)
    result = {'status': status, 'ok': False, 'seconds': round(perf_counter() - started, 3)}
    if error:
        result['error'] = error
        return result
    try:
        choice = data['choices'][0]
        finish = choice['finish_reason']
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
            predicted_ms = number(timings.get('predicted_ms'))
            result['prompt_seconds'] = round(prompt_ms / 1000, 3) if prompt_ms is not None else None
            result['generation_seconds'] = round(predicted_ms / 1000, 3) if predicted_ms is not None else None
            result['generation_tokens_per_second'] = number(timings.get('predicted_per_second'))
    except (TypeError, ValueError, KeyError, IndexError, AttributeError):
        result['ok'] = False
        result['error'] = 'invalid_response'
    return result


def check_ready(url, limit):
    started = perf_counter()
    status, data, error = request_json(url, timeout=3)
    elapsed = perf_counter() - started
    return {'status': status, 'seconds': round(elapsed, 3),
            'ok': not error and status == 200 and isinstance(data, dict) and data.get('status') == 'ready'
            and elapsed <= limit}


def summary(samples):
    values = sorted(sample['seconds'] for sample in samples)
    return {'requests': len(samples), 'valid': sum(sample['ok'] for sample in samples),
            'status_counts': {str(code): sum(sample['status'] == code for sample in samples)
                              for code in sorted({sample['status'] for sample in samples})},
            'median_seconds': round(statistics.median(values), 3) if values else None,
            'p95_seconds': values[math.ceil(len(values) * 0.95) - 1] if values else None,
            'max_seconds': max(values) if values else None}


def discover_model(url, key, requested):
    status, data, error = request_json(url + '/models', key=key, timeout=10)
    if error or status != 200 or not isinstance(data, dict) or not isinstance(data.get('data'), list):
        raise ValueError('Model discovery failed')
    models = {item['id'] for item in data['data'] if isinstance(item, dict) and isinstance(item.get('id'), str)
              and 0 < len(item['id']) <= 512 and item['id'].strip()}
    if requested is not None:
        if requested not in models:
            raise ValueError('Requested model is not active')
        return requested
    if len(models) != 1:
        raise ValueError('Expected one configured model')
    return next(iter(models))


def execute(args, key):
    model = discover_model(args.model_url, key, args.model)
    report = {'model': model, 'completion_token_limit': args.max_tokens, 'stages': [], 'passed': False,
              'model_success': False, 'crm_success': None, 'crm_monitoring': 'not_requested'}
    monitor_crm = False
    if args.crm_ready_url:
        preflight = check_ready(args.crm_ready_url, args.ready_limit)
        report['crm_preflight'] = preflight
        monitor_crm = preflight['ok']
        report['crm_monitoring'] = 'active' if monitor_crm else 'unavailable_at_preflight'
        if args.require_crm_ready and not monitor_crm:
            report['crm_success'] = False
            report['stopped_reason'] = 'crm_not_ready_before_load'
            return report

    levels = [level for level in (1, 2) if level < args.max_concurrency] + [args.max_concurrency]
    question_offset = 0
    for concurrency in levels:
        readiness = []
        started = perf_counter()
        with ThreadPoolExecutor(max_workers=concurrency) as pool:
            calls = [pool.submit(model_call, args.model_url, key, model, QUESTIONS[(question_offset + i) % len(QUESTIONS)],
                                 args.max_tokens, args.timeout) for i in range(concurrency)]
            pending = set(calls)
            while pending:
                if monitor_crm:
                    readiness.append(check_ready(args.crm_ready_url, args.ready_limit))
                    _, pending = wait(pending, timeout=1)
                else:
                    _, pending = wait(pending)
            samples = [future.result() for future in calls]
        question_offset += concurrency
        stage = {'concurrent_model_requests': concurrency, 'seconds': round(perf_counter() - started, 3),
                 'model': summary(samples), 'model_samples': samples}
        if monitor_crm:
            stage['crm_ready'] = summary(readiness)
        report['stages'].append(stage)
        if monitor_crm and not all(sample['ok'] for sample in readiness):
            report['crm_success'] = False
            report['stopped_reason'] = 'crm_readiness_degraded'
            return report
        if not all(sample['ok'] for sample in samples):
            report['stopped_reason'] = 'model_request_failed'
            return report
        if concurrency != levels[-1]:
            sleep(args.cooldown)
            if monitor_crm and not check_ready(args.crm_ready_url, args.ready_limit)['ok']:
                report['crm_success'] = False
                report['stopped_reason'] = 'crm_not_ready_between_stages'
                return report

    report['model_success'] = True
    if monitor_crm:
        report['crm_postflight'] = check_ready(args.crm_ready_url, args.ready_limit)
        report['crm_success'] = report['crm_postflight']['ok']
        if not report['crm_success']:
            report['stopped_reason'] = 'crm_not_ready_after_load'
            return report
    report['passed'] = True
    return report


def valid_url(url, local_only=False):
    parsed = urlsplit(url)
    return (parsed.scheme in ('http', 'https') and bool(parsed.hostname)
            and not parsed.username and not parsed.password and not parsed.query and not parsed.fragment
            and (not local_only or parsed.hostname in ('localhost', '127.0.0.1', '::1')))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--container', default='crm-inference-qwen36-qwen-vl-1')
    parser.add_argument('--model-url', default='http://127.0.0.1:18080/v1')
    parser.add_argument('--model', help='Expected active model ID; discovery requires one model if omitted')
    parser.add_argument('--max-concurrency', type=int, default=5, choices=range(1, 6))
    parser.add_argument('--max-tokens', type=int, default=128, choices=(64, 128, 256))
    parser.add_argument('--timeout', type=int, default=120, choices=(60, 120, 180))
    parser.add_argument('--cooldown', type=int, default=5, choices=range(0, 16))
    parser.add_argument('--crm-ready-url', help='Optional CRM /ready URL, without credentials')
    parser.add_argument('--ready-limit', type=float, default=2.0, choices=(1.0, 2.0, 3.0))
    parser.add_argument('--require-crm-ready', action='store_true', help='Abort if the optional CRM URL is not ready')
    args = parser.parse_args()
    args.model_url = args.model_url.rstrip('/')
    try:
        if not valid_url(args.model_url, local_only=True):
            parser.error('Model URL must be a loopback HTTP(S) address without credentials')
        if args.crm_ready_url and not valid_url(args.crm_ready_url):
            parser.error('CRM readiness URL must use HTTP(S) without credentials')
        if args.require_crm_ready and not args.crm_ready_url:
            parser.error('--require-crm-ready needs --crm-ready-url')
        key = read_key(args.container)
        report = execute(args, key)
    except (ValueError, UnicodeError, OSError, subprocess.SubprocessError):
        # Docker and HTTP failures may include configuration details; never print raw exceptions.
        print(json.dumps({'passed': False, 'stopped_reason': 'model_discovery_or_credentials_unavailable'}))
        return 2
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report['passed'] else 1


if __name__ == '__main__':
    raise SystemExit(main())
