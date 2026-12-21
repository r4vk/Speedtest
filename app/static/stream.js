/**
 * Panel „Zacięcia (ciągły strumień)”: stan na żywo, lista zdarzeń i zgłoszenie „teraz się zacięło”.
 *
 * Ładowany po `app.js`; `app.js` woła `StreamPanel.refresh(params)` razem z resztą panelu.
 */
const StreamPanel = (() => {
  let lastParams = null;

  function el(id) {
    return document.getElementById(id);
  }

  const ms = (v) => (typeof v === "number" ? `${Math.round(v)} ms` : "–");
  const pct = (v, digits = 0) => (typeof v === "number" ? `${(v * 100).toFixed(digits)}%` : "–");
  const when = (iso) => iso.replace("T", " ").slice(0, 19);

  function link(loss, rtt) {
    if (typeof loss !== "number") return "niemierzony";
    return `strata ${pct(loss)}${typeof rtt === "number" ? `, ${ms(rtt)}` : ""}`;
  }

  function flash(text, ok) {
    const node = el("s-msg");
    node.textContent = text;
    node.style.color = ok ? "rgba(34,197,94,.95)" : "rgba(239,68,68,.95)";
    setTimeout(() => {
      node.textContent = "";
    }, 5000);
  }

  function liveText(d) {
    if (!d.enabled) return "Wyłączone. Włącz przełącznikiem, żeby zacząć łapać zacięcia.";
    if (!d.running || !d.live) return "Uruchamianie…";
    const state = d.live.cause ? `ZACIĘCIE (${d.live.cause})` : "Płynnie";
    return `${state} · segment ${ms(d.live.stream_ms)} · UDP ${ms(d.live.udp1_ms)} / ${ms(d.live.udp2_ms)} · router ${ms(d.live.router_ms)}`;
  }

  function summaryText(d) {
    const s = d.summary;
    if (!s.seconds) return "Brak pomiarów w wybranym zakresie.";
    const parts = [
      `Zmierzono ${(s.seconds / 3600).toFixed(1)} h, złe sekundy: ${s.bad}`,
      `średnia strata UDP ${pct(s.loss.udp1, 2)} / ${pct(s.loss.udp2, 2)}, router ${pct(s.loss.router, 2)}`,
    ];
    for (const [cause, n] of Object.entries(s.counts)) parts.push(`${n} × ${cause}`);
    if (s.leaky_minutes) parts.push(`minuty ze stałą stratą ≥ 2%: ${s.leaky_minutes}`);
    if (s.own_test_events) parts.push(`w trakcie własnego testu prędkości (niewliczone): ${s.own_test_events}`);
    if (d.events_total > d.events.length) parts.push(`w tabeli ostatnie ${d.events.length} z ${d.events_total}`);
    return parts.join(" · ");
  }

  function renderEvents(d) {
    const tbody = el("s-events");
    tbody.innerHTML = "";
    if (!d.events.length) {
      const td = tbody.insertRow().insertCell();
      td.colSpan = 6;
      td.className = "tool-muted";
      td.textContent = "Brak zacięć w wybranym zakresie.";
    }
    for (const e of d.events) {
      const tr = tbody.insertRow();
      if (e.own_test) tr.className = "tool-muted";
      const cells = [
        when(e.started_at),
        `${e.seconds} s`,
        e.own_test ? `${e.cause} (własny test prędkości)` : e.cause,
        ms(e.stream_ms),
        link(e.udp_loss, e.udp_ms),
        link(e.router_loss, e.router_ms),
      ];
      for (const text of cells) tr.insertCell().textContent = text;
      tr.cells[2].title = d.causes[e.cause] || "";
    }
  }

  function renderMarks(d) {
    const box = el("s-marks");
    box.innerHTML = "";
    for (const m of d.marks) {
      const p = document.createElement("p");
      p.className = "hint";
      p.textContent = `${when(m.at)} · Twoje zgłoszenie „${m.label}”: ${
        m.cause ? `pomiar też widział zacięcie (${m.cause})` : "pomiar z tego urządzenia nic nie widział w ciągu minuty przed"
      }`;
      box.appendChild(p);
    }
  }

  function render(d) {
    el("s-enabled").checked = d.enabled;
    if (document.activeElement !== el("s-kbps")) el("s-kbps").value = d.kbps;
    el("s-usage").textContent = `ok. ${(d.kbps * 0.0108).toFixed(1)} GB na dobę`;
    el("s-live").textContent = liveText(d);
    const warnings = [...d.warnings];
    if (d.enabled && !d.router) {
      warnings.push("Brak adresu routera: wpisz go w Ustawienia → Cele, inaczej nie da się odróżnić sieci domowej od operatora");
    }
    el("s-warnings").textContent = warnings.join(" · ");
    el("s-warnings").style.display = warnings.length ? "" : "none";
    el("s-summary").textContent = summaryText(d);
    renderEvents(d);
    renderMarks(d);
  }

  async function refresh(params) {
    lastParams = params;
    const q = params ? params.toString() : "";
    el("s-export").href = `/api/stream/events.csv${q ? `?${q}` : ""}`;
    try {
      const resp = await fetch(`/api/stream${q ? `?${q}` : ""}`);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      render(await resp.json());
    } catch (err) {
      el("s-live").textContent = `Nie udało się pobrać danych: ${err.message}`;
    }
  }

  async function send(url, method, body, done) {
    try {
      const resp = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      flash(done, true);
    } catch (err) {
      flash(`Nie udało się: ${err.message}`, false);
    }
    await refresh(lastParams);
  }

  function init() {
    el("s-enabled").addEventListener("change", (ev) =>
      send("/api/config", "PUT", { stream_enabled: ev.target.checked }, "Zapisano"));
    el("s-kbps").addEventListener("change", (ev) =>
      send("/api/config", "PUT", { stream_kbps: Number(ev.target.value) }, "Zapisano"));
    el("s-mark").addEventListener("click", () =>
      send("/api/quality/annotations", "POST", { label: "zacięcie" }, "Zgłoszenie zapisane"));
    // Stan na żywo częściej niż reszta panelu, ale tylko gdy ktoś patrzy.
    setInterval(() => {
      if (!document.hidden && el("s-enabled").checked) refresh(lastParams);
    }, 5000);
  }

  document.addEventListener("DOMContentLoaded", init);
  return { refresh };
})();
