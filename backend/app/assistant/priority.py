"""Let background offer requests yield between model calls to waiting interactive chats."""

import logging
import time
from collections.abc import Iterator
from contextlib import contextmanager, suppress
from uuid import uuid4

from app.core.config import settings
from app.core.errors import DomainError

logger = logging.getLogger('crm.assistant.priority')


@contextmanager
def interactive_priority() -> Iterator[None]:
    folder = settings.storage_dir / '.assistant-chat-pending'
    marker = folder / uuid4().hex
    try:
        folder.mkdir(mode=0o700, parents=True, exist_ok=True)
        for old in folder.iterdir():
            with suppress(OSError):
                if time.time() - old.stat().st_mtime > settings.crm_ai_chat_timeout + 60:
                    old.unlink(missing_ok=True)
        marker.touch(mode=0o600, exist_ok=False)
    except OSError:
        # The application must still answer if its document volume is temporarily unavailable.
        logger.warning('Interactive priority marker unavailable')
    try:
        yield
    finally:
        with suppress(OSError):
            marker.unlink(missing_ok=True)


def yield_to_interactive() -> None:
    folder = settings.storage_dir / '.assistant-chat-pending'
    deadline = time.monotonic() + min(settings.crm_ai_chat_timeout + 15, 150)
    lifetime = settings.crm_ai_chat_timeout + 30
    while True:
        try:
            now = time.time()
            pending = False
            for marker in folder.iterdir():
                try:
                    if now - marker.stat().st_mtime < lifetime:
                        pending = True
                        break
                except FileNotFoundError:
                    continue
            if not pending:
                return
        except OSError:
            return
        if time.monotonic() >= deadline:
            raise DomainError('AI_INTERACTIVE_PRIORITY', 'Обработка КП отложена до освобождения ИИ', 503)
        time.sleep(0.5)
