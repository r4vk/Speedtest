#!/usr/bin/env python3
"""streamwatch — ciągły strumień bez bufora i pakiety „jak w grze”, do łapania krótkich zacięć.

Ten sam plik działa w aplikacji na NAS-ie (`stream_monitor.py`) i samodzielnie na Macu, więc wyniki
są porównywalne. Dlatego tylko biblioteka standardowa i Python 3.9+.
Opis i interpretacja: tools/streamwatch/README.md.
"""
from __future__ import annotations

import argparse
import csv
import http.client
import json
import os
import re
import select
import signal
import socket
import ssl
import statistics
import struct
import subprocess
import sys
import threading
import time
from collections import deque
from datetime import datetime
from pathlib import Path
from typing import Callable
from urllib.parse import urlsplit

SEGMENT_S = 1.0          # odtwarzacz bez bufora: sekunda materiału musi dojść w sekundę
REPLY_TIMEOUT_S = 1.0    # późniejsza odpowiedź jest dla gry bezużyteczna
SETTLE_S = 1.3           # po tylu sekundach od końca sekundy wynik jest ostateczny
LOSS_BAD = 0.3           # 3 z 10 pakietów w sekundzie, czyli dziura ok. 0,3 s
RTT_JUMP_MS = 80.0       # wzrost ponad typowe opóźnienie z ostatnich 10 minut
CLOSE_AFTER_S = 3        # tyle dobrych sekund kończy zdarzenie
GAP_S = 5                # dłuższa dziura w pętli = uśpienie, nie awaria
GRACE_S = 10             # czas na powrót Wi-Fi po wybudzeniu
KEEP_DAYS = 14           # sekundy
KEEP_NOTES_DAYS = 90     # zdarzenia i podsumowania
TALLY_S = 300            # co tyle sekund podsumowanie trafia na dysk

SOURCES = ["https://speed.cloudflare.com/__down?bytes={n}", "https://proof.ovh.net/files/10Mb.dat"]
STUN = [("udp1", "stun.cloudflare.com", 3478), ("udp2", "stun.l.google.com", 19302)]

LAN = "Wi-Fi/LAN"
WAN = "za routerem"
UNKNOWN = "Wi-Fi albo łącze"
TCP = "tylko strumień"
CAUSES = {
    LAN: "router też gubił lub opóźniał pakiety: odcinek urządzenie–router",
    WAN: "router odpowiadał, dwa niezależne cele w internecie nie: router (WAN), operator albo zapchane łącze",
    UNKNOWN: "internet stanął, ale router nie był mierzony; podaj --router",
    TCP: "pakiety UDP dochodziły, strumień nie: serwer strumienia, straty TCP albo za mała przepustowość",
}
FIELDS = ["ts", "router_loss", "router_ms", "udp1_loss", "udp1_ms", "udp2_loss", "udp2_ms", "stream_ms", "cause"]


# ---------------------------------------------------------------- pakiety

def stun_request() -> tuple[bytes, bytes]:
    token = os.urandom(12)
    return token, struct.pack("!HHI", 0x0001, 0, 0x2112A442) + token


def stun_token(data: bytes) -> bytes | None:
    return data[8:20] if len(data) >= 20 and data[:2] == b"\x01\x01" else None


def icmp_request() -> tuple[bytes, bytes]:
    token = os.urandom(12)
    head = struct.pack("!HHI", 0x0800, 0, 0x53570001)
    total = sum(struct.unpack("!10H", head + token))
    total = (total & 0xFFFF) + (total >> 16)
    total = (total & 0xFFFF) + (total >> 16)
    return token, head[:2] + struct.pack("!H", ~total & 0xFFFF) + head[4:] + token


def icmp_token(data: bytes) -> bytes | None:
    if data and data[0] >> 4 == 4:  # macOS i gniazda surowe oddają też nagłówek IP
        data = data[(data[0] & 15) * 4:]
    return data[8:20] if len(data) >= 20 and data[0] == 0 else None


class Echo(threading.Thread):
    """Wysyła `rate` małych pakietów na sekundę i liczy odpowiedzi per sekunda wysłania."""

    def __init__(self, name: str, host: str, port: int | None, rate: int, stop: threading.Event):
        super().__init__(daemon=True)
        self.stop = stop
        self.label, self.host, self.port, self.rate = name, host, port, rate
        self.make, self.parse = (icmp_request, icmp_token) if port is None else (stun_request, stun_token)
        self.lock = threading.Lock()
        self.seconds: dict[int, list] = {}  # sekunda -> [wysłane, [rtt_ms]]
        self.ever_ok = False
        self.error = ""

    def _open(self) -> socket.socket:
        if self.port is not None:
            family, kind, proto, _, addr = socket.getaddrinfo(
                self.host, self.port, socket.AF_INET, socket.SOCK_DGRAM)[0]
            sock = socket.socket(family, kind, proto)
        else:
            addr = (self.host, 0)
            try:
                sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_ICMP)
            except OSError:
                sock = socket.socket(socket.AF_INET, socket.SOCK_RAW, socket.IPPROTO_ICMP)
        try:
            sock.connect(addr)
            sock.setblocking(False)
        except OSError:
            sock.close()
            raise
        return sock

    def run(self) -> None:
        sock: socket.socket | None = None
        pending: dict[bytes, float] = {}
        step = 1.0 / self.rate
        next_send = last_ok = time.time()
        while not self.stop.is_set():
            now = time.time()
            if now >= next_send:
                next_send = next_send + step if now - next_send < 1 else now + step
                pending = {t: s for t, s in pending.items() if now - s < REPLY_TIMEOUT_S}
                with self.lock:  # nieudane wysłanie też jest stratą
                    self.seconds.setdefault(int(now), [0, []])[0] += 1
                try:
                    # Po zmianie sieci stare gniazdo milczy na zawsze, stąd otwieranie na nowo.
                    if sock is not None and now - last_ok > 5:
                        sock.close()
                        sock = None
                    if sock is None:
                        last_ok = now
                        sock = self._open()
                    token, packet = self.make()
                    pending[token] = time.time()
                    sock.send(packet)
                    self.error = ""
                except OSError as exc:
                    self.error = str(exc)
            wait = max(0.0, min(step, next_send - time.time()))
            if sock is None:
                time.sleep(wait)
                continue
            try:
                if not select.select([sock], [], [], wait)[0]:
                    continue
                token = self.parse(sock.recv(2048))
            except OSError as exc:
                self.error = str(exc)
                time.sleep(wait)
                continue
            got = time.time()
            sent = pending.pop(token, None) if token else None
            if sent is not None and 0 <= got - sent < REPLY_TIMEOUT_S:
                last_ok, self.ever_ok = got, True
                with self.lock:
                    bucket = self.seconds.get(int(sent))
                    if bucket:
                        bucket[1].append((got - sent) * 1000)
        if sock is not None:
            sock.close()

    def take(self, second: int) -> tuple[float | None, float | None]:
        """(ułamek strat, mediana RTT) i sprzątnięcie starych sekund."""
        with self.lock:
            sent, rtts = self.seconds.get(second, [0, []])
            for old in [s for s in self.seconds if s <= second]:
                del self.seconds[old]
        if not self.ever_ok or not sent:
            return None, None  # cel nigdy nie odpowiedział: brak pomiaru, nie strata
        return max(0.0, 1 - len(rtts) / sent), statistics.median(rtts) if rtts else None


# ---------------------------------------------------------------- strumień

def tls_context() -> ssl.SSLContext:
    ctx = ssl.create_default_context()
    if not ctx.cert_store_stats()["x509_ca"] and os.path.exists("/etc/ssl/cert.pem"):
        ctx.load_verify_locations("/etc/ssl/cert.pem")  # Python z python.org na macOS
    return ctx


class SourceRefused(Exception):
    """Serwer odmówił (limit, błąd HTTP). To nie jest problem łącza."""


class Stream(threading.Thread):
    """Co sekundę pobiera sekundę „filmu” tym samym połączeniem i mierzy, czy zdążyła."""

    def __init__(self, urls: list[str], kbps: int, stop: threading.Event):
        super().__init__(daemon=True)
        self.stop = stop
        self.urls, self.size = urls, kbps * 125
        self.lock = threading.Lock()
        self.done: deque[tuple[float, float]] = deque(maxlen=120)
        self.current: float | None = None
        self.ever_ok = False
        self.note = ""
        self.tls = tls_context()

    def _connect(self, url: str) -> http.client.HTTPConnection:
        parts = urlsplit(url)
        if parts.scheme == "https":
            return http.client.HTTPSConnection(parts.netloc, timeout=5, context=self.tls)
        return http.client.HTTPConnection(parts.netloc, timeout=5)

    def _fetch(self, conn: http.client.HTTPConnection, url: str) -> None:
        parts = urlsplit(url.replace("{n}", str(self.size)))
        headers = {"User-Agent": "streamwatch", "Accept-Encoding": "identity"}
        if "{n}" not in url:
            headers["Range"] = f"bytes=0-{self.size - 1}"
        conn.request("GET", (parts.path or "/") + ("?" + parts.query if parts.query else ""), headers=headers)
        resp = conn.getresponse()
        if resp.status != (200 if "{n}" in url else 206):
            raise SourceRefused(f"{parts.hostname}: HTTP {resp.status}")
        if len(resp.read()) < self.size:
            raise SourceRefused(f"{parts.hostname}: plik krótszy niż {self.size} B")

    def run(self) -> None:
        index = failures = 0
        blocked = [0.0] * len(self.urls)
        conn: http.client.HTTPConnection | None = None
        while not self.stop.is_set():
            began = time.time()
            with self.lock:
                self.current = began
            while not self.stop.is_set():  # ten sam segment aż do skutku, z ponownym łączeniem włącznie
                url = self.urls[index]
                try:
                    conn = conn or self._connect(url)
                    self._fetch(conn, url)
                    failures = 0
                    self.ever_ok = True
                    with self.lock:
                        self.done.append((began, time.time()))
                        self.current = None
                    break
                except SourceRefused as exc:
                    self.note = str(exc)
                    blocked[index] = time.time() + 600
                    with self.lock:
                        self.current = None  # odmowa serwera nie jest zacięciem
                except (OSError, http.client.HTTPException) as exc:
                    self.note = f"{type(exc).__name__}: {exc}"
                    failures += 1
                if conn:
                    conn.close()
                    conn = None
                if blocked[index] > time.time() or failures >= 3:
                    failures = 0
                    index = (index + 1) % len(self.urls)
                if self.current is None:
                    self.stop.wait(1 if blocked[index] <= time.time() else 30)
                    break
                self.stop.wait(0.2)
            self.stop.wait(max(0.0, began + SEGMENT_S - time.time()))
        if conn:
            conn.close()

    def take(self, second: int, not_before: float) -> float | None:
        """Najdłuższy segment (ms) obejmujący tę sekundę, także jeszcze niedokończony."""
        now = time.time()
        with self.lock:
            spans = list(self.done)
            if self.current is not None and self.ever_ok and now - self.current > SEGMENT_S:
                spans.append((self.current, now))
        hits = [b - a for a, b in spans if a >= not_before and a < second + 1 and b >= second]
        return max(hits) * 1000 if hits else None


# ---------------------------------------------------------------- ocena

class Judge:
    """Ocena sekund i sklejanie złych sekund w zdarzenia. Bez sieci i bez zegara."""

    def __init__(self) -> None:
        self.base = {k: deque(maxlen=600) for k in ("router", "udp1", "udp2")}
        self.event: dict | None = None
        self.good = 0

    def _bad(self, key: str, loss: float | None, rtt: float | None) -> bool | None:
        if loss is None:
            return None
        base = self.base[key]
        jump = rtt is not None and len(base) >= 20 and rtt > statistics.median(base) + RTT_JUMP_MS
        if rtt is not None:
            base.append(rtt)
        return loss >= LOSS_BAD or jump

    def cause(self, m: dict) -> str:
        router = self._bad("router", *m["router"])
        udp = [b for b in (self._bad(k, *m[k]) for k in ("udp1", "udp2")) if b is not None]
        late = m["stream"] is not None and m["stream"] > SEGMENT_S * 1000
        internet = bool(udp) and all(udp)  # jeden cel to kłopot tego celu, nie łącza
        if not internet and not late:
            return ""  # sam router wolno odpowiadający na ping nikomu nie szkodzi
        if router:
            return LAN
        if internet:
            return UNKNOWN if router is None else WAN
        return TCP

    def feed(self, second: int, m: dict, own_test: bool = False) -> tuple[str, dict | None]:
        """Zwraca (przyczyna tej sekundy, zakończone zdarzenie albo None).

        `own_test`: łącze zapychał właśnie własny test prędkości; takie zdarzenie jest oznaczane.
        """
        cause = self.cause(m)
        if cause:
            if self.event is None:
                self.event = {"type": "event", "start": second, "causes": {}, "own_test": False, "stream_ms": 0.0,
                              "udp_loss": None, "udp_ms": None, "router_loss": None, "router_ms": None}
            e = self.event
            e["end"] = second + 1
            e["own_test"] = e["own_test"] or own_test
            e["causes"][cause] = e["causes"].get(cause, 0) + 1
            e["stream_ms"] = max(e["stream_ms"], m["stream"] or 0)
            for name, keys in (("udp", ("udp1", "udp2")), ("router", ("router",))):
                for k in keys:
                    for field, value in zip(("_loss", "_ms"), m[k]):
                        if value is not None:
                            e[name + field] = max(e[name + field] or 0.0, value)
            self.good = 0
            return cause, None
        self.good += 1
        return "", self.close() if self.event and self.good >= CLOSE_AFTER_S else None

    def close(self) -> dict | None:
        e, self.event = self.event, None
        if e:
            # Strumień dogania po każdej awarii, więc „tylko strumień” wygrywa, gdy nic innego nie było.
            named = {c: n for c, n in e["causes"].items() if c != TCP} or e["causes"]
            e["cause"] = max(named, key=named.get)
        return e


# ---------------------------------------------------------------- zapis i raport

def hms(epoch: float) -> str:
    return datetime.fromtimestamp(epoch).strftime("%Y-%m-%d %H:%M:%S")


def describe(e: dict) -> str:
    def part(name: str) -> str:
        loss, rtt = e[name + "_loss"], e[name + "_ms"]
        if loss is None:
            return "niemierzony"
        return f"strata {loss:.0%}" + (f", {rtt:.0f} ms" if rtt is not None else "")
    return (f"{hms(e['start'])}  {e['end'] - e['start']:>3} s  {e['cause']:<17}"
            f" segment {e['stream_ms'] / 1000:.1f} s | UDP {part('udp')} | router {part('router')}"
            + ("  [własny test prędkości]" if e.get("own_test") else ""))


class Tally:
    """Podsumowanie odcinka pomiaru, żeby raport nie musiał czytać każdej sekundy."""

    def __init__(self, start: int):
        self.data: dict = {"type": "tally", "start": start, "end": start, "seconds": 0, "bad": 0, "late": 0,
                           "loss": {"router": [0.0, 0], "udp1": [0.0, 0], "udp2": [0.0, 0]}, "leaky_minutes": []}
        self.minute = -1
        self.current: dict[str, list[float]] = {"udp1": [], "udp2": []}

    def add(self, second: int, m: dict, cause: str, own_test: bool) -> None:
        if second // 60 != self.minute:
            self.flush_minute()
            self.minute = second // 60
        d = self.data
        d["end"] = second + 1
        d["seconds"] += 1
        if own_test:
            return  # własny test prędkości nie może psuć statystyk łącza
        d["bad"] += bool(cause)
        d["late"] += (m["stream"] or 0) > SEGMENT_S * 1000
        for key, total in d["loss"].items():
            if m[key][0] is not None:
                total[0] += m[key][0]
                total[1] += 1
                if key in self.current:
                    self.current[key].append(m[key][0])

    def flush_minute(self) -> None:
        if all(len(v) >= 30 and statistics.mean(v) >= 0.02 for v in self.current.values()):
            self.data["leaky_minutes"].append(self.minute * 60)
        for v in self.current.values():
            v.clear()


def summarize(notes: list[dict]) -> dict:
    """Wspólne liczby dla raportu tekstowego i panelu."""
    tallies = [n for n in notes if n["type"] == "tally"]
    events = [n for n in notes if n["type"] == "event"]
    counts: dict[str, int] = {}
    for e in events:
        if not e.get("own_test"):
            counts[e["cause"]] = counts.get(e["cause"], 0) + 1
    loss = {}
    for key in ("router", "udp1", "udp2"):
        total = sum(t["loss"][key][0] for t in tallies)
        n = sum(t["loss"][key][1] for t in tallies)
        loss[key] = total / n if n else None
    return {
        "seconds": sum(t["seconds"] for t in tallies),
        "bad": sum(t["bad"] for t in tallies),
        "late": sum(t["late"] for t in tallies),
        "loss": loss,
        "leaky_minutes": [x for t in tallies for x in t["leaky_minutes"]],
        "counts": counts,
        "own_test_events": sum(bool(e.get("own_test")) for e in events),
        "events": events,
    }


class Log:
    def __init__(self, directory: Path, flush_s: float = 0):
        self.dir, self.flush_s, self.flushed = directory, flush_s, time.time()
        directory.mkdir(parents=True, exist_ok=True)
        self.day, self.file, self.writer = "", None, None

    def close(self) -> None:
        if self.file:
            self.file.close()

    def row(self, second: int, m: dict, cause: str) -> None:
        day = hms(second)[:10]
        if day != self.day:
            self.close()
            path = self.dir / f"sekundy-{day}.csv"
            new = not path.exists()
            self.file = open(path, "a", newline="", encoding="utf-8")
            self.writer, self.day = csv.writer(self.file), day
            if new:
                self.writer.writerow(FIELDS)
            for old in self.dir.glob("sekundy-*.csv"):
                if old.stat().st_mtime < time.time() - KEEP_DAYS * 86400:
                    old.unlink()
            self._prune_notes()

        def num(v, digits):
            return "" if v is None else round(v, digits)
        cells = [c for k in ("router", "udp1", "udp2") for c in (num(m[k][0], 2), num(m[k][1], 1))]
        self.writer.writerow([hms(second), *cells, num(m["stream"], 0), cause])
        if time.time() - self.flushed >= self.flush_s:  # na NAS-ie rzadziej, żeby nie budzić dysku co sekundę
            self.file.flush()
            self.flushed = time.time()

    def _prune_notes(self) -> None:
        notes, limit = load_notes(self.dir), time.time() - KEEP_NOTES_DAYS * 86400
        keep = [n for n in notes if n["start"] >= limit]
        if len(keep) < len(notes):
            temp = self.dir / "zdarzenia.tmp"
            temp.write_text("".join(json.dumps(n, ensure_ascii=False) + "\n" for n in keep), encoding="utf-8")
            os.replace(temp, self.dir / "zdarzenia.jsonl")

    def note(self, entry: dict) -> None:
        with open(self.dir / "zdarzenia.jsonl", "a", encoding="utf-8") as f:
            f.write(json.dumps(entry, ensure_ascii=False) + "\n")


def load_notes(directory: Path) -> list[dict]:
    path = directory / "zdarzenia.jsonl"
    if not path.exists():
        return []
    out = []
    for line in path.read_text(encoding="utf-8").splitlines():
        try:
            out.append(json.loads(line))
        except ValueError:
            pass  # wiersz urwany przy nagłym wyłączeniu
    return out


class NotesIndex:
    """Czasy wszystkich notatek w pamięci, żeby zapytanie o dobę nie parsowało 90 dni JSON-a.

    Plik tylko rośnie, więc czytany jest sam dopisany ogon. Po `_prune_notes` (nowy plik pod tą
    samą nazwą) indeks powstaje od zera. Treść zostaje surowa: słowniki 90 dni zajęłyby na NAS-ie
    kilka razy więcej pamięci niż wiersze.
    """

    def __init__(self, path: Path):
        self.path, self.lock = path, threading.Lock()
        self.inode, self.offset = -1, 0
        self.rows: list[tuple[float, float, bytes]] = []

    def _sync(self) -> None:
        try:
            f = open(self.path, "rb")
        except FileNotFoundError:
            self.inode, self.offset, self.rows = -1, 0, []
            return
        with f:
            stat = os.fstat(f.fileno())
            if stat.st_ino != self.inode or stat.st_size < self.offset:
                self.inode, self.offset, self.rows = stat.st_ino, 0, []
            if stat.st_size == self.offset:
                return
            f.seek(self.offset)
            data = f.read()
        data = data[:data.rfind(b"\n") + 1]  # wiersz w trakcie zapisu poczeka na resztę
        self.offset += len(data)
        for line in data.splitlines():
            try:
                note = json.loads(line)
                self.rows.append((note["start"], note.get("end", note["start"]), line))
            except (ValueError, KeyError, TypeError, AttributeError):
                pass  # wiersz urwany przy nagłym wyłączeniu

    def between(self, start: float, end: float) -> list[dict]:
        with self.lock:
            self._sync()
            found = [line for a, b, line in self.rows if b >= start and a <= end]
        return [json.loads(line) for line in found]


_notes: dict[Path, NotesIndex] = {}


def notes_between(directory: Path, start: float, end: float) -> list[dict]:
    path = directory / "zdarzenia.jsonl"
    return _notes.setdefault(path, NotesIndex(path)).between(start, end)


def report(dirs: list[Path], hours: float) -> str:
    now = time.time()
    notes = {d: notes_between(d, now - hours * 3600, now) for d in dirs}
    out = []
    for d in dirs:
        s = summarize(notes[d])
        out.append(f"\n=== {d} — ostatnie {hours:g} h ===")
        if s["seconds"]:
            out.append(f"Zmierzono {s['seconds'] / 3600:.1f} h; złe sekundy: {s['bad']}, "
                       f"w tym spóźniony strumień: {s['late']}")
            out.append("Średnia strata: " + ", ".join(
                f"{k} {v:.2%}" if v is not None else f"{k} niemierzony" for k, v in s["loss"].items()))
        else:
            out.append(f"Brak podsumowań (pierwsze po {TALLY_S // 60} minutach pomiaru).")
        if s["leaky_minutes"]:
            out.append(f"Minuty ze stałą stratą ≥ 2% do obu celów: {len(s['leaky_minutes'])} (np. "
                       + ", ".join(hms(x)[:16] for x in s["leaky_minutes"][:5])
                       + "). Gry to czują, nawet gdy nie ma zdarzeń.")
        out.append(f"Zdarzenia: {sum(s['counts'].values())}")
        out += [f"  {n} × {c}: {CAUSES[c]}" for c, n in sorted(s["counts"].items(), key=lambda x: -x[1])]
        for e in s["events"][-60:]:
            seen = ""
            if len(dirs) > 1:
                also = [o.name for o in dirs if o != d and any(
                    x["type"] == "event" and x["start"] <= e["end"] + 2 and x["end"] >= e["start"] - 2
                    for x in notes[o])]
                seen = "  | też: " + ", ".join(also) if also else "  | tylko tutaj"
            out.append("  " + describe(e) + seen)
        for n in notes[d]:
            if n["type"] == "mark":
                e = event_near(n["start"], s["events"])
                out.append(f"  {hms(n['start'])}  TWOJE ZGŁOSZENIE: " + (
                    f"pokrywa się ze zdarzeniem ({e['cause']})" if e else "pomiar nic nie widział w ciągu minuty przed"))
    return "\n".join(out).lstrip("\n")


def event_near(mark: float, events: list[dict]) -> dict | None:
    """Zdarzenie pasujące do zgłoszenia; człowiek reaguje z opóźnieniem, stąd minuta wstecz."""
    near = [e for e in events if e["start"] <= mark + 10 and e["end"] >= mark - 60]
    return near[-1] if near else None


# ---------------------------------------------------------------- uruchomienie

def default_router() -> str | None:
    try:
        if sys.platform == "darwin":
            text = subprocess.run(["route", "-n", "get", "default"], capture_output=True, text=True, timeout=5).stdout
            match = re.search(r"gateway: ([\d.]+)", text)
            return match.group(1) if match else None
        for line in Path("/proc/net/route").read_text().splitlines()[1:]:
            cols = line.split()
            if cols[1] == "00000000" and int(cols[3], 16) & 2:
                return socket.inet_ntoa(struct.pack("<I", int(cols[2], 16)))
    except (OSError, subprocess.SubprocessError, IndexError, ValueError):
        pass
    return None


class Watcher:
    """Pętla pomiaru: `run()` blokuje do `stop`. Używana z terminala i przez aplikację na NAS-ie."""

    def __init__(self, directory: Path, router: str | None, kbps: int, urls: list[str] | None = None,
                 say: Callable[[str], None] = print, live: Callable[[str], None] | None = None,
                 busy: Callable[[], bool] = lambda: False, flush_s: float = 0):
        self.stop = threading.Event()
        self.log, self.judge = Log(directory, flush_s), Judge()
        self.router, self.kbps, self.say, self.live, self.busy = router, kbps, say, live, busy
        self.stream = Stream(urls or SOURCES, kbps, self.stop)
        self.echoes = {name: Echo(name, host, port, 10, self.stop) for name, host, port in STUN}
        if router:
            self.echoes["router"] = Echo("router", router, None, 5, self.stop)
        self.tally = Tally(int(time.time()))
        self.last: dict | None = None  # ostatnia oceniona sekunda, dla panelu
        self.warnings: list[str] = []

    def _finish(self, e: dict | None) -> None:
        if e:
            self.log.note(e)
            self.say("ZACIĘCIE  " + describe(e))

    def _save_tally(self, start: int) -> None:
        self.tally.flush_minute()
        if self.tally.data["seconds"]:
            self.log.note(self.tally.data)
        self.tally = Tally(start)

    def _warnings(self) -> list[str]:
        out = [f"{e.label} ({e.host}) nie odpowiada i nie jest liczony {e.error}".strip()
               for e in self.echoes.values() if not e.ever_ok]
        if not self.stream.ever_ok:
            out.append(f"strumień nie ruszył: {self.stream.note}")
        return out

    def run(self) -> None:
        for worker in (self.stream, *self.echoes.values()):
            worker.start()
        try:
            self._loop()
        finally:
            self.stop.set()
            self._finish(self.judge.close())
            self._save_tally(int(time.time()))
            self.log.close()

    def _loop(self) -> None:
        second = int(time.time())
        resumed, ready_from, checked = float(second), second + 3, second + 15
        source_note, last_loop, busy_until = "", time.time(), 0.0
        while not self.stop.wait(max(0.05, second + 1 + SETTLE_S - time.time())):
            now = time.time()
            if self.busy():
                busy_until = now + SETTLE_S + 2  # kolejka w routerze opróżnia się chwilę po teście
            if abs(now - last_loop) > GAP_S:
                self._finish(self.judge.close())
                self.log.note({"type": "gap", "start": last_loop, "end": now})
                self.say(f"PRZERWA {hms(last_loop)} – {hms(now)}: uśpienie, to nie awaria")
                second, resumed, ready_from = int(now), now, int(now) + GRACE_S
                last_loop = now
                self._save_tally(second)
                continue
            last_loop = now
            m: dict = {k: self.echoes[k].take(second) if k in self.echoes else (None, None)
                       for k in ("router", "udp1", "udp2")}
            m["stream"] = self.stream.take(second, resumed)
            if second >= ready_from:
                own_test = now < busy_until
                cause, ended = self.judge.feed(second, m, own_test)
                self.log.row(second, m, cause)
                self.tally.add(second, m, cause, own_test)
                self.last = {"second": second, "cause": cause, **m}
                self._finish(ended)
                if self.live:
                    self.live(self._line(second, m, cause))
                if second - self.tally.data["start"] >= TALLY_S:
                    self._save_tally(second + 1)
            if self.stream.note != source_note:
                source_note = self.stream.note
                self.say(f"Strumień: {source_note}")
            if second >= checked:
                checked = second + 60
                warnings = self._warnings()
                for text in warnings:
                    if text not in self.warnings:
                        self.say("UWAGA: " + text)
                self.warnings = warnings
            second += 1

    @staticmethod
    def _line(second: int, m: dict, cause: str) -> str:
        def cell(k: str) -> str:
            loss, rtt = m[k]
            return "–" if loss is None else f"{rtt:.0f} ms" if rtt is not None else "STRATA"
        seg = "–" if m["stream"] is None else f"{m['stream']:.0f} ms"
        return (f"{hms(second)[11:]}  segment {seg}  UDP {cell('udp1')} / {cell('udp2')}"
                f"  router {cell('router')}  {cause and '<< ' + cause}")


def watch(args: argparse.Namespace) -> None:
    router = args.router or default_router()
    tty = sys.stdout.isatty()

    def say(text: str) -> None:
        print(("\r\033[K" if tty else "") + text, flush=True)

    watcher = Watcher(args.dir, router, args.kbps, args.url, say,
                      live=(lambda text: print("\r\033[K" + text, end="", flush=True)) if tty else None)
    say(f"streamwatch: strumień {args.kbps} kb/s (ok. {args.kbps * 0.0108:.1f} GB na dobę), router: "
        f"{router or 'nieznany, podaj --router'}, zapis: {args.dir}")
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    if sys.stdin and sys.stdin.isatty():
        say("Enter = „teraz mi się zacięło”, Ctrl+C = koniec")

        def marks() -> None:
            for _ in sys.stdin:
                now = time.time()
                watcher.log.note({"type": "mark", "start": now})
                say(f"ZGŁOSZENIE {hms(now)}")
        threading.Thread(target=marks, daemon=True).start()
    try:
        watcher.run()
    except (KeyboardInterrupt, SystemExit):
        say("Koniec. Podsumowanie: to samo polecenie z --report")


def main() -> None:
    p = argparse.ArgumentParser(description="Ciągły strumień bez bufora i pakiety jak w grze: łapie krótkie zacięcia.")
    p.add_argument("--dir", type=Path, default=Path.home() / "streamwatch", help="katalog zapisu")
    p.add_argument("--router", help="adres routera, gdy wykrywanie się myli")
    p.add_argument("--kbps", type=int, default=400, help="przepływność strumienia (domyślnie 400, jak 240p)")
    p.add_argument("--url", action="append", help="własne źródło; {n} = liczba bajtów, bez {n} używany jest Range")
    p.add_argument("--report", nargs="*", type=Path, metavar="KATALOG",
                   help="podsumowanie; kilka katalogów = porównanie urządzeń")
    p.add_argument("--hours", type=float, default=24, help="zakres podsumowania w godzinach")
    args = p.parse_args()
    if args.kbps < 8:
        p.error("--kbps musi wynosić co najmniej 8")
    if args.report is not None:
        print(report(args.report or [args.dir], args.hours))
    else:
        watch(args)


if __name__ == "__main__":
    main()
