"""Stopping work whose answer nobody waits for (see `quality_views.cancel_with_client`)."""
from __future__ import annotations

import threading
from contextvars import ContextVar


class QueryCancelled(Exception):
    """Nobody waits for this answer any more (the browser moved on)."""


#: Set per request by `quality_views.cancel_with_client`; copied by Starlette
#: into the worker thread the handler runs in. Empty for background work.
cancel_event: ContextVar[threading.Event | None] = ContextVar("cancel_event", default=None)


def check_cancelled() -> None:
    event = cancel_event.get()
    if event is not None and event.is_set():
        raise QueryCancelled
