"""The continuous low-bitrate stream inside the app: lifecycle and `/api/stream*`.

The measurement itself is `streamwatch.py`, which also runs standalone on a Mac
so that both ends of a comparison are produced by the same code. It writes to
`<data dir>/streamwatch`, not to SQLite: no schema change, so an older release
can still open the database.
"""
from __future__ import annotations

import asyncio
import logging
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from fastapi import APIRouter, Depends, Request

from . import quality_db, streamwatch
from .csv_utils import csv_response
from .quality_settings import read_quality_settings
from .quality_views import cancel_with_client, db_path_of, get_range, local_iso, range_payload, tz_name
from .time_utils import ParsedRange, parse_dt, to_iso_z

log = logging.getLogger(__name__)

SETTINGS_POLL_SECONDS = 3.0
#: Seconds of raw CSV a crash may lose; keeps the NAS disk from a write per second.
FLUSH_SECONDS = 60.0
#: Newest events sent to the panel; the CSV export has all of them.
MAX_EVENTS = 200

router = APIRouter(prefix="/api", tags=["stream"])


def directory_of(db_path: str) -> Path:
    return Path(db_path).parent / "streamwatch"


class StreamMonitor:
    """Keeps one `Watcher` thread in step with the settings."""

    def __init__(
        self,
        db_path: str,
        *,
        busy: Callable[[], bool],
        watcher_factory: Callable[..., Any] = streamwatch.Watcher,
    ) -> None:
        self._db_path = db_path
        self._busy = busy
        self._factory = watcher_factory
        self._active: tuple[int, str] | None = None
        self._thread: threading.Thread | None = None
        self.watcher: Any = None

    @property
    def running(self) -> bool:
        return self._thread is not None and self._thread.is_alive()

    async def loop(self) -> None:
        while True:
            try:
                await self.sync()
            except Exception:
                log.exception("Stream monitor could not follow its settings")
            await asyncio.sleep(SETTINGS_POLL_SECONDS)

    async def sync(self) -> None:
        """Start, stop or restart so that what runs is what is configured."""
        values = await asyncio.to_thread(read_quality_settings, self._db_path)
        wanted = (values["stream_kbps"], values["gateway_host"]) if values["stream_enabled"] else None
        # A dead thread (full disk, say) is started again rather than trusted.
        if wanted == self._active and (wanted is None or self.running):
            return
        await self.stop()
        if wanted is None:
            return
        kbps, gateway = wanted
        self.watcher = self._factory(
            directory_of(self._db_path), gateway or None, kbps,
            say=lambda text: log.info("stream: %s", text), busy=self._busy, flush_s=FLUSH_SECONDS,
        )
        self._thread = threading.Thread(target=self._run, args=(self.watcher,), daemon=True, name="stream-monitor")
        self._thread.start()
        self._active = wanted

    @staticmethod
    def _run(watcher: Any) -> None:
        try:
            watcher.run()
        except Exception:
            log.exception("Stream monitor stopped; it will be restarted")

    async def stop(self) -> None:
        thread, watcher = self._thread, self.watcher
        self._thread = self.watcher = self._active = None
        if watcher is not None:
            watcher.stop.set()
        if thread is not None:
            await asyncio.to_thread(thread.join, 3)


def from_epoch(epoch: float) -> datetime:
    return datetime.fromtimestamp(epoch, timezone.utc)


def warm_up(db_path: str) -> None:
    """Load the notes index now, so that the first visit does not wait for it."""
    streamwatch.notes_between(directory_of(db_path), 0, 0)


def notes_for(request: Request, pr: ParsedRange) -> list[dict[str, Any]]:
    start, end = pr.start.timestamp(), pr.end.timestamp()
    notes = streamwatch.notes_between(directory_of(db_path_of(request)), start, end)
    monitor: StreamMonitor | None = getattr(request.app.state, "stream_monitor", None)
    watcher = monitor.watcher if monitor else None
    if watcher is not None:  # what is not on disk yet still belongs to the answer
        current = watcher.tally.data
        if current["seconds"] and current["end"] >= start and current["start"] <= end:
            notes.append(current)
    return notes


def matched_marks(
    db_path: str, pr: ParsedRange, events: list[dict[str, Any]], tallies: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    """The user's reports, each with what the stream saw around it.

    ``measured`` keeps "the stream saw nothing" apart from "nobody was looking".
    """
    marks = []
    for row in quality_db.query_annotations(db_path, to_iso_z(pr.start), to_iso_z(pr.end)):
        if row["label"] == "expected":  # a verdict on an outage, not a symptom
            continue
        at = parse_dt(row["at"]).timestamp()
        near = streamwatch.event_near(at, events)
        marks.append({
            "id": row["id"],
            "at": local_iso(row["at"]),
            "label": row["label"],
            "note": row["note"],
            "cause": near["cause"] if near else None,
            "measured": near is not None or any(t["start"] <= at and t["end"] >= at - 60 for t in tallies),
        })
    return marks


def event_payload(e: dict[str, Any]) -> dict[str, Any]:
    keys = ("cause", "own_test", "stream_ms", "udp_loss", "udp_ms", "router_loss", "router_ms")
    return {
        "started_at": local_iso(from_epoch(e["start"])),
        "ended_at": local_iso(from_epoch(e["end"])),
        "seconds": e["end"] - e["start"],
        **{key: e[key] for key in keys},
    }


@router.get("/stream", dependencies=[Depends(cancel_with_client)])
def api_stream(request: Request, pr: ParsedRange = Depends(get_range)) -> dict[str, Any]:
    """State of the stream, its stalls in the range and the user's own reports."""
    db_path = db_path_of(request)
    settings = read_quality_settings(db_path)
    monitor: StreamMonitor | None = getattr(request.app.state, "stream_monitor", None)
    watcher = monitor.watcher if monitor else None
    last = watcher.last if watcher else None

    notes = notes_for(request, pr)
    summary = streamwatch.summarize(notes)
    events = summary.pop("events")
    leaky = summary.pop("leaky_minutes")
    return {
        "range": range_payload(pr.start, pr.end),
        "tz": tz_name(),
        "enabled": settings["stream_enabled"],
        "running": bool(monitor and monitor.running),
        "kbps": settings["stream_kbps"],
        "router": settings["gateway_host"],
        "warnings": list(watcher.warnings) if watcher else [],
        "live": last and {
            "at": local_iso(from_epoch(last["second"])),
            "cause": last["cause"],
            "stream_ms": last["stream"],
            **{f"{key}_ms": last[key][1] for key in ("router", "udp1", "udp2")},
        },
        "summary": {**summary, "leaky_minutes": len(leaky)},
        "causes": streamwatch.CAUSES,
        "events_total": len(events),
        "events": [event_payload(e) for e in reversed(events[-MAX_EVENTS:])],
        "marks": matched_marks(db_path, pr, events, [n for n in notes if n["type"] == "tally"]),
    }


@router.get("/stream/events.csv")
def api_stream_csv(request: Request, pr: ParsedRange = Depends(get_range)):
    rows: list[list[Any]] = [["started_at", "ended_at", "seconds", "cause", "own_test", "stream_ms",
                              "udp_loss", "udp_ms", "router_loss", "router_ms"]]
    for note in notes_for(request, pr):
        if note["type"] == "event":
            rows.append(list(event_payload(note).values()))
    return csv_response("stream-events.csv", rows)
