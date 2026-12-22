"""Bound concurrency before synchronous handlers can exhaust the database and thread pools."""

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager


class Admission:
    def __init__(self) -> None:
        # Keep SSE streams and long-running AI chats isolated from everyday CRM requests,
        # and prevent slow stock scrapes from starving the connection pool.
        self._limits = {
            'crm': asyncio.Semaphore(30),
            'ai': asyncio.Semaphore(16),
            'events': asyncio.Semaphore(200),
            'stock': asyncio.Semaphore(2),
            'ready': asyncio.Semaphore(1),
        }

    @asynccontextmanager
    async def enter(self, path: str) -> AsyncIterator[bool]:
        if path == '/health' or path == '/metrics':
            yield True
            return
        if path == '/ready':
            group = 'ready'
        elif path == '/api/v1/events':
            group = 'events'
        elif path.startswith('/api/v1/stock-catalog'):
            group = 'stock'
        elif path.startswith('/api/v1/ai/'):
            group = 'ai'
        else:
            group = 'crm'
        places = self._limits[group]
        if places.locked():
            if group == 'crm':
                # Briefly absorb parallel page-load bursts (e.g. calculation editor opening 5-6 GETs).
                try:
                    await asyncio.wait_for(places.acquire(), timeout=2.0)
                except TimeoutError:
                    yield False
                    return
                try:
                    yield True
                finally:
                    places.release()
                return
            yield False
            return
        # When a place is available, acquire does not suspend the event loop.
        await places.acquire()
        try:
            yield True
        finally:
            places.release()
