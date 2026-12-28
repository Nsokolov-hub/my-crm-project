"""Bounded AI operation metrics without prompts, document content or user identifiers."""

import logging
import time
from typing import Any

import httpx
from prometheus_client import Counter, Gauge, Histogram

logger = logging.getLogger('crm.assistant.metrics')
MODEL_SECONDS = Histogram('crm_ai_model_duration_seconds', 'Completed model request duration', ['task', 'status'])
MODEL_TOKENS = Counter('crm_ai_model_tokens_total', 'Tokens reported by the configured model', ['task', 'direction'])
MODEL_PROMPT_SECONDS = Histogram('crm_ai_prompt_duration_seconds', 'Prompt processing time reported by the model', ['task'])
MODEL_GENERATION_RATE = Histogram('crm_ai_generation_tokens_per_second', 'Generation rate reported by the model', ['task'],
                                  buckets=(1, 2, 5, 10, 20, 50, 100, 200, 500))
MODEL_BUSY = Gauge('crm_ai_model_inflight', 'Model requests in flight in this API process', ['task'])
CHAT_WAIT = Histogram('crm_ai_chat_queue_seconds', 'Wait for an interactive model slot', ['status'])
WEB_SECONDS = Histogram('crm_ai_web_duration_seconds', 'Public search duration', ['status'])
OCR_SECONDS = Histogram('crm_ai_ocr_duration_seconds', 'Local OCR operation duration', ['status'])


def model_post(client: httpx.Client, payload: dict[str, Any], task: str) -> httpx.Response:
    started = time.monotonic()
    status = 'error'
    tokens: dict[str, int] = {}
    with MODEL_BUSY.labels(task).track_inprogress():
        try:
            response = client.post('chat/completions', json=payload)
            response.raise_for_status()
            status = 'ok'
            try:
                data = response.json()
                usage = data.get('usage') or {}
                timings = data.get('timings') or {}
                if isinstance(timings.get('prompt_ms'), (int, float)) and timings['prompt_ms'] >= 0:
                    MODEL_PROMPT_SECONDS.labels(task).observe(timings['prompt_ms'] / 1000)
                if isinstance(timings.get('predicted_per_second'), (int, float)) and timings['predicted_per_second'] >= 0:
                    MODEL_GENERATION_RATE.labels(task).observe(timings['predicted_per_second'])
                for key, direction in (('prompt_tokens', 'input'), ('completion_tokens', 'output')):
                    value = usage.get(key)
                    if isinstance(value, int) and value >= 0:
                        MODEL_TOKENS.labels(task, direction).inc(value)
                        tokens[direction] = value
            except (ValueError, TypeError, AttributeError):
                pass
            return response
        finally:
            elapsed = time.monotonic() - started
            MODEL_SECONDS.labels(task, status).observe(elapsed)
            # Worker process metrics are logged because its Prometheus registry is not the API registry.
            logger.info('model_request task=%s status=%s seconds=%.3f tokens=%s', task, status, elapsed, tokens)
