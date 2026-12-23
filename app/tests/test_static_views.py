"""The page as a whole: every view wired, nothing loaded from the internet, readable dates."""
from __future__ import annotations

import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest

STATIC = Path(__file__).resolve().parents[1] / "static"
INDEX_HTML = (STATIC / "index.html").read_text(encoding="utf-8")
APP_JS = (STATIC / "app.js").read_text(encoding="utf-8")
NODE = shutil.which("node")
requires_node = pytest.mark.skipif(NODE is None, reason="node is not installed on this machine")


def _node(program: str):
    result = subprocess.run([NODE, "-e", program], capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stderr
    return json.loads(result.stdout)


def test_the_panel_loads_nothing_from_the_internet():
    """The panel is opened exactly when the internet is broken."""
    loaded = re.findall(r'<(?:script|link|img)\b[^>]*?(?:src|href)="([^"]+)"', INDEX_HTML)
    assert len(loaded) >= 10
    for url in loaded:
        assert url.startswith(("/static/", "data:")), url
        if url.startswith("/static/"):
            assert (STATIC / url.removeprefix("/static/")).is_file(), url
    css = (STATIC / "styles.css").read_text(encoding="utf-8")
    assert "//" not in re.sub(r"/\*.*?\*/", "", css, flags=re.S)
    for font in re.findall(r"url\(([^)]+)\)", css):
        assert (STATIC / font).is_file(), font


@pytest.mark.parametrize("script", ["app.js", "stream.js", "overview.js"])
def test_every_looked_up_id_exists(script):
    source = (STATIC / script).read_text(encoding="utf-8")
    ids = set(re.findall(r'\b(?:el|qs)\("([^"]+)"\)', source))
    assert len(ids) > 5
    assert not sorted(i for i in ids if f'id="{i}"' not in INDEX_HTML)


def test_ids_are_unique():
    ids = re.findall(r'\bid="([^"]+)"', INDEX_HTML)
    assert len(ids) == len(set(ids))


def test_every_view_has_a_link_a_section_and_a_loader():
    links = re.findall(r'<a href="#(\w+)">', INDEX_HTML)
    sections = re.findall(r'id="view-(\w+)"', INDEX_HTML)
    loaders = re.findall(r"^  (\w+): \([^)]*\) => \[", APP_JS, re.M)
    assert links == sections == loaders and len(links) == 5


def test_every_settings_section_belongs_to_a_group_that_has_a_button():
    menu = INDEX_HTML[INDEX_HTML.index('id="settings-groups"'):INDEX_HTML.index('class="settings-sections"')]
    buttons = set(re.findall(r'data-group="(\w+)"', menu))
    sections = re.findall(r'<div class="settings-section"([^>]*)>', INDEX_HTML)
    groups = {re.search(r'data-group="(\w+)"', attrs).group(1) for attrs in sections}
    assert groups == buttons
    css = (STATIC / "styles.css").read_text(encoding="utf-8")
    assert all(f'.settings-section[data-group="{group}"]' in css for group in groups)


@requires_node
def test_dates_read_like_a_person_would_say_them():
    source = re.search(r"function fmtWhen\(.*?\n\}", APP_JS, re.S).group(0)
    now = "new Date(2026, 0, 2, 0, 5)"
    values = ["2026-01-02T00:01:02+01:00", "2026-01-01 07:02:11", "2025-12-18T20:14:03", "", None]
    assert _node(f"{source}\nconsole.log(JSON.stringify({json.dumps(values)}.map(v => fmtWhen(v, {now}))))") == [
        "dziś 0:01:02", "wczoraj 7:02:11", "18.12.2025, 20:14:03", "–", "–"]


@requires_node
def test_speed_summary_uses_the_median_and_skips_failed_tests():
    source = re.search(r"function speedSummary\(.*?\n\}", APP_JS, re.S).group(0)
    assert _node(f"{source}\nconsole.log(JSON.stringify([speedSummary([300, 0, 100, null, 290, 310]), speedSummary([])]))") == [
        {"median": 295, "min": 100, "max": 310}, None]


@requires_node
def test_ribbon_geometry():
    source = (STATIC / "overview.js").read_text(encoding="utf-8")
    result = _node(f"""{source}
const day = Overview.axisTicks(new Date(2026, 0, 5, 21, 50).getTime(), new Date(2026, 0, 6, 21, 50).getTime(), 12);
console.log(JSON.stringify({{
  bands: Overview.mergeBands([[120000, 180000], [0, 60000], [400000, 460000]]),
  inverted: Overview.invert([[10, 20], [90, 100]], 0, 100),
  step: day.step, hours: day.ticks.map(t => new Date(t).getHours()),
  durations: [5, 60, 95, 3600, 5400].map(Overview.duration),
}}))""")
    assert result["bands"] == [[0, 180000], [400000, 460000]]
    assert result["inverted"] == [[0, 10], [20, 90]]
    assert result["step"] == 2 and result["hours"] == [22, *range(0, 22, 2)]
    # the same wording as overview.duration on the server
    assert result["durations"] == ["5 s", "1 min", "1 min 35 s", "1 h", "1 h 30 min"]


def test_every_view_request_can_be_aborted():
    """Leaving a view or period aborts its requests; the server stops on that signal."""
    static = Path(__file__).resolve().parents[1] / "static"
    source = "\n".join(p.read_text(encoding="utf-8") for p in static.glob("*.js"))
    urls = ("overview?", "stream?", "speed?", "outages?", "blocked-periods?", "report/quality?",
            "quality/stats?", "quality/timeline?", "quality/incidents?", "quality/compare?")
    for url in urls:
        calls = re.findall(rf"[fF]etch\w*\(\s*`/api/{re.escape(url)}[^;]*", source)
        assert calls, url
        assert all("signal" in call for call in calls), calls
