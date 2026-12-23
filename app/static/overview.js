/**
 * Widok „Przegląd”: wniosek, droga pakietów na żywo, przebieg w czasie i pora dnia.
 *
 * Wnioski układa serwer (`/api/overview`), tutaj są tylko rysowane. `tickLive` obsługuje też
 * linię stanu w widoku Zacięcia, żeby oba miejsca mówiły to samo.
 */
const Overview = (() => {
  const LIVE_MS = 5000;
  const ACTIONS = {
    enable_stream: "Włącz ciągły pomiar",
    set_router: "Podaj adres routera",
    report: "Otwórz raport",
  };
  let last = null;
  let action = "";
  let ticking = false;
  let lastCause = "";

  function el(id) {
    return document.getElementById(id);
  }

  function node(tag, text, cls) {
    const n = document.createElement(tag);
    if (text != null) n.textContent = text;
    if (cls) n.className = cls;
    return n;
  }

  /** 75 -> „1 min 15 s”; ta sama postać co w zdaniach z serwera. */
  function duration(seconds) {
    const s = Math.round(seconds || 0);
    if (s < 60) return `${s} s`;
    if (s < 3600) return s % 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s / 60} min`;
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return m ? `${h} h ${m} min` : `${h} h`;
  }

  /** Sąsiadujące minuty pomiaru łączone w jeden pas; przerwa do 90 s to wciąż ciągłość. */
  function mergeBands(bands, slackMs = 90000) {
    const out = [];
    for (const [from, to] of [...bands].sort((a, b) => a[0] - b[0])) {
      const prev = out[out.length - 1];
      if (prev && from - prev[1] <= slackMs) prev[1] = Math.max(prev[1], to);
      else out.push([from, to]);
    }
    return out;
  }

  /** Odcinki zakresu bez luk. */
  function invert(gaps, from, to) {
    const out = [];
    let at = from;
    for (const [a, b] of [...gaps].sort((x, y) => x[0] - y[0])) {
      if (a > at) out.push([at, Math.min(a, to)]);
      at = Math.max(at, b);
    }
    if (at < to) out.push([at, to]);
    return out;
  }

  /** Równe chwile na osi, w czasie lokalnym: pełne godziny albo północe. */
  function axisTicks(from, to, max) {
    const span = (to - from) / 3600e3;
    const step = [1 / 12, 1 / 6, 1 / 4, 0.5, 1, 2, 3, 4, 6, 12, 24, 48, 120, 240].find((h) => span / h <= max) || 720;
    const ticks = [];
    const day = new Date(from);
    day.setHours(0, 0, 0, 0);
    for (let i = 0; i < 2000; i += 1) {
      // dni liczone kalendarzem, nie po 24 h: zmiana czasu nie przesuwa osi
      const t = step >= 24
        ? new Date(day.getFullYear(), day.getMonth(), day.getDate() + (i * step) / 24).getTime()
        : day.getTime() + i * step * 3600e3;
      if (t > to) break;
      if (t >= from) ticks.push(t);
    }
    return { step, ticks };
  }

  // --- wniosek i fakty ---------------------------------------------------

  function renderVerdict(v) {
    el("o-verdict").dataset.tone = v.tone;
    el("o-title").textContent = v.title;
    el("o-detail").textContent = v.detail;
    el("o-step").textContent = v.step;
    el("o-more").hidden = !v.step;
    action = v.action;
    el("o-action").hidden = !ACTIONS[action];
    el("o-action").textContent = ACTIONS[action] || "";
  }

  function renderFacts({ facts: f }) {
    const measured = f.measured_seconds > 0;
    const rows = [
      ["zaciecia", "Zacięcia", measured ? String(f.stalls) : "–", measured ? `Zmierzono ${duration(f.measured_seconds)}` : "Nie mierzono"],
      ["zaciecia", "Czas zacięć", measured ? duration(f.stalled_seconds) : "–", ""],
      ["predkosc", "Awarie", String(f.outages), f.outages ? `Razem ${duration(f.downtime_seconds)}` : ""],
      ["predkosc", "Prędkość", f.speed_median == null ? "–" : `${f.speed_median.toFixed(0)} Mb/s`,
        f.speed_min == null ? "Brak testów" : `Mediana pobierania, najniższa ${f.speed_min.toFixed(0)} Mb/s`],
    ];
    el("o-facts").replaceChildren(...rows.map(([view, label, value, title]) => {
      const div = node("div");
      div.title = title;
      const dt = node("dt");
      const a = node("a", label);
      a.href = `#${view}`;
      dt.append(a);
      div.append(dt, node("dd", value));
      return div;
    }));
  }

  // --- przebieg ----------------------------------------------------------

  const SVG = "http://www.w3.org/2000/svg";

  function svg(tag, attrs, title) {
    const n = document.createElementNS(SVG, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    if (title) {
      const t = document.createElementNS(SVG, "title");
      t.textContent = title;
      n.append(t);
    }
    return n;
  }

  function renderRibbon() {
    const box = el("o-ribbon");
    if (!last || !box.offsetWidth) return;
    const r = last.ribbon;
    const from = Date.parse(last.range.from);
    const to = Date.parse(last.range.to);
    const width = Math.max(200, box.clientWidth);
    const x = (t) => ((Math.min(to, Math.max(from, t)) - from) / (to - from)) * width;
    box.replaceChildren();

    const row = (label, height, cls) => {
      const s = svg("svg", { viewBox: `0 0 ${width} ${height}`, class: cls, role: "img", "aria-label": label });
      box.append(s);
      return s;
    };
    const H = 48;
    const mark = (s, a, b, min, fill, title) =>
      s.append(svg("rect", { x: x(a), y: 0, width: Math.max(min, x(b) - x(a)), height: H, fill }, title));

    // Jeden pas zamiast osobnego na każdą metodę: jasny = ciągły pomiar, ciemny = sam ping.
    const track = row("Zacięcia w czasie", H, "track");
    const pinged = invert(r.ping_gaps.map((g) => [Date.parse(g.from), Date.parse(g.to)]), from, to);
    const streamed = mergeBands(r.stream.map(([a, b]) => [Date.parse(a), Date.parse(b)]));
    for (const [a, b] of pinged) mark(track, a, b, 1, "#1c3341", "Mierzył tylko ping");
    for (const [a, b] of streamed) mark(track, a, b, 1, "#25505a");
    for (const i of r.incidents) {
      const [a, b] = [Date.parse(i.from), Date.parse(i.to)];
      mark(track, a, b, 3, "#d5dde0",
        `${i.kind === "outage" ? "Awaria" : "Pogorszenie"} w pomiarze ping: ${fmtWhen(i.from)}, ${duration((b - a) / 1000)}`);
    }
    for (const e of r.stalls) {
      const at = Date.parse(e.from);
      mark(track, at, at + e.seconds * 1000, 2, causeColor(e.cause), `${fmtWhen(e.from)}, ${duration(e.seconds)}, ${e.cause}`);
    }

    if (r.marks.length) {
      const marks = row("Twoje zgłoszenia", 16, "marks");
      for (const m of r.marks) {
        marks.append(svg("circle", { cx: Math.min(width - 6, Math.max(6, x(Date.parse(m.at)))), cy: 8, r: 5, fill: "#6fb7e9" },
          `${fmtWhen(m.at)}, „${m.label}”: ${markVerdict(m)}`));
      }
    }

    const axis = row("Godziny", 20, "axis");
    const { step, ticks } = axisTicks(from, to, Math.max(3, Math.floor(width / 85)));
    for (const t of ticks) {
      const px = x(t);
      if (px < 18 || px > width - 18) continue;
      const d = new Date(t);
      const two = (n) => String(n).padStart(2, "0");
      const midnight = !d.getHours() && !d.getMinutes();
      const text = svg("text", { x: px, y: 14, "text-anchor": "middle" });
      text.textContent = step >= 24 || midnight ? `${d.getDate()}.${two(d.getMonth() + 1)}` : `${d.getHours()}:${two(d.getMinutes())}`;
      axis.append(text);
    }

    // Legenda tylko z tym, co naprawdę widać na pasie.
    const legend = [...new Set(r.stalls.map((e) => e.cause))].map((cause) => [causeColor(cause), cause]);
    if (r.incidents.length) legend.push(["#d5dde0", "problem w ping"]);
    if (r.marks.length) legend.push(["#6fb7e9", "Twoje zgłoszenie"]);
    el("o-legend").replaceChildren(...legend.map(([color, text]) => {
      const li = node("li");
      const i = node("i");
      i.style.background = color;
      li.append(i, text);
      return li;
    }));
  }

  function renderHours(hours) {
    const box = el("o-hours");
    const max = Math.max(...hours.map((h) => h.stalled_per_hour || 0));
    // bez zacięć albo z godziny czy dwóch pomiaru nie ma czego porównywać
    el("o-hours-block").hidden = !max || hours.filter((h) => h.stalled_per_hour != null).length < 6;
    box.replaceChildren(...hours.map((h) => {
      const div = node("div");
      const v = h.stalled_per_hour;
      if (v == null) div.dataset.none = "";
      else if (v > 0) div.dataset.on = "";
      div.title = `${h.hour}:00–${(h.hour + 1) % 24}:00: ` +
        (v == null ? "za mało pomiarów" : `zacięć ${h.stalls}, ${v.toFixed(1)} s na godzinę (zmierzono ${duration(h.measured_seconds)})`);
      const bar = node("b");
      if (v > 0) bar.style.height = `${Math.max(3, (v / max) * 100)}px`;
      div.append(bar, node("span", h.hour % 3 === 0 ? `${h.hour}` : ""));
      return div;
    }));
  }

  // --- na żywo -----------------------------------------------------------

  const ms = (v) => (typeof v === "number" ? (v < 10 ? `${v.toFixed(1)} ms` : `${Math.round(v)} ms`) : "");

  function renderPath(d) {
    const points = [["Ten serwer", { state: "ok", ms: null }], ["Router", d.router], ["Internet", d.internet]];
    if (d.source === "stream") points.push(["Strumień", d.stream]);
    el("o-path").replaceChildren(...points.map(([name, p], i) => {
      const li = node("li");
      li.dataset.state = d.source === "none" ? "unknown" : p.state;
      const state = { ok: ms(p.ms), bad: "przerwa", unknown: "niemierzony" }[li.dataset.state];
      li.append(node("i"), name, node("small", i ? state : ""));
      return li;
    }));
  }

  function renderLine(d) {
    const line = el("s-live");
    const on = el("s-enabled").checked;
    line.dataset.state = d.source !== "stream" ? "" : d.cause ? "bad" : "ok";
    if (d.source !== "stream") {
      line.textContent = on ? "Uruchamianie pomiaru…" : "Pomiar jest wyłączony. Włącz go, żeby zacząć łapać zacięcia.";
      return;
    }
    const parts = [
      `sekunda wideo pobrana w ${ms(d.stream.ms) || "–"}`,
      `internet ${ms(d.internet.ms) || "–"}`,
      `router ${ms(d.router.ms) || "niemierzony"}`,
    ];
    line.textContent = `${d.cause ? `Zacięcie teraz: ${d.cause}` : "Teraz płynnie"}. ${parts.join(", ")}.`
      .replace(/\. s/, ". S");
  }

  async function tickLive() {
    const view = currentView();
    if (ticking || document.hidden || (view !== "przeglad" && view !== "zaciecia")) return;
    ticking = true;
    try {
      const d = await fetchJsonOrThrow("/api/overview/live");
      renderPath(d);
      renderLine(d);
      // zacięcie się skończyło: jest już na liście, więc pokaż je bez czekania
      if (lastCause && !d.cause) setTimeout(() => refreshView(true), 1500);
      lastCause = d.cause;
    } catch (err) {
      console.error(err); // „Panel nie odpowiada” pokazuje już pasek u góry
    } finally {
      ticking = false;
    }
  }

  async function refresh(params, signal) {
    try {
      const d = await fetchJsonOrThrow(`/api/overview?${params}`, signal);
      last = d;
      renderVerdict(d.verdict);
      renderFacts(d);
      renderRibbon();
      renderHours(d.hours);
    } catch (err) {
      if (signal?.aborted) return;
      renderVerdict({ tone: "none", title: "Nie udało się wczytać danych", detail: err.message, step: "", action: "" });
      throw err;
    }
  }

  async function onAction() {
    if (action === "report") window.open(el("q-export-report").href, "_blank", "noopener");
    if (action === "set_router") openSettings("pomiary", "q-cfg-gateway-host");
    if (action === "enable_stream") await StreamPanel.enable(true);
  }

  function init() {
    el("o-action").addEventListener("click", onAction);
    let timer;
    window.addEventListener("resize", () => {
      clearTimeout(timer);
      timer = setTimeout(renderRibbon, 150);
    });
    setInterval(tickLive, LIVE_MS);
  }

  if (typeof document !== "undefined") init();
  return { refresh, tickLive, duration, mergeBands, invert, axisTicks };
})();
