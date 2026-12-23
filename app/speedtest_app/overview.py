"""`/api/overview*` — the panel's first screen: where does the link break, and when.

`diagnose` turns the counters into one plain-language conclusion. It is a pure
function on purpose: the wording is what people act on, so every branch is
tested, and every branch says what the data supports and no more.
"""
from __future__ import annotations

import statistics
from typing import Any, Mapping, Sequence

from fastapi import APIRouter, Depends, Request

from . import quality_db, streamwatch
from .coverage import coverage
from .db import TimeRange, query_connectivity_periods, query_speed_tests
from .quality_settings import read_quality_settings
from .quality_views import cancel_with_client, db_path_of, get_range, local_iso, range_payload, tz_name
from .stream_monitor import from_epoch, matched_marks, notes_for
from .streamwatch import LAN, TCP, UNKNOWN, WAN
from .time_utils import ParsedRange, local_tz, parse_dt, to_iso_z, utc_now

router = APIRouter(prefix="/api", tags=["overview"])

#: Fewer stalls than this is an anecdote, not a pattern.
MIN_EVENTS = 3
#: Share of the stalls one place needs before it is named as *the* place.
MAJORITY = 0.6
PEAK_HOURS = 3
#: The ribbon cannot show more than this anyway; the counters use all events.
MAX_RIBBON_EVENTS = 3000


def plural(n: int, one: str, few: str, many: str) -> str:
    if n == 1:
        return f"{n} {one}"
    if n % 10 in (2, 3, 4) and n % 100 not in (12, 13, 14):
        return f"{n} {few}"
    return f"{n} {many}"


def peak_window(stalls: Sequence[int], measured: Sequence[float]) -> tuple[int, int] | None:
    """The three-hour window holding most stalls, as (from, to) hours.

    None when the stalls are few, spread out, or when little else was measured:
    stalls "always in the evening" means nothing if only evenings were watched.
    """
    total = sum(stalls)
    if total < MIN_EVENTS:
        return None
    best = max(range(24), key=lambda h: sum(stalls[(h + i) % 24] for i in range(PEAK_HOURS)))
    inside = {(best + i) % 24 for i in range(PEAK_HOURS)}
    outside = sum(1 for h in range(24) if h not in inside and measured[h] >= 1800)
    if sum(stalls[h] for h in inside) / total < MAJORITY or outside < 6:
        return None
    return best, (best + PEAK_HOURS) % 24


def diagnose(
    *,
    enabled: bool,
    seconds: float,
    counts: Mapping[str, int],
    marks: Sequence[Mapping[str, Any]],
    incidents: int,
    outages: int,
    ping_measured: bool,
    peak: tuple[int, int] | None = None,
) -> dict[str, Any]:
    """One conclusion: ``tone`` (good/warn/bad/none), ``title``, ``detail``, ``step``, ``action``."""

    def verdict(tone: str, title: str, detail: str, step: str = "", action: str = "") -> dict[str, Any]:
        return {"tone": tone, "title": title, "detail": detail, "step": step, "action": action}

    total = sum(counts.values())
    checked = [m for m in marks if m["measured"]]
    unseen = [m for m in checked if not m["cause"]]
    when = f", głównie {peak[0]}:00–{peak[1]}:00" if peak else ""

    if not seconds:
        extra = []
        if outages:
            extra.append(plural(outages, "przerwę w łączności", "przerwy w łączności", "przerw w łączności"))
        if incidents:
            extra.append(plural(incidents, "incydent", "incydenty", "incydentów"))
        step = "" if enabled else "Włącz ciągły pomiar, żeby zobaczyć przerwy od ok. 0,6 s."
        action = "" if enabled else "enable_stream"
        if not ping_measured:
            return verdict("none", "Brak pomiarów w tym okresie", "Wybierz inny zakres albo włącz pomiar.", step, action)
        if extra:
            return verdict("warn", "Ping wykrył problemy z łączem", f"Zapisał {' i '.join(extra)}.", step, action)
        return verdict("none", "Krótkich zacięć nikt nie mierzył",
                       "Sam ping nie pokazuje problemów.", step, action)

    summary = plural(total, "zacięcie", "zacięcia", "zacięć")

    # The user felt it and this device did not: the most useful finding there is.
    if len(checked) >= MIN_EVENTS and len(unseen) / len(checked) >= MAJORITY:
        return verdict(
            "warn", "Problem jest raczej poza łączem",
            f"Pomiar nie widział {len(unseen)} z {len(checked)} Twoich zgłoszeń.",
            "Sprawdź Wi-Fi i samo urządzenie, na którym się zacina: podłącz je kablem i porównaj.",
        )
    if not total:
        if incidents or outages:
            return verdict("warn", "Bez zacięć, ale ping zapisał problemy",
                           "Szczegóły są w widoku Łącze.")
        return verdict("good", "Nie wykryto zacięć", f"Zmierzono {duration(seconds)}.",
                       "Jeśli mimo to coś się zatnie, kliknij „Teraz się zacięło”.")
    if total < MIN_EVENTS:
        return verdict("warn", "Za mało zacięć na wniosek", summary,
                       "Zostaw pomiar włączony na kilka dni.")

    place, n = max(counts.items(), key=lambda item: item[1])
    share = n / total
    detail = summary + when
    if share < MAJORITY:
        return verdict("bad", "Zacięcia powstają w różnych miejscach", detail,
                       "Porównaj przyczyny w widoku Zacięcia.")
    if place == WAN:
        return verdict(
            "bad", "Problem leży za routerem", detail,
            "Router w tym czasie odpowiadał. Sprawdź, czy ktoś w domu nie zapycha wtedy łącza. Jeśli nie, wyślij raport operatorowi.", "report")
    if place == LAN:
        return verdict(
            "bad", "Problem leży w sieci domowej", detail,
            "Pakiety ginęły już na drodze do routera. Sprawdź kabel, przełącznik i sam router.")
    if place == UNKNOWN:
        return verdict(
            "bad", "Łącze się zacina, ale nie wiadomo gdzie", detail,
            "Podaj adres routera, wtedy pomiar odróżni sieć domową od operatora.", "set_router")
    return verdict(
        "bad", "Pakiety dochodzą, ale pobieranie staje", detail,
        "Zajrzyj do widoku Prędkość. Jeśli jest stabilna, winny może być serwer źródłowy strumienia.")


def duration(seconds: float) -> str:
    total = int(round(seconds))
    if total < 60:
        return f"{total} s"
    if total < 3600:
        return f"{total // 60} min {total % 60} s" if total % 60 else f"{total // 60} min"
    hours, minutes = total // 3600, total % 3600 // 60
    return f"{hours} h {minutes} min" if minutes else f"{hours} h"


def stream_bands(tallies: Sequence[Mapping[str, Any]], slack: float = 90.0) -> list[list[float]]:
    """When the stream measured, neighbouring tallies joined: a month has thousands.

    The panel joins bands with the same slack, so the picture does not change.
    """
    bands: list[list[float]] = []
    for start, end in sorted((t["start"], t["end"]) for t in tallies):
        if bands and start - bands[-1][1] <= slack:
            bands[-1][1] = max(bands[-1][1], end)
        else:
            bands.append([start, end])
    return bands


@router.get("/overview", dependencies=[Depends(cancel_with_client)])
def api_overview(request: Request, pr: ParsedRange = Depends(get_range)) -> dict[str, Any]:
    db_path = db_path_of(request)
    start_iso, end_iso = to_iso_z(pr.start), to_iso_z(pr.end)
    settings = read_quality_settings(db_path)

    notes = notes_for(request, pr)
    summary = streamwatch.summarize(notes)
    tallies = [n for n in notes if n["type"] == "tally"]
    events = [e for e in summary["events"] if not e.get("own_test")]
    marks = matched_marks(db_path, pr, summary["events"], tallies)

    offset = local_tz().utcoffset(None).total_seconds()  # once, not per tally

    def _hour(epoch: float) -> int:
        return int((epoch + offset) // 3600 % 24)

    measured, stalled, per_hour = [0.0] * 24, [0.0] * 24, [0] * 24
    for t in tallies:
        measured[_hour(t["start"])] += t["seconds"]
    for e in events:
        hour = _hour(e["start"])
        stalled[hour] += e["end"] - e["start"]
        per_hour[hour] += 1

    kinds = {t.id: t.kind for t in quality_db.list_targets(db_path)}
    incidents = [
        i for i in quality_db.query_incidents(db_path, start_iso, end_iso, expected="exclude")
        if kinds.get(i["target_id"]) in ("gateway", "internet", "tcp")
    ]
    outages = query_connectivity_periods(
        db_path, tr=TimeRange(start_iso=start_iso, end_iso=end_iso), is_up=False, expected="exclude")
    cov = coverage(db_path, pr.start, pr.end)
    speeds = sorted(
        s["mbps"] for s in query_speed_tests(db_path, TimeRange(start_iso=start_iso, end_iso=end_iso))
        if not s["error"] and s["mbps"])
    now = utc_now()
    downtime = sum(
        max(0.0, (min(pr.end, parse_dt(o["ended_at"]) if o["ended_at"] else now)
                  - max(pr.start, parse_dt(o["started_at"]))).total_seconds())
        for o in outages)
    stalled_seconds = sum(stalled)

    return {
        "range": range_payload(pr.start, pr.end),
        "tz": tz_name(),
        "stream_enabled": settings["stream_enabled"],
        "verdict": diagnose(
            enabled=settings["stream_enabled"], seconds=summary["seconds"], counts=summary["counts"],
            marks=marks, incidents=len(incidents), outages=len(outages),
            ping_measured=bool(cov["observed_seconds"]), peak=peak_window(per_hour, measured),
        ),
        "facts": {
            "measured_seconds": summary["seconds"],
            "stalls": len(events),
            "stalled_seconds": stalled_seconds,
            "marks": len(marks),
            "marks_seen": sum(1 for m in marks if m["cause"]),
            "outages": len(outages),
            "downtime_seconds": downtime,
            "speed_median": statistics.median(speeds) if speeds else None,
            "speed_min": speeds[0] if speeds else None,
        },
        "hours": [
            {"hour": h, "measured_seconds": measured[h], "stalls": per_hour[h],
             "stalled_per_hour": stalled[h] * 3600 / measured[h] if measured[h] >= 600 else None}
            for h in range(24)
        ],
        "ribbon": {
            "stream": [[local_iso(from_epoch(a)), local_iso(from_epoch(b))] for a, b in stream_bands(tallies)],
            "stalls": [
                {"from": local_iso(from_epoch(e["start"])), "seconds": e["end"] - e["start"], "cause": e["cause"]}
                for e in events[-MAX_RIBBON_EVENTS:]
            ],
            "ping_gaps": [{"from": local_iso(g["from"]), "to": local_iso(g["to"])} for g in cov["gaps"]],
            "incidents": [
                {"from": local_iso(i["started_at"]), "to": local_iso(i["ended_at"] or i["closed_at"] or now),
                 "kind": i["kind"]}
                for i in incidents
            ],
            "marks": marks,
        },
    }


def _state(loss: float | None, rtt: float | None, bad: bool) -> dict[str, Any]:
    return {"state": "unknown" if loss is None else "bad" if bad else "ok", "ms": rtt}


@router.get("/overview/live")
def api_overview_live(request: Request) -> dict[str, Any]:
    """The path right now: this server → router → internet, and the stream over it."""
    unknown = {"state": "unknown", "ms": None}
    monitor = getattr(request.app.state, "stream_monitor", None)
    watcher = monitor.watcher if monitor else None
    last = watcher.last if watcher else None
    if last:
        cause = last["cause"]
        udp = [last[k] for k in ("udp1", "udp2") if last[k][0] is not None]
        rtts = [rtt for _loss, rtt in udp if rtt is not None]
        return {
            "source": "stream",
            "at": local_iso(from_epoch(last["second"])),
            "cause": cause,
            "router": _state(*last["router"], cause == LAN),
            "internet": _state(udp[0][0] if udp else None, min(rtts) if rtts else None,
                               cause in (WAN, UNKNOWN)),
            "stream": {"state": "unknown" if last["stream"] is None else "bad" if cause else "ok",
                       "ms": last["stream"]},
        }
    engine = getattr(request.app.state, "quality_engine", None)
    status = engine.status() if engine else {}
    availability = status.get("availability", "no_data")
    if availability == "no_data":
        return {"source": "none", "at": None, "cause": "", "router": unknown, "internet": unknown, "stream": unknown}
    has_router = bool(read_quality_settings(db_path_of(request))["gateway_host"])
    lan_bad = bool(status.get("lan_degraded"))
    return {
        "source": "ping",
        "at": local_iso(utc_now()),
        "cause": "",
        "router": {"state": "bad" if lan_bad else "ok", "ms": None} if has_router else unknown,
        "internet": {"state": "bad" if availability == "down" or status.get("quality") == "degraded" else "ok",
                     "ms": None},
        "stream": unknown,
    }
