"""The stream inside the app: it follows its settings, and the API reports what it wrote."""
from __future__ import annotations

import re
import threading
import time
from pathlib import Path

import pytest

from speedtest_app import streamwatch
from speedtest_app.db import set_setting
from speedtest_app.quality_settings import ensure_quality_defaults
from speedtest_app.stream_monitor import StreamMonitor, directory_of

STATIC = Path(__file__).resolve().parents[1] / "static"


class FakeWatcher:
    made: list["FakeWatcher"] = []

    def __init__(self, directory, router, kbps, **kwargs):
        self.args = (router, kbps)
        self.stop = threading.Event()
        self.crash = False
        FakeWatcher.made.append(self)

    def run(self):
        self.stop.wait()
        if self.crash:
            raise OSError("disk full")


@pytest.mark.asyncio
async def test_follows_settings_and_restarts_a_dead_thread(db_path: str) -> None:
    ensure_quality_defaults(db_path)
    FakeWatcher.made = []
    monitor = StreamMonitor(db_path, busy=lambda: False, watcher_factory=FakeWatcher)
    await monitor.sync()
    assert FakeWatcher.made == []  # off by default: nobody asked for 4 GB a day

    set_setting(db_path, "stream_enabled", "true")
    await monitor.sync()
    await monitor.sync()
    assert [w.args for w in FakeWatcher.made] == [(None, 400)]

    set_setting(db_path, "gateway_host", "192.168.1.1")
    await monitor.sync()
    assert FakeWatcher.made[0].stop.is_set()
    assert FakeWatcher.made[1].args == ("192.168.1.1", 400)

    FakeWatcher.made[1].crash = True
    FakeWatcher.made[1].stop.set()
    monitor._thread.join(2)
    await monitor.sync()
    assert len(FakeWatcher.made) == 3 and monitor.running

    set_setting(db_path, "stream_enabled", "false")
    await monitor.sync()
    assert not monitor.running


def _event(start: int, own_test: bool = False) -> dict:
    judge = streamwatch.Judge()
    lost = (1.0, None)
    judge.feed(start, {"router": (0.0, 1.0), "udp1": lost, "udp2": lost, "stream": 2500.0}, own_test)
    return judge.close()


def test_api_reports_events_and_matches_marks(client) -> None:
    now = int(time.time())
    log = streamwatch.Log(directory_of(client.app_db_path))
    log.note(_event(now - 600))
    log.note(_event(now - 20))
    log.note(_event(now - 300, own_test=True))
    assert client.post("/api/quality/annotations", json={"label": "zacięcie"}).status_code == 200

    payload = client.get("/api/stream").json()
    assert payload["enabled"] is False and payload["running"] is False
    assert payload["events_total"] == 3
    assert payload["summary"]["counts"] == {streamwatch.WAN: 2}
    assert payload["summary"]["own_test_events"] == 1
    assert [mark["cause"] for mark in payload["marks"]] == [streamwatch.WAN]

    lines = client.get("/api/stream/events.csv").text.splitlines()
    assert len(lines) == 4 and lines[0].count(",") == lines[1].count(",") == 9


def test_settings_are_validated(client) -> None:
    assert client.put("/api/config", json={"stream_kbps": 5}).status_code == 422
    assert client.put("/api/config", json={"stream_kbps": 800}).json()["stream_kbps"] == 800


def test_every_id_stream_js_looks_up_exists() -> None:
    html = (STATIC / "index.html").read_text(encoding="utf-8")
    ids = set(re.findall(r'\bel\("([^"]+)"\)', (STATIC / "stream.js").read_text(encoding="utf-8")))
    assert ids and not [i for i in ids if f'id="{i}"' not in html]
