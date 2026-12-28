"""Bound the database and thread load, with a short queue for ordinary CRM traffic."""

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager


class Bucket:
    def __init__(self, limit: int, queue: int = 0, wait: float = 0) -> None:
        self.places = asyncio.Semaphore(limit)
        self.queue = queue
        self.wait = wait
        self.waiting = 0

    async def acquire(self) -> bool:
        if not self.places.locked():
            await self.places.acquire()
            return True
        if self.waiting >= self.queue:
            return False
        self.waiting += 1
        try:
            async with asyncio.timeout(self.wait):
                await self.places.acquire()
            return True
        except TimeoutError:
            return False
        finally:
            self.waiting -= 1


class Admission:
    def __init__(self) -> None:
        self._loop: asyncio.AbstractEventLoop | None = None
        self._buckets: dict[str, Bucket] = {}

    def _bucket(self, path: str) -> Bucket:
        loop = asyncio.get_running_loop()
        if self._loop is not loop:
            self._loop = loop
            # Keep slow AI traffic isolated from ordinary CRM handlers and release DB sessions before model calls.
            # Stock is isolated, while ordinary bursts can wait without consuming a worker thread.
            self._buckets = {
                'crm': Bucket(30, queue=32, wait=4),
                'events': Bucket(200),
                'ai': Bucket(12, queue=8, wait=3),
                'stock': Bucket(2),
                'chat': Bucket(10, queue=5, wait=6),
                'cas': Bucket(2, queue=8, wait=4),
                'ready': Bucket(1),
            }
        if path == '/ready':
            group = 'ready'
        elif path.startswith('/api/v1/stock-catalog'):
            group = 'stock'
        elif path == '/api/v1/ai/chat':
            group = 'chat'
        elif path.startswith('/api/v1/ai/cas/'):
            group = 'cas'
        elif path.startswith('/api/v1/events'):
            group = 'events'
        elif path.startswith('/api/v1/ai/'):
            group = 'ai'
        else:
            group = 'crm'
        return self._buckets[group]

    @asynccontextmanager
    async def enter(self, path: str) -> AsyncIterator[bool]:
        if path in ('/health', '/metrics'):
            yield True
            return
        bucket = self._bucket(path)
        if not await bucket.acquire():
            yield False
            return
        try:
            yield True
        finally:
            bucket.places.release()
