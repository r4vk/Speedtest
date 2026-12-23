"""Finished hours answered from `probe_blocks` instead of raw rows."""
from __future__ import annotations

import dataclasses
import random
import sqlite3
import threading
import time
from datetime import datetime, timedelta, timezone

import pytest

from speedtest_app import probe_blocks, quality_db, quality_views, retention
from speedtest_app.cancellation import QueryCancelled, cancel_event
from speedtest_app.db import db_conn
from speedtest_app.probe_types import ProbeResult
from speedtest_app.time_utils import to_iso_z

START = datetime(2026, 9, 1, 0, 0, tzinfo=timezone.utc)


def _seed(db_path: str, start: datetime, hours: float, *, seed: int = 1, device_id: str = "nas") -> int:
    """A probe every 20 s with outages across hour edges and one hour never measured."""
    rng = random.Random(seed)
    target_id = quality_db.list_targets(db_path)[0].id
    rows, streak = [], 0
    for i in range(int(hours * 180)):
        at = start + timedelta(seconds=20 * i, milliseconds=rng.randrange(20_000))
        if 3 <= (at - START).total_seconds() / 3600 < 4:
            continue
        if streak == 0 and rng.random() < 0.01:
            streak = rng.randrange(1, 300)
        outcome = "timeout" if streak else rng.choices(["ok", "error"], [30, 1])[0]
        streak = max(0, streak - 1)
        rows.append(ProbeResult(
            target_id=target_id, protocol="icmp", started_at=to_iso_z(at), duration_ms=1.0,
            outcome=outcome, rtt_ms=round(rng.gauss(12, 2), 1) if outcome == "ok" else None,
            timeout_ms=1000, error_kind="refused" if outcome == "error" else None, device_id=device_id,
        ))
    quality_db.insert_probe_results(db_path, rows)
    return target_id


def _same(a, b) -> None:
    left, right = dataclasses.asdict(a), dataclasses.asdict(b)
    for name in ("rtt_mean_ms", "rtt_variation_ms"):  # summed in another order
        assert left["stats"].pop(name) == pytest.approx(right["stats"].pop(name), rel=1e-12)
    assert left == right


@pytest.mark.parametrize("bucket", [600, 3600, 14400, None])
@pytest.mark.parametrize("seed", [1, 2, 3])
def test_blocks_say_exactly_what_the_raw_rows_say(db_path, bucket, seed) -> None:
    target_id = _seed(db_path, START, 26, seed=seed)
    offsets = [0, 4] if bucket == 14400 else [0, 1] if bucket == 3600 else [0, 1 / 6, 0.5]
    for first in offsets:
        for length in (1.5, 8, 11.7, 24):
            start = START + timedelta(hours=first)
            args = (db_path, "nas", target_id, start, start + timedelta(hours=length), bucket)
            assert quality_views._on_block_grid(*args[3:]) or length < 2
            _same(quality_views._rollup_from_blocks(*args), quality_views._rollup_from_rows(*args))


def test_nth_matches_a_plain_sort() -> None:
    rng = random.Random(5)
    for values in (lambda: rng.randrange(40), lambda: rng.random(), lambda: 7.0):
        runs = [sorted(values() for _ in range(rng.randrange(0, 900))) for _ in range(30)]
        flat = sorted(v for run in runs for v in run)
        for n in (0, 1, len(flat) // 2, int(len(flat) * 0.95), len(flat) - 1):
            assert probe_blocks.nth(runs, n) == flat[n]


def test_a_late_row_replaces_the_block_of_its_hour(db_path) -> None:
    target_id = _seed(db_path, START, 6)
    ask = (db_path, target_id, START, START + timedelta(hours=6), 600)
    before = quality_views.raw_rollup(*ask).stats.attempts
    late = START + timedelta(hours=2, minutes=5)
    quality_db.insert_probe_results(db_path, [ProbeResult(
        target_id=target_id, protocol="icmp", started_at=to_iso_z(late), duration_ms=1.0,
        outcome="ok", rtt_ms=5.0, timeout_ms=1000)])
    assert quality_views.raw_rollup(*ask).stats.attempts == before + 1


def test_devices_do_not_share_blocks(db_path) -> None:
    quality_db.upsert_device(db_path, "mac", name="Mac", kind="macos")
    target_id = _seed(db_path, START, 6)
    ask = (db_path, target_id, START, START + timedelta(hours=6), 600)
    nas = quality_views.raw_rollup(*ask).stats
    assert quality_views.raw_rollup(*ask, device_id="mac") is None
    _seed(db_path, START, 3, seed=9, device_id="mac")
    assert quality_views.raw_rollup(*ask, device_id="mac").stats.attempts > 0
    assert quality_views.raw_rollup(*ask).stats == nas


def test_the_background_build_covers_history_and_retention_prunes_it(db_path) -> None:
    _seed(db_path, START, 30)
    now = START + timedelta(hours=30)
    built = []
    while (hour := probe_blocks.build_next(db_path, now)) is not None:
        built.append(hour)
    assert built == sorted(built, reverse=True) and len(built) == 30

    retention.run_retention(
        db_path, retention.RetentionSettings(raw_days=1), now=START + timedelta(days=2, hours=1),
        targets=quality_db.list_targets(db_path))
    with db_conn(db_path) as conn:
        assert conn.execute("SELECT MIN(hour) FROM probe_blocks").fetchone()[0] == to_iso_z(START + timedelta(days=1))


def test_a_running_select_stops_when_the_client_is_gone(db_path) -> None:
    slow = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n LIMIT 100000000) SELECT COUNT(*) FROM n"
    gone = threading.Event()
    token = cancel_event.set(gone)
    try:
        threading.Timer(0.1, gone.set).start()
        started = time.monotonic()
        with pytest.raises(QueryCancelled), db_conn(db_path) as conn:
            conn.execute(slow).fetchone()
        assert time.monotonic() - started < 5
        with pytest.raises(QueryCancelled), db_conn(db_path):
            pytest.fail("no further statement may start")
    finally:
        cancel_event.reset(token)
    with pytest.raises(sqlite3.OperationalError), db_conn(db_path) as conn:
        conn.execute("SELECT nonsense")
