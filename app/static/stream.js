/**
 * Widok „Zacięcia”: lista zdarzeń ciągłego strumienia i zgłoszenia użytkownika.
 *
 * Stan na żywo rysuje `overview.js`; tutaj są dane z wybranego okresu.
 */
const StreamPanel = (() => {
  const PAGE = 20;
  let lastParams = null;
  let data = null;
  let showAll = false;
  let seq = 0;

  function el(id) {
    return document.getElementById(id);
  }

  const ms = (v) => (typeof v === "number" ? `${Math.round(v)} ms` : "–");
  const pct = (v, digits = 0) => (typeof v === "number" ? `${(v * 100).toFixed(digits)}%` : "–");

  function link(loss, rtt) {
    if (typeof loss !== "number") return "niemierzone";
    return loss > 0 ? `zgubione ${pct(loss)}` : ms(rtt);
  }

  function where(cause) {
    const span = document.createElement("span");
    span.className = "where";
    span.style.setProperty("--c", causeColor(cause));
    span.textContent = cause;
    return span;
  }

  function summaryText(d) {
    const s = d.summary;
    if (!s.seconds) return "Brak pomiarów w wybranym okresie.";
    const parts = [
      `Zmierzono ${Overview.duration(s.seconds)}.`,
      `Zgubione pakiety: do internetu ${pct(s.loss.udp1, 2)} i ${pct(s.loss.udp2, 2)} (dwa niezależne cele), do routera ${s.loss.router == null ? "niemierzone" : pct(s.loss.router, 2)}.`,
    ];
    if (s.leaky_minutes) parts.push(`Minuty ze stałą stratą od 2%: ${s.leaky_minutes}.`);
    if (s.own_test_events) parts.push(`Zacięcia w trakcie własnego testu prędkości (niewliczone): ${s.own_test_events}.`);
    return parts.join(" ");
  }

  function renderCauses(d) {
    const counts = Object.entries(d.summary.counts).sort((a, b) => b[1] - a[1]);
    const total = counts.reduce((sum, [, n]) => sum + n, 0);
    const box = el("s-causes");
    if (!total) {
      const p = document.createElement("p");
      p.textContent = d.summary.seconds ? "Nie wykryto zacięć w tym okresie." : "Ciągły pomiar nie działał w tym okresie.";
      box.replaceChildren(p);
      return;
    }
    box.replaceChildren(...counts.map(([cause, n]) => {
      const row = document.createElement("div");
      row.className = "cause";
      const name = where(cause);
      name.append(` ${n}`);
      const bar = document.createElement("span");
      bar.className = "bar";
      const fill = document.createElement("i");
      fill.style.width = `${(n / total) * 100}%`;
      fill.style.background = causeColor(cause);
      bar.append(fill);
      const why = document.createElement("span");
      why.className = "hint";
      why.textContent = d.causes[cause] || "";
      row.append(name, bar, why);
      return row;
    }));
  }

  function renderEvents() {
    const d = data;
    const tbody = el("s-events");
    tbody.innerHTML = "";
    const rows = showAll ? d.events : d.events.slice(0, PAGE);
    if (!rows.length) {
      const td = tbody.insertRow().insertCell();
      td.colSpan = 6;
      td.className = "tool-muted";
      td.textContent = "Brak zacięć w wybranym okresie.";
    }
    for (const e of rows) {
      const tr = tbody.insertRow();
      if (e.own_test) tr.className = "own";
      tr.insertCell().textContent = fmtWhen(e.started_at);
      tr.insertCell().textContent = `${e.seconds} s`;
      const cell = tr.insertCell();
      cell.append(where(e.cause), e.own_test ? " (własny test prędkości)" : "");
      cell.title = d.causes[e.cause] || "";
      for (const text of [ms(e.stream_ms), link(e.udp_loss, e.udp_ms), link(e.router_loss, e.router_ms)]) {
        tr.insertCell().textContent = text;
      }
    }
    const more = el("s-more");
    more.hidden = showAll || d.events.length <= PAGE;
    more.textContent = d.events_total > d.events.length
      ? `Pokaż ostatnie ${d.events.length} z ${d.events_total}`
      : `Pokaż wszystkie (${d.events.length})`;
  }

  function renderMarks(marks) {
    const box = el("s-marks");
    if (!marks.length) {
      const p = document.createElement("p");
      p.className = "tool-muted";
      p.textContent = "Brak zgłoszeń w wybranym okresie.";
      box.replaceChildren(p);
      return;
    }
    box.replaceChildren(...marks.map((m) => {
      const row = document.createElement("div");
      row.className = "q-annotation-item";
      const text = document.createElement("span");
      const verdict = document.createElement("small");
      verdict.textContent = markVerdict(m);
      text.append(`${fmtWhen(m.at)}, ${m.label}${m.note ? `: ${m.note}` : ""}`, document.createElement("br"), verdict);
      const del = document.createElement("button");
      del.type = "button";
      del.className = "btn-remove";
      del.textContent = "×";
      del.setAttribute("aria-label", `Usuń zgłoszenie z ${fmtWhen(m.at)}`);
      del.addEventListener("click", () => {
        if (confirm("Usunąć to zgłoszenie?")) send(`/api/quality/annotations/${m.id}`, "DELETE", null, "Zgłoszenie usunięte");
      });
      row.append(text, del);
      return row;
    }));
  }

  function render(d) {
    data = d;
    el("s-enabled").checked = d.enabled;
    if (document.activeElement !== el("s-kbps")) el("s-kbps").value = d.kbps;
    el("s-usage").textContent = `Zużycie ok. ${(d.kbps * 0.0108).toFixed(1)} GB na dobę.`;
    const warnings = [...d.warnings];
    if (d.enabled && !d.router) {
      warnings.push("Brak adresu routera. Wpisz go w Ustawieniach, w grupie Pomiary, inaczej nie da się odróżnić sieci domowej od operatora.");
    }
    el("s-warnings").textContent = warnings.join(" ");
    el("s-warnings").style.display = warnings.length ? "" : "none";
    el("s-summary").textContent = summaryText(d);
    renderCauses(d);
    renderEvents();
    renderMarks(d.marks);
  }

  async function refresh(params) {
    if (String(params) !== String(lastParams)) showAll = false;
    lastParams = params;
    const mine = ++seq;
    try {
      const d = await fetchJsonOrThrow(`/api/stream?${params || ""}`);
      if (mine !== seq) return;
      render(d);
      Overview.tickLive();
    } catch (err) {
      if (mine === seq) el("s-summary").textContent = `Nie udało się pobrać danych: ${err.message}`;
    }
  }

  async function send(url, method, body, done) {
    let ok = false;
    try {
      const resp = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (!resp.ok) throw new Error(await apiErrorText(resp));
      ok = true;
      toast(done, true);
    } catch (err) {
      toast(`Nie udało się: ${err.message}`, false);
    }
    await refreshView(true);
    return ok;
  }

  const enable = (on) =>
    send("/api/config", "PUT", { stream_enabled: on }, on ? "Ciągły pomiar włączony" : "Ciągły pomiar wyłączony");

  async function onAnnotationSubmit(ev) {
    ev.preventDefault();
    const at = el("q-annotation-at").value.trim();
    const note = el("q-annotation-note").value.trim();
    const body = { label: el("q-annotation-label").value, note: note || null };
    if (at) body.at = at;
    if (await send("/api/quality/annotations", "POST", body, "Zgłoszenie zapisane")) el("q-annotation-note").value = "";
  }

  function init() {
    el("s-enabled").addEventListener("change", (ev) => enable(ev.target.checked));
    el("s-kbps").addEventListener("change", (ev) =>
      send("/api/config", "PUT", { stream_kbps: Number(ev.target.value) }, "Przepływność zapisana"));
    el("s-mark").addEventListener("click", () =>
      send("/api/quality/annotations", "POST", { label: "zacięcie" }, "Zgłoszenie zapisane"));
    el("s-more").addEventListener("click", () => {
      showAll = true;
      renderEvents();
    });
    el("q-annotation-form").addEventListener("submit", onAnnotationSubmit);
    datePicker(el("q-annotation-at"));
  }

  if (typeof document !== "undefined") init();
  return { refresh, enable };
})();
