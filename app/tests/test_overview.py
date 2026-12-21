"""The first screen's conclusion must never claim more than the data supports."""
from __future__ import annotations

import time

import pytest

from speedtest_app import streamwatch
from speedtest_app.overview import diagnose, duration, peak_window, plural
from speedtest_app.stream_monitor import directory_of
from speedtest_app.streamwatch import LAN, TCP, UNKNOWN, WAN


def verdict(**kwargs):
    base = dict(enabled=True, seconds=7200, counts={}, stalled_seconds=0, marks=[], incidents=0, outages=0,
                ping_measured=True)
    return diagnose(**{**base, **kwargs})


SEEN = {"measured": True, "cause": WAN}
UNSEEN = {"measured": True, "cause": None}
UNWATCHED = {"measured": False, "cause": None}


@pytest.mark.parametrize(
    "kwargs, tone, words, action",
    [
        ({}, "good", "Nie wykryto", ""),
        ({"seconds": 0, "enabled": False}, "none", "nikt nie mierzył", "enable_stream"),
        ({"seconds": 0, "enabled": False, "incidents": 2}, "warn", "Ping wykrył", "enable_stream"),
        ({"seconds": 0, "ping_measured": False}, "none", "Brak pomiarów", ""),
        ({"incidents": 1}, "warn", "ping zapisał", ""),
        ({"counts": {WAN: 2}}, "warn", "za mało", ""),
        ({"counts": {WAN: 8, TCP: 2}}, "bad", "za routerem", "report"),
        ({"counts": {LAN: 5}}, "bad", "sieci domowej", ""),
        ({"counts": {UNKNOWN: 5}}, "bad", "nie wiadomo gdzie", "set_router"),
        ({"counts": {TCP: 5}}, "bad", "pobieranie staje", ""),
        ({"counts": {WAN: 5, LAN: 5}}, "bad", "różnych miejscach", ""),
        ({"counts": {WAN: 5}, "marks": [UNSEEN] * 3}, "warn", "poza łączem", ""),
        ({"counts": {WAN: 5}, "marks": [SEEN, SEEN, UNSEEN]}, "bad", "za routerem", "report"),
        # nobody was measuring when these were reported, so they prove nothing
        ({"marks": [UNWATCHED] * 5}, "good", "Nie wykryto", ""),
    ],
)
def test_diagnose(kwargs, tone, words, action):
    result = verdict(**kwargs)
    assert (result["tone"], result["action"]) == (tone, action)
    assert words in result["title"]


def test_peak_needs_a_pattern_and_enough_measured_hours():
    evening = [0] * 24
    evening[19], evening[20], evening[21], evening[4] = 4, 5, 3, 1
    assert peak_window(evening, [3600] * 24) == (19, 22)
    assert peak_window(evening, [3600 if 18 <= h < 23 else 0 for h in range(24)]) is None
    assert peak_window([1] * 24, [3600] * 24) is None
    midnight = [0] * 24
    midnight[23], midnight[0] = 5, 5
    assert peak_window(midnight, [3600] * 24) in {(22, 1), (23, 2)}


def test_polish_forms():
    assert [plural(n, "a", "b", "c") for n in (1, 3, 5, 12, 22)] == ["1 a", "3 b", "5 c", "12 c", "22 b"]
    assert [duration(s) for s in (5, 60, 95, 3600, 5400)] == ["5 s", "1 min", "1 min 35 s", "1 h", "1 h 30 min"]


def _write(db_path: str, starts: list[int]) -> None:
    log = streamwatch.Log(directory_of(db_path))
    lost, fine = (1.0, None), {"router": (0.0, 1.0), "udp1": (0.0, 9.0), "udp2": (0.0, 9.0), "stream": 80.0}
    tally = streamwatch.Tally(starts[0] - 100)
    for second in range(starts[0] - 100, starts[-1] + 100):
        tally.add(second, fine, "", False)
    log.note(tally.data)
    for start in starts:
        judge = streamwatch.Judge()
        judge.feed(start, {**fine, "udp1": lost, "udp2": lost, "stream": 2000.0})
        log.note(judge.close())


def test_overview_api(client):
    now = int(time.time())
    _write(client.app_db_path, [now - 900, now - 600, now - 300, now - 120])
    client.post("/api/quality/annotations", json={"label": "zacięcie"})
    data = client.get("/api/overview").json()
    assert data["verdict"]["title"] == "Problem leży za routerem"
    assert data["facts"]["stalls"] == len(data["ribbon"]["stalls"]) == 4
    assert data["facts"]["marks"] == 1
    assert sum(h["stalls"] for h in data["hours"]) == 4
    assert client.get("/api/overview?from=nonsens").status_code == 422
    assert client.get("/api/overview/live").json()["source"] == "none"


def test_report_lists_the_stalls(client):
    now = int(time.time())
    assert "Ciągły pomiar nie działał" in client.get("/api/quality/report.html").text
    _write(client.app_db_path, [now - 300, now - 120])
    page = client.get("/api/quality/report.html").text
    assert "Krótkie zacięcia" in page and page.count("<td>za routerem</td>") == 3
