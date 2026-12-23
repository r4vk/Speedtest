"""Finished hours of probe results, reduced once and kept (`probe_blocks`).

A day is ~370 000 raw rows and a week 2.6 million, so reading them for every
visit made the panel wait on numbers that can no longer change. A finished hour
is therefore reduced to a *block*: counters, 10-minute chart points and its
sorted reply times. Any range is then the blocks of its whole hours plus the
raw rows of the unfinished one.

Nothing is approximated. Percentiles are still nearest-rank over the individual
replies (spec §6), only picked out of sorted runs instead of one big list.

`quality_db.insert_probe_results` drops the block of an hour that gets a late
row and retention drops the blocks of pruned hours; the next reader builds what
is missing. The table can be emptied at any time, it only costs a rebuild.
"""
from __future__ import annotations

import json
import threading
from array import array
from bisect import bisect_left, bisect_right
from collections import Counter, OrderedDict
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from math import ceil, fsum
from typing import Any, Iterable, Sequence

from . import quality_db
from .db import db_conn
from .stats import ProbeStats, bucket_point, stats_and_buckets_from_columns
from .time_utils import parse_dt, to_iso_z

HOUR = timedelta(hours=1)
#: Width of the chart points stored in a block; wider charts merge whole hours.
POINT_SECONDS = 600
#: Reply times kept in memory (8 bytes each): a month of the default targets.
CACHE_SAMPLES = 6_000_000


@dataclass
class Block:
    ok: int = 0
    timeouts: int = 0
    errors: int = 0
    #: Unanswered probes in a row: before the first reply, after the last, longest.
    lead: int = 0
    trail: int = 0
    longest: int = 0
    first_at: str | None = None
    last_at: str | None = None
    #: Sum and count of the steps between consecutive replies, and the outer
    #: replies, so that the step across a block boundary is not lost.
    step_sum: float = 0.0
    steps: int = 0
    first_rtt: float | None = None
    last_rtt: float | None = None
    rtt_sum: float = 0.0
    kinds: dict[str, int] = field(default_factory=dict)
    points: list[dict[str, Any]] = field(default_factory=list)
    rtts: Sequence[float] = field(default_factory=lambda: array("d"))


def from_columns(
    columns: Sequence[Sequence[Any]], start: datetime, end: datetime, with_points: bool = True
) -> Block:
    """Reduce time-ordered :data:`quality_db.METRIC_COLUMNS` columns."""
    started, outcomes, rtts, kinds = columns
    points = (
        stats_and_buckets_from_columns(started, outcomes, rtts, POINT_SECONDS, start, end)[1]
        if with_points
        else []
    )
    if not started:
        return Block(points=points)
    lead = longest = streak = 0
    answered = False
    for outcome in outcomes:
        if outcome == "ok":
            answered, streak = True, 0
        elif outcome == "timeout":
            streak += 1
            longest = max(longest, streak)
            if not answered:
                lead = streak
    replies = [float(r) for o, r in zip(outcomes, rtts) if o == "ok" and r is not None]
    ok, timeouts = outcomes.count("ok"), outcomes.count("timeout")
    return Block(
        ok=ok, timeouts=timeouts, errors=len(started) - ok - timeouts,
        lead=lead, trail=streak, longest=longest,
        first_at=started[0], last_at=started[-1],
        step_sum=fsum(abs(b - a) for a, b in zip(replies, replies[1:])),
        steps=max(0, len(replies) - 1),
        first_rtt=replies[0] if replies else None,
        last_rtt=replies[-1] if replies else None,
        rtt_sum=fsum(replies),
        kinds=dict(Counter(str(k) for k in kinds if k)),
        points=points,
        rtts=array("d", sorted(replies)),
    )


def nth(runs: Sequence[Sequence[float]], n: int) -> float:
    """The ``n``-th smallest value (from 0) of several sorted runs."""
    if len(runs) == 1:
        return runs[0][n]
    parts = [(run, 0, len(run)) for run in runs if len(run)]
    while sum(hi - lo for _, lo, hi in parts) > 4096:
        # the median of the middles leaves out about half of what is left
        middles = sorted(run[(lo + hi) // 2] for run, lo, hi in parts if lo < hi)
        pivot = middles[len(middles) // 2]
        below = [bisect_left(run, pivot, lo, hi) for run, lo, hi in parts]
        above = [bisect_right(run, pivot, lo, hi) for run, lo, hi in parts]
        smaller = sum(cut - lo for cut, (_, lo, _hi) in zip(below, parts))
        up_to = sum(cut - lo for cut, (_, lo, _hi) in zip(above, parts))
        if n < smaller:
            parts = [(run, lo, cut) for cut, (run, lo, _hi) in zip(below, parts)]
        elif n < up_to:
            return pivot
        else:
            n -= up_to
            parts = [(run, cut, hi) for cut, (run, _lo, hi) in zip(above, parts)]
    return sorted(value for run, lo, hi in parts for value in run[lo:hi])[n]


def merge(blocks: Iterable[Block]) -> ProbeStats:
    """What `stats.compute_stats` says about the same rows, from their blocks."""
    blocks = [b for b in blocks if b.first_at is not None]
    if not blocks:
        return ProbeStats()
    longest = streak = steps = 0
    step_sums: list[float] = []
    last_rtt: float | None = None
    for b in blocks:
        longest = max(longest, streak + b.lead, b.longest)
        streak = b.trail if b.ok else streak + b.timeouts
        step_sums.append(b.step_sum)
        steps += b.steps
        if b.first_rtt is not None:
            if last_rtt is not None:
                step_sums.append(abs(b.first_rtt - last_rtt))
                steps += 1
            last_rtt = b.last_rtt
    ok, timeouts = sum(b.ok for b in blocks), sum(b.timeouts for b in blocks)
    errors = sum(b.errors for b in blocks)
    runs = [b.rtts for b in blocks if len(b.rtts)]
    n = sum(len(run) for run in runs)
    figures: dict[str, float] = {}
    if n:
        p50, p95, p99 = (nth(runs, max(ceil(p * n / 100.0) - 1, 0)) for p in (50, 95, 99))
        figures = {
            "rtt_min_ms": min(run[0] for run in runs), "rtt_max_ms": max(run[-1] for run in runs),
            "rtt_p50_ms": p50, "rtt_p95_ms": p95, "rtt_p99_ms": p99, "rtt_spread_ms": p95 - p50,
            "rtt_mean_ms": fsum(b.rtt_sum for b in blocks) / n,
        }
        if steps:
            figures["rtt_variation_ms"] = fsum(step_sums) / steps
    return ProbeStats(
        attempts=ok + timeouts + errors, ok=ok, timeouts=timeouts, errors=errors,
        loss_pct=timeouts / (ok + timeouts) * 100.0 if ok + timeouts else None,
        longest_fail_streak=longest, first_at=blocks[0].first_at, last_at=blocks[-1].last_at,
        **figures,
    )


# ---------------------------------------------------------------------------
# storage
# ---------------------------------------------------------------------------

_cache_lock = threading.Lock()
_cache: OrderedDict[tuple[str, int], Block] = OrderedDict()
_cached_samples = 0


def _remember(key: tuple[str, int], block: Block) -> None:
    global _cached_samples
    with _cache_lock:
        if key in _cache:
            return
        _cache[key] = block
        _cached_samples += len(block.rtts)
        while _cached_samples > CACHE_SAMPLES and len(_cache) > 1:
            _cached_samples -= len(_cache.popitem(last=False)[1].rtts)


def _recall(key: tuple[str, int]) -> Block | None:
    with _cache_lock:
        block = _cache.get(key)
        if block is not None:
            _cache.move_to_end(key)
        return block


def _build(db_path: str, device_id: str, target_id: int, hour: datetime) -> Block:
    """Reduce one hour and store it.

    One write transaction around both the read and the insert: a late probe row
    lands either before it (and is counted) or after it (and drops the block).
    """
    hour_iso = to_iso_z(hour)
    with db_conn(db_path) as conn:
        conn.execute("BEGIN IMMEDIATE")
        try:
            columns = quality_db.query_probe_columns(
                db_path, hour_iso, to_iso_z(hour + HOUR), target_id,
                device_id=device_id, end_exclusive=True, conn=conn,
            )
            block = from_columns(columns, hour, hour + HOUR)
            header = {k: v for k, v in vars(block).items() if k != "rtts"}
            cursor = conn.execute(
                "INSERT OR REPLACE INTO probe_blocks(device_id, target_id, hour, header_json, rtts) "
                "VALUES (?,?,?,?,?)",
                (device_id, target_id, hour_iso, json.dumps(header), block.rtts.tobytes()),
            )
            conn.execute("COMMIT")
        except Exception:
            conn.execute("ROLLBACK")
            raise
    _remember((db_path, int(cursor.lastrowid)), block)
    return block


def _load(db_path: str, ids: Sequence[int]) -> dict[int, Block]:
    loaded: dict[int, Block] = {}
    with db_conn(db_path) as conn:
        for at in range(0, len(ids), 200):
            part = ids[at:at + 200]
            marks = ",".join("?" * len(part))
            for row in conn.execute(
                f"SELECT id, header_json, rtts FROM probe_blocks WHERE id IN ({marks})", part
            ):
                rtts = array("d")
                rtts.frombytes(row["rtts"])
                loaded[int(row["id"])] = Block(**json.loads(row["header_json"]), rtts=rtts)
    for block_id, block in loaded.items():
        _remember((db_path, block_id), block)
    return loaded


def floor_hour(moment: datetime) -> datetime:
    return moment.astimezone(timezone.utc).replace(minute=0, second=0, microsecond=0)


def _measured_hours(db_path: str, target_id: int, first: datetime, stop: datetime) -> list[datetime]:
    """Whole hours in `[first, stop)` between the target's first and last row."""
    with db_conn(db_path) as conn:
        # two statements: only a lone MIN or MAX is a single index seek
        low, high = (
            conn.execute(
                f"SELECT {edge}(started_at) FROM probe_results WHERE target_id = ?", (target_id,)
            ).fetchone()[0]
            for edge in ("MIN", "MAX")
        )
    if low is None:
        return []
    hour = max(first, floor_hour(parse_dt(low)))
    stop = min(stop, floor_hour(parse_dt(high)) + HOUR)
    return [hour + HOUR * i for i in range(max(0, int((stop - hour) / HOUR)))]


def _stored(db_path: str, device_id: str, target_id: int, hours: Sequence[datetime]) -> dict[str, int]:
    if not hours:
        return {}
    with db_conn(db_path) as conn:
        rows = conn.execute(
            "SELECT hour, id FROM probe_blocks "
            "WHERE device_id = ? AND target_id = ? AND hour >= ? AND hour <= ?",
            (device_id, target_id, to_iso_z(hours[0]), to_iso_z(hours[-1])),
        ).fetchall()
    return {str(row["hour"]): int(row["id"]) for row in rows}


def whole_hours(
    db_path: str,
    device_id: str,
    target_id: int,
    first: datetime,
    stop: datetime,
) -> dict[datetime, Block]:
    """Blocks of the finished hours in `[first, stop)`; hours never measured are absent."""
    hours = _measured_hours(db_path, target_id, first, stop)
    stored = _stored(db_path, device_id, target_id, hours)
    found = {i: _recall((db_path, i)) for i in stored.values()}
    found.update(_load(db_path, [i for i, block in found.items() if block is None]))
    result: dict[datetime, Block] = {}
    for hour in hours:
        block = found.get(stored.get(to_iso_z(hour), -1))
        if block is None:  # never built, or dropped by a late row a moment ago
            block = _build(db_path, device_id, target_id, hour)
        result[hour] = block
    return result


def build_next(db_path: str, now: datetime) -> datetime | None:
    """Build the newest finished hour that lacks blocks; its time, or `None`."""
    stop = floor_hour(now)
    devices = {quality_db.NAS_DEVICE_ID, *(str(d["id"]) for d in quality_db.list_devices(db_path))}
    missing: dict[datetime, list[tuple[str, int]]] = {}
    for target in quality_db.list_targets(db_path):
        hours = _measured_hours(db_path, target.id, datetime(1970, 1, 1, tzinfo=timezone.utc), stop)
        for device_id in devices:
            stored = _stored(db_path, device_id, target.id, hours)
            for hour in hours:
                if to_iso_z(hour) not in stored:
                    missing.setdefault(hour, []).append((device_id, target.id))
    if not missing:
        return None
    hour = max(missing)
    for device_id, target_id in missing[hour]:
        _build(db_path, device_id, target_id, hour)
    return hour


def point(start: datetime, blocks: Iterable[Block], *, partial: bool) -> dict[str, Any]:
    return bucket_point(start, merge(blocks), partial=partial)
