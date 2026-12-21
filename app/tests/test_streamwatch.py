"""`streamwatch.py` on a fake network inside localhost: short stalls must become events."""
import http.server
import socket
import tempfile
import threading
import time
import unittest
from pathlib import Path

from speedtest_app import streamwatch as sw


def m(router=(0.0, 2.0), udp1=(0.0, 20.0), udp2=(0.0, 25.0), stream=60.0):
    return {"router": router, "udp1": udp1, "udp2": udp2, "stream": stream}


LOST = (1.0, None)


class JudgeTest(unittest.TestCase):
    def test_causes(self):
        cases = [
            (m(), ""),
            (m(router=LOST), ""),                       # router ignoruje ping, reszta działa
            (m(udp1=LOST), ""),                         # kłopot jednego celu
            (m(udp1=LOST, udp2=LOST), sw.WAN),
            (m(router=LOST, udp1=LOST, udp2=LOST), sw.LAN),
            (m(router=(None, None), udp1=LOST, udp2=LOST), sw.UNKNOWN),
            (m(stream=1500.0), sw.TCP),
            (m(udp1=(None, None), udp2=(None, None)), ""),
        ]
        for sample, want in cases:
            with self.subTest(sample=sample):
                self.assertEqual(sw.Judge().cause(sample), want)

    def test_latency_jump_needs_baseline(self):
        judge = sw.Judge()
        slow = m(udp1=(0.0, 150.0), udp2=(0.0, 150.0))
        self.assertEqual(judge.cause(slow), "")
        for _ in range(60):
            judge.cause(m())
        self.assertEqual(judge.cause(slow), sw.WAN)

    def test_event_merges_and_closes(self):
        judge, ended = sw.Judge(), []
        bad = {10, 11, 13}
        for s in range(20):
            _, e = judge.feed(s, m(udp1=LOST, udp2=LOST) if s in bad else m(stream=1200.0) if s == 12 else m())
            if e:
                ended.append(e)
        self.assertEqual([(e["start"], e["end"], e["cause"]) for e in ended], [(10, 14, sw.WAN)])


class PacketTest(unittest.TestCase):
    def test_icmp(self):
        token, packet = sw.icmp_request()
        total = sum(int.from_bytes(packet[i:i + 2], "big") for i in range(0, 20, 2))
        while total >> 16:
            total = (total & 0xFFFF) + (total >> 16)
        self.assertEqual(total, 0xFFFF)
        reply = b"\x00" + packet[1:]
        self.assertEqual(sw.icmp_token(reply), token)
        self.assertEqual(sw.icmp_token(b"\x45" + bytes(19) + reply), token)
        self.assertIsNone(sw.icmp_token(packet))  # własne żądanie to nie odpowiedź


class FakeNet:
    """Serwer HTTP i dwa serwery STUN, które można „zamrozić”."""

    def __init__(self):
        self.frozen = {"http": False, "udp": False}
        net = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def do_GET(self):
                while net.frozen["http"]:
                    time.sleep(0.02)
                if self.path == "/limit":
                    self.send_response(429)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                n = int(self.path.split("=")[1])
                self.send_response(200)
                self.send_header("Content-Length", str(n))
                self.end_headers()
                self.wfile.write(bytes(n))

            def log_message(self, *_):
                pass

        self.http = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.http.serve_forever, daemon=True).start()
        self.base = f"http://127.0.0.1:{self.http.server_port}"
        self.stun = [self._stun() for _ in range(2)]

    def _stun(self):
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.bind(("127.0.0.1", 0))

        def serve():
            while True:
                data, peer = sock.recvfrom(2048)
                if not self.frozen["udp"]:
                    sock.sendto(b"\x01\x01" + data[2:], peer)
        threading.Thread(target=serve, daemon=True).start()
        return sock.getsockname()[1]


class EndToEndTest(unittest.TestCase):
    def test_short_stalls_are_caught(self):
        net, old = FakeNet(), sw.STUN
        sw.STUN = [(f"udp{i + 1}", "127.0.0.1", p) for i, p in enumerate(net.stun)]
        self.addCleanup(setattr, sw, "STUN", old)
        with tempfile.TemporaryDirectory() as tmp:
            watcher = sw.Watcher(Path(tmp), None, 400, [net.base + "/limit", net.base + "/x?bytes={n}"])
            thread = threading.Thread(target=watcher.run, daemon=True)
            thread.start()
            time.sleep(5)
            net.frozen["udp"] = True      # 1,2 s ciszy UDP
            time.sleep(1.2)
            net.frozen["udp"] = False
            time.sleep(5)
            net.frozen["http"] = True     # 2,5 s bez danych strumienia
            time.sleep(2.5)
            net.frozen["http"] = False
            time.sleep(4)
            watcher.stop.set()
            thread.join(5)
            self.assertFalse(thread.is_alive())
            s = sw.summarize(sw.load_notes(Path(tmp)))
            self.assertEqual([e["cause"] for e in s["events"]], [sw.UNKNOWN, sw.TCP], s["events"])
            self.assertGreater(s["events"][1]["stream_ms"], 1500)
            self.assertGreater(s["seconds"], 10)
            self.assertIn("Zdarzenia: 2", sw.report([Path(tmp)], 1))


class ReportTest(unittest.TestCase):
    def test_compare_and_marks(self):
        with tempfile.TemporaryDirectory() as tmp:
            now = int(time.time()) - 100
            dirs = [Path(tmp) / "mac", Path(tmp) / "nas"]
            for d, starts in zip(dirs, ([0, 50], [51])):
                log, judge = sw.Log(d), sw.Judge()
                for s in range(70):
                    sample = m(udp1=LOST, udp2=LOST) if s in starts else m()
                    cause, ended = judge.feed(now + s, sample)
                    log.row(now + s, sample, cause)
                    if ended:
                        log.note(ended)
                log.close()
            sw.Log(dirs[0]).note({"type": "mark", "start": now + 55})
            text = sw.report(dirs, 1)
            self.assertEqual(text.count("tylko tutaj"), 1)
            self.assertIn("też: nas", text)
            self.assertIn("pokrywa się ze zdarzeniem", text)


class TallyTest(unittest.TestCase):
    def test_leaky_minute_and_own_test(self):
        tally = sw.Tally(600)
        for s in range(600, 660):
            tally.add(s, m(udp1=(0.03, 20.0), udp2=(0.03, 20.0)), "", False)
        for s in range(660, 720):
            tally.add(s, m(udp1=LOST, udp2=LOST), sw.WAN, True)
        tally.flush_minute()
        self.assertEqual(tally.data["leaky_minutes"], [600])
        self.assertEqual((tally.data["seconds"], tally.data["bad"]), (120, 0))

    def test_own_test_events_are_not_counted(self):
        judge = sw.Judge()
        judge.feed(1, m(stream=2000.0), own_test=True)
        s = sw.summarize([judge.close()])
        self.assertEqual((s["counts"], s["own_test_events"]), ({}, 1))


class PruneTest(unittest.TestCase):
    def test_old_notes_go(self):
        with tempfile.TemporaryDirectory() as tmp:
            log = sw.Log(Path(tmp))
            for start in (time.time() - 100 * 86400, time.time()):
                log.note({"type": "mark", "start": start})
            log.row(int(time.time()), m(), "")
            log.close()
            self.assertEqual(len(sw.load_notes(Path(tmp))), 1)
