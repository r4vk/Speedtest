function qs(id) { return document.getElementById(id); }

// ---------------------------------------------------------------------------
// wspólne helpery (używane też przez quality.js, devices.js, stream.js, overview.js)
// ---------------------------------------------------------------------------

//: Miejsca, w których powstają zacięcia (`streamwatch.CAUSES`), zawsze w tych samych kolorach.
const CAUSE_COLORS = {
  "za routerem": "#ff7a66",
  "Wi-Fi/LAN": "#f2b441",
  "tylko strumień": "#b79cf2",
};

function causeColor(cause) {
  return CAUSE_COLORS[cause] || "#9db2bc";
}

/**
 * Chwila z API po ludzku: „dziś 20:14:03”, „wczoraj 7:02:11”, „18.12, 20:14:03”.
 *
 * Bierze zegar zapisany w tekście (czas serwera), nie przelicza na strefę przeglądarki.
 */
function fmtWhen(iso, now = new Date()) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(:\d{2})?/.exec(iso || "");
  if (!m) return iso || "–";
  const time = `${Number(m[4])}:${m[5]}${m[6] || ""}`;
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const days = Math.round((today - Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) / 86400e3);
  if (days === 0) return `dziś ${time}`;
  if (days === 1) return `wczoraj ${time}`;
  const year = Number(m[1]) === now.getFullYear() ? "" : `.${m[1]}`;
  return `${Number(m[3])}.${m[2]}${year}, ${time}`;
}

/** Co pomiar widział w chwili zgłoszenia; „nie mierzono” to nie to samo co „nic nie było”. */
function markVerdict(mark) {
  if (mark.cause) return `pomiar też widział zacięcie (${mark.cause})`;
  if (mark.measured) return "pomiar z tego serwera nic nie widział, więc szukaj w Wi-Fi albo urządzeniu";
  return "ciągły pomiar wtedy nie działał";
}

async function fetchJsonOrThrow(url, signal) {
  const resp = await fetch(url, { signal });
  if (!resp.ok) throw new Error(await apiErrorText(resp));
  return resp.json();
}

let toastTimer;
function toast(text, ok) {
  const el = qs("s-msg");
  el.textContent = text;
  el.classList.toggle("bad", !ok);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.textContent = ""; }, 5000);
}

function datePicker(input) {
  if (typeof flatpickr !== "function" || !input) return;
  flatpickr(input, {
    enableTime: true,
    time_24hr: true,
    enableSeconds: true,
    allowInput: true,
    dateFormat: "Y-m-d H:i:S",
    locale: flatpickr.l10ns?.pl || "default",
  });
}

function setChartDefaults() {
  if (typeof Chart === "undefined") return;
  const d = Chart.defaults;
  d.font.family = getComputedStyle(document.body).fontFamily;
  d.font.size = 13;
  d.color = "#9db2bc";
  d.borderColor = "rgba(157,178,188,.14)";
  d.maintainAspectRatio = false;
  d.animation = false;
  const time = d.scales.time.time;
  time.displayFormats = {
    millisecond: "HH:mm:ss", second: "HH:mm:ss", minute: "HH:mm", hour: "HH:mm",
    day: "d.MM", week: "d.MM", month: "MM.yyyy", quarter: "MM.yyyy", year: "yyyy",
  };
  time.tooltipFormat = "d.MM.yyyy, HH:mm:ss";
}

// ---------------------------------------------------------------------------
// okres
// ---------------------------------------------------------------------------

const RANGE_HOURS = ["1", "24", "168", "720"];
let currentRange = "24"; // godziny wstecz od teraz albo "custom"

/** Parametry `from`/`to` dla API; puste znaczy ostatnie 24 h. */
function paramsFromInputs() {
  const params = new URLSearchParams();
  if (currentRange === "custom") {
    const from = qs("from").value.trim();
    const to = qs("to").value.trim();
    if (from) params.set("from", from);
    if (to) params.set("to", to);
  } else if (currentRange !== "24") {
    params.set("from", new Date(Date.now() - Number(currentRange) * 3600e3).toISOString());
  }
  return params;
}

function setRange(range, load = true) {
  const again = range === currentRange;
  currentRange = RANGE_HOURS.includes(range) || range === "custom" ? range : "24";
  for (const btn of qs("range-presets").children) {
    btn.setAttribute("aria-pressed", String(btn.dataset.range === currentRange));
  }
  qs("range-custom").hidden = currentRange !== "custom";
  // Własnego okresu nie zapamiętujemy: następnego dnia byłby myląco stary.
  if (currentRange !== "custom") localStorage.setItem("range", currentRange);
  refreshExports();
  if (!load || currentRange === "custom") return;
  // ten sam przycisk drugi raz to prośba o świeże dane
  if (again) loaded = {};
  switchView();
}

/** Otwarty koniec okresu znaczy, że dane mają nadążać za zegarem. */
function followsNow() {
  return currentRange !== "custom" || !qs("to").value.trim();
}

/** Dłuższe okresy czytają dużo surowych danych, a przez minutę i tak się nie zmieniają. */
function autoRefreshMs() {
  return currentRange === "1" || currentRange === "24" ? 60_000 : 600_000;
}

const abortable = {};

/**
 * Sygnał dla najnowszego zapytania danego rodzaju; poprzednie jest przerywane.
 *
 * Przerwanie zamyka połączenie, a serwer na ten znak porzuca także trwający SELECT.
 */
function latest(kind) {
  abortable[kind]?.abort();
  abortable[kind] = new AbortController();
  return abortable[kind].signal;
}

async function loadVersion() {
  try {
    qs("app-version").textContent = (await fetchJsonOrThrow("/api/version")).version ?? "dev";
  } catch {
    qs("app-version").textContent = "dev";
  }
}

function formatSeconds(sec) {
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h} h ${m} min`;
  if (m > 0) return `${m} min ${r} s`;
  return `${r} s`;
}

let speedChart;
let lastLoadedConfig = null;
let lastIsUp = null;
let lastSpeedTestId = null;
let lastSpeedtestRunning = null;
let cfgDirty = false;

// Schedule data
let pingSchedules = [];
let speedSchedules = [];
const DAYS = ["Pn", "Wt", "Śr", "Cz", "Pt", "So", "Nd"];

function setCfgDirty(isDirty) {
  cfgDirty = Boolean(isDirty);
  const btn = qs("cfg-save");
  if (!btn) return;
  btn.classList.toggle("btn-dirty", cfgDirty);
}

function normalizeNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function currentConfigDraft() {
  return {
    connect_target: qs("cfg-connect-target").value.trim(),
    connect_interval_seconds: normalizeNum(qs("cfg-connect-interval").value),
    speedtest_mode: selectedSpeedtestMode(),
    speedtest_url: qs("cfg-speed-url").value.trim(),
    speedtest_interval_seconds: normalizeNum(qs("cfg-speed-interval").value),
    speedtest_duration_seconds: normalizeNum(qs("cfg-speed-duration").value),
    connectivity_check_buffer_seconds: normalizeNum(qs("cfg-ping-buffer-seconds").value),
    connectivity_check_buffer_max: normalizeNum(qs("cfg-ping-buffer-max").value),
    ping_timeout_ms: normalizeNum(qs("cfg-ping-timeout-ms").value),
    ping_enabled: qs("cfg-ping-enabled").checked,
    speed_enabled: qs("cfg-speed-enabled").checked,
    ping_schedules: JSON.stringify(pingSchedules),
    speed_schedules: JSON.stringify(speedSchedules),
    telemetry_enabled: qs("cfg-telemetry-enabled").checked,
  };
}

function isDraftDifferent(draft, cfg) {
  if (!cfg) return false;
  if ((cfg.connect_target ?? "").trim() !== (draft.connect_target ?? "").trim()) return true;
  if (normalizeNum(cfg.connect_interval_seconds) !== normalizeNum(draft.connect_interval_seconds)) return true;
  if ((cfg.speedtest_mode ?? "speedtest.net") !== (draft.speedtest_mode ?? "speedtest.net")) return true;
  if ((cfg.speedtest_url ?? "").trim() !== (draft.speedtest_url ?? "").trim()) return true;
  if (normalizeNum(cfg.speedtest_interval_seconds) !== normalizeNum(draft.speedtest_interval_seconds)) return true;
  if (normalizeNum(cfg.speedtest_duration_seconds) !== normalizeNum(draft.speedtest_duration_seconds)) return true;
  if (normalizeNum(cfg.connectivity_check_buffer_seconds) !== normalizeNum(draft.connectivity_check_buffer_seconds)) return true;
  if (normalizeNum(cfg.connectivity_check_buffer_max) !== normalizeNum(draft.connectivity_check_buffer_max)) return true;
  if (normalizeNum(cfg.ping_timeout_ms) !== normalizeNum(draft.ping_timeout_ms)) return true;
  if (Boolean(cfg.ping_enabled) !== Boolean(draft.ping_enabled)) return true;
  if (Boolean(cfg.speed_enabled) !== Boolean(draft.speed_enabled)) return true;
  if ((cfg.ping_schedules ?? "[]") !== (draft.ping_schedules ?? "[]")) return true;
  if ((cfg.speed_schedules ?? "[]") !== (draft.speed_schedules ?? "[]")) return true;
  if (Boolean(cfg.telemetry_enabled) !== Boolean(draft.telemetry_enabled)) return true;
  return false;
}

function updateCfgDirty() {
  const draft = currentConfigDraft();
  const qualityDirty = typeof Quality !== "undefined" && Quality.isDirty();
  setCfgDirty(isDraftDifferent(draft, lastLoadedConfig) || qualityDirty);
}

async function loadConfig() {
  const resp = await fetch("/api/config");
  const cfg = await resp.json();
  lastLoadedConfig = cfg;
  qs("cfg-connect-target").value = cfg.connect_target ?? "";
  qs("cfg-connect-interval").value = cfg.connect_interval_seconds ?? 1;
  const speedMode = cfg.speedtest_mode ?? "speedtest.net";
  const radios = document.querySelectorAll("input[name='speedtest-mode']");
  for (const r of radios) r.checked = (r.value === speedMode);
  qs("cfg-speed-url").value = cfg.speedtest_url ?? "";
  qs("cfg-speed-interval").value = cfg.speedtest_interval_seconds ?? 900;
  qs("cfg-speed-duration").value = cfg.speedtest_duration_seconds ?? 10;
  qs("cfg-ping-buffer-seconds").value = cfg.connectivity_check_buffer_seconds ?? 600;
  qs("cfg-ping-buffer-max").value = cfg.connectivity_check_buffer_max ?? 300;
  qs("cfg-ping-timeout-ms").value = cfg.ping_timeout_ms ?? 1000;

  // Enable/disable toggles
  qs("cfg-ping-enabled").checked = cfg.ping_enabled !== false;
  qs("cfg-speed-enabled").checked = cfg.speed_enabled !== false;
  qs("cfg-telemetry-enabled").checked = cfg.telemetry_enabled !== false;
  updateSectionState("ping");
  updateSectionState("speed");

  // Schedules
  try {
    pingSchedules = JSON.parse(cfg.ping_schedules || "[]");
  } catch { pingSchedules = []; }
  try {
    speedSchedules = JSON.parse(cfg.speed_schedules || "[]");
  } catch { speedSchedules = []; }
  renderScheduleList("ping");
  renderScheduleList("speed");

  applySpeedtestModeUi(speedMode);
  if (typeof Quality !== "undefined") Quality.applyConfig(cfg);
  setCfgDirty(false);
}

function updateSectionState(type) {
  const checkbox = qs(`cfg-${type}-enabled`);
  const section = checkbox.closest(".settings-section");
  if (checkbox.checked) {
    section.classList.remove("disabled");
  } else {
    section.classList.add("disabled");
  }
}

function renderScheduleList(type) {
  const list = qs(`${type}-schedule-list`);
  const schedules = type === "ping" ? pingSchedules : speedSchedules;

  if (schedules.length === 0) {
    list.innerHTML = '<div class="schedule-empty">Brak blokad - testy wykonywane zawsze</div>';
    return;
  }

  list.innerHTML = "";
  schedules.forEach((sched, idx) => {
    const item = document.createElement("div");
    item.className = "schedule-item";

    // Time from
    const timeFrom = document.createElement("input");
    timeFrom.type = "time";
    timeFrom.value = sched.from || "00:00";
    timeFrom.addEventListener("change", () => {
      sched.from = timeFrom.value;
      updateCfgDirty();
    });

    // Time to
    const timeTo = document.createElement("input");
    timeTo.type = "time";
    timeTo.value = sched.to || "23:59";
    timeTo.addEventListener("change", () => {
      sched.to = timeTo.value;
      updateCfgDirty();
    });

    // Days selection
    const daysDiv = document.createElement("div");
    daysDiv.className = "days-select";
    DAYS.forEach((day, dayIdx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "day-btn" + (sched.days?.includes(dayIdx) ? " active" : "");
      btn.textContent = day;
      btn.addEventListener("click", () => {
        if (!sched.days) sched.days = [];
        const idx2 = sched.days.indexOf(dayIdx);
        if (idx2 >= 0) {
          sched.days.splice(idx2, 1);
          btn.classList.remove("active");
        } else {
          sched.days.push(dayIdx);
          btn.classList.add("active");
        }
        updateCfgDirty();
      });
      daysDiv.appendChild(btn);
    });

    // Remove button
    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "btn-remove";
    removeBtn.textContent = "×";
    removeBtn.addEventListener("click", () => {
      if (type === "ping") {
        pingSchedules.splice(idx, 1);
      } else {
        speedSchedules.splice(idx, 1);
      }
      renderScheduleList(type);
      updateCfgDirty();
    });

    item.appendChild(timeFrom);
    item.appendChild(timeTo);
    item.appendChild(daysDiv);
    item.appendChild(removeBtn);
    list.appendChild(item);
  });
}

function addSchedule(type) {
  const newSched = { from: "00:00", to: "23:59", days: [] };
  if (type === "ping") {
    pingSchedules.push(newSched);
  } else {
    speedSchedules.push(newSched);
  }
  renderScheduleList(type);
  updateCfgDirty();
}

function setCfgMsg(text, ok, holdMs) {
  const el = qs("cfg-msg");
  el.textContent = text;
  el.style.color = ok ? "var(--good)" : "var(--bad)";
  setTimeout(() => { el.textContent = ""; el.style.color = ""; }, holdMs ?? 3500);
}

/** „1 pole", „3 pola", „7 pól" — polska odmiana po liczbie. */
function polishFields(n) {
  if (n === 1) return "1 pole";
  const last = n % 10;
  const teen = n % 100;
  const many = last >= 2 && last <= 4 && !(teen >= 12 && teen <= 14);
  return `${n} ${many ? "pola" : "pól"}`;
}

/**
 * Odpowiedź błędu z `PUT /api/config` w postaci zdania dla człowieka.
 *
 * FastAPI odsyła przy 422 listę `detail` z lokalizacją i komunikatem dla
 * każdego pola. Wklejenie surowego JSON-a do panelu daje ścianę tekstu, z
 * której nie widać, które pole poprawić — tutaj zostaje nazwa pola (z etykiety
 * formularza) i powód, a reszta jest policzona.
 *
 * @param {number} status kod HTTP
 * @param {string} text surowe ciało odpowiedzi
 * @param {(field: string) => string} labelFor nazwa pola widoczna w formularzu
 */
function formatConfigError(status, text, labelFor) {
  let detail;
  try {
    detail = JSON.parse(text).detail;
  } catch {
    return `Błąd zapisu (HTTP ${status}): ${String(text).slice(0, 200)}`;
  }
  if (typeof detail === "string") return `Nie zapisano: ${detail}`;
  if (!Array.isArray(detail) || detail.length === 0) {
    return `Błąd zapisu (HTTP ${status}).`;
  }
  const items = detail.map((d) => {
    const loc = Array.isArray(d?.loc) ? d.loc[d.loc.length - 1] : null;
    const name = loc ? labelFor(String(loc)) : "pole";
    return `${name} — ${d?.msg ?? "nieprawidłowa wartość"}`;
  });
  const head = items.slice(0, 3).join("; ");
  const rest = items.length > 3 ? ` (i ${items.length - 3} więcej)` : "";
  return `Nie zapisano — popraw ${polishFields(items.length)}: ${head}${rest}`;
}

/** Etykieta pola ustawień z formularza; klucz API, gdy pola nie ma. */
function configFieldLabel(field) {
  const el = qs(`q-cfg-${String(field).replace(/_/g, "-")}`);
  const label = el?.closest("label");
  if (!label) return field;
  const clone = label.cloneNode(true);
  for (const node of clone.querySelectorAll("input, select, textarea, .hint-inline")) {
    node.remove();
  }
  const text = clone.textContent.trim().replace(/\s+/g, " ");
  return text || field;
}

function selectedSpeedtestMode() {
  const el = document.querySelector("input[name='speedtest-mode']:checked");
  return el ? el.value : "speedtest.net";
}

function applySpeedtestModeUi(mode) {
  const input = qs("cfg-speed-url");
  const label = input.closest("label");
  label.style.display = (mode === "url") ? "" : "none";
}

async function saveConfig() {
  const connectTarget = qs("cfg-connect-target").value.trim();
  if (!connectTarget) {
    setCfgMsg("Podaj adres do testu internetu.", false);
    return;
  }

  const speedMode = selectedSpeedtestMode();
  applySpeedtestModeUi(speedMode);

  const payload = {
    connect_target: connectTarget,
    connect_interval_seconds: Number(qs("cfg-connect-interval").value),
    speedtest_mode: speedMode,
    speedtest_url: qs("cfg-speed-url").value.trim(),
    speedtest_interval_seconds: Number(qs("cfg-speed-interval").value),
    speedtest_duration_seconds: Number(qs("cfg-speed-duration").value),
    connectivity_check_buffer_seconds: Number(qs("cfg-ping-buffer-seconds").value),
    connectivity_check_buffer_max: Number(qs("cfg-ping-buffer-max").value),
    ping_timeout_ms: Number(qs("cfg-ping-timeout-ms").value),
    ping_enabled: qs("cfg-ping-enabled").checked,
    speed_enabled: qs("cfg-speed-enabled").checked,
    ping_schedules: JSON.stringify(pingSchedules),
    speed_schedules: JSON.stringify(speedSchedules),
    telemetry_enabled: qs("cfg-telemetry-enabled").checked,
  };
  if (typeof Quality !== "undefined") Object.assign(payload, Quality.configPayload());
  let resp;
  try {
    resp = await fetch("/api/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch (e) {
    setCfgMsg(`Nie zapisano, panel nie odpowiada: ${e.message}`, false, 20000);
    return;
  }
  if (!resp.ok) {
    const text = await resp.text();
    setCfgMsg(formatConfigError(resp.status, text, configFieldLabel), false, 20000);
    return;
  }
  const newCfg = await resp.json();
  setCfgMsg("Zapisano.", true);
  const modeChanged = (lastLoadedConfig?.speedtest_mode ?? "speedtest.net") !== (newCfg?.speedtest_mode ?? "speedtest.net");
  const urlChanged = (lastLoadedConfig?.speedtest_url ?? "") !== (newCfg?.speedtest_url ?? "");
  const intervalChanged = Number(lastLoadedConfig?.speedtest_interval_seconds ?? 0) !== Number(newCfg?.speedtest_interval_seconds ?? 0);
  lastLoadedConfig = newCfg;
  if (typeof Quality !== "undefined") Quality.applyConfig(newCfg);
  setCfgDirty(false);

  if (modeChanged || urlChanged || intervalChanged) {
    // po zmianie typu/usługi testu prędkości uruchom od razu pomiar
    fetch("/api/speedtest/run", { method: "POST" }).catch(() => {});
  }
  await refreshAll();
}

function parseIsoToMs(iso) {
  if (!iso) return null;
  const s = String(iso).trim();
  // YYYY-MM-DD HH:MM:SS (local) or YYYY-MM-DDTHH:MM:SS (local)
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/.exec(s);
  if (m) {
    const [, yy, mo, dd, hh, mm, ss] = m;
    const d = new Date(
      Number(yy),
      Number(mo) - 1,
      Number(dd),
      Number(hh),
      Number(mm),
      Number(ss),
    );
    const ms = d.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  const ms = Date.parse(s.replace(" ", "T"));
  return Number.isFinite(ms) ? ms : null;
}

async function loadStatus() {
  const badge = qs("badge-online");
  let data;
  try {
    data = await fetchJsonOrThrow("/api/status");
  } catch {
    badge.textContent = "Panel nie odpowiada";
    badge.className = "badge badge-bad";
    return;
  }

  const isUp = data.connectivity ? data.connectivity.is_up === 1 : null;
  badge.textContent = isUp === null ? "Brak danych" : isUp ? "Online" : "Offline";
  badge.className = `badge ${isUp === null ? "badge-gray" : isUp ? "badge-ok" : "badge-bad"}`;

  const running = Boolean(data.speedtest_running);
  renderRunButton(data, running);
  qs("badge-last").textContent = running ? "Trwa pomiar prędkości…" : lastTestText(data);

  const speedId = data.last_speed_test?.id ?? null;
  const changed =
    (lastIsUp !== null && isUp !== lastIsUp) ||
    (lastSpeedTestId !== null && speedId !== lastSpeedTestId) ||
    (lastSpeedtestRunning !== null && running !== lastSpeedtestRunning);
  lastIsUp = isUp;
  lastSpeedTestId = speedId;
  lastSpeedtestRunning = running;
  if (changed || (followsNow() && Date.now() - lastRefreshAt > autoRefreshMs())) await refreshView(true);
}

/** Ręczny test ma ten sam odstęp co automatyczny, więc przycisk mówi, ile zostało. */
function renderRunButton(data, running) {
  const btn = qs("run-speedtest");
  const interval = data.config?.speedtest_interval_seconds || 900;
  const lastMs = parseIsoToMs(data.last_speed_test?.started_at);
  const left = lastMs ? Math.ceil(interval - (parseIsoToMs(data.now) - lastMs) / 1000) : 0;
  btn.disabled = running || left > 0;
  btn.textContent = running ? "Trwa pomiar…" : left > 0 ? `Następny test możliwy za ${formatSeconds(left)}` : "Uruchom test";
}

function lastTestText(data) {
  const ok = data.last_speed_test_ok;
  const last = data.last_speed_test;
  if (!last) return "Nie było jeszcze testu prędkości.";
  const parts = [];
  if (last.error) parts.push(`Ostatni test (${fmtWhen(last.started_at)}) się nie udał.`);
  if (ok) {
    const nums = [`pobieranie ${ok.mbps.toFixed(1)} Mb/s`];
    if (ok.upload_mbps > 0) nums.push(`wysyłanie ${ok.upload_mbps.toFixed(1)} Mb/s`);
    if (ok.ping_ms > 0) nums.push(`ping ${ok.ping_ms.toFixed(0)} ms`);
    if (ok.server_name) nums.push(`serwer ${ok.server_name}`);
    parts.push(`Ostatni udany test ${fmtWhen(ok.started_at)}: ${nums.join(", ")}.`);
  }
  return parts.join(" ");
}

/** Mediana, najniższa i najwyższa wartość; `null` bez danych. */
function speedSummary(values) {
  const v = values.filter((x) => Number.isFinite(x) && x > 0).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = v.length >> 1;
  return { median: v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2, min: v[0], max: v[v.length - 1] };
}

function renderSpeedFacts(items) {
  const rows = [];
  for (const [name, key] of [["Pobieranie", "mbps"], ["Wysyłanie", "upload_mbps"]]) {
    const s = speedSummary(items.filter((i) => !i.error).map((i) => i[key]));
    if (s) rows.push([name, `zwykle ${s.median.toFixed(0)}, od ${s.min.toFixed(0)} do ${s.max.toFixed(0)} Mb/s`]);
  }
  const failed = items.filter((i) => i.error).length;
  rows.push(["Testy", failed ? `${items.length}, w tym nieudane: ${failed}` : String(items.length)]);
  qs("speed-facts").innerHTML = rows.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("");
}

/** Wykres pokazuje wszystkie awarie, lista tylko niefiltrowane; bez filtra to jedno zapytanie. */
function loadSpeedView(params, signal) {
  const all = fetchJsonOrThrow(`/api/outages?${params}`, signal);
  const listed = hideExpectedOutages()
    ? fetchJsonOrThrow(`/api/outages?${withExpectedFilter(params, true)}`, signal)
    : all;
  return [loadChart(params, signal, all), loadQuality(params, signal), listed.then(renderOutages)];
}

async function loadChart(params, signal, allOutages) {
  const [speed, outages, blocked] = await Promise.all([
    fetchJsonOrThrow(`/api/speed?${params}`, signal),
    allOutages,
    fetchJsonOrThrow(`/api/blocked-periods?${params}&test_type=speed`, signal),
  ]);
  const items = speed.items || [];
  renderSpeedFacts(items);
  if (typeof Chart === "undefined") return;

  const boxes = [];
  const shade = (rows, style) => {
    for (const row of rows || []) {
      const from = parseIsoToMs(row.started_at);
      if (from != null) boxes.push({ from, to: parseIsoToMs(row.ended_at) ?? Date.now(), ...style });
    }
  };
  shade(blocked.items, { color: "rgba(157,178,188,.22)", hatch: true });
  shade(outages.items, { color: "rgba(255,122,102,.45)" });

  // Nieudany test przerywa linię, zamiast udawać prostą między sąsiadami.
  const series = (key, label, color) => ({
    label,
    data: items.map((i) => ({ x: parseIsoToMs(i.started_at), y: !i.error && i[key] > 0 ? i[key] : null })),
    borderColor: color,
    backgroundColor: color,
    borderWidth: 2,
    pointRadius: items.length > 200 ? 0 : 2.5,
    tension: 0,
  });
  const datasets = [series("mbps", "Pobieranie", "#6fb7e9")];
  if (items.some((i) => i.upload_mbps > 0)) datasets.push(series("upload_mbps", "Wysyłanie", "#f2b441"));

  const options = {
    interaction: { mode: "nearest", axis: "x", intersect: false },
    scales: {
      x: { type: "time", min: parseIsoToMs(speed.range?.from), max: parseIsoToMs(speed.range?.to), ticks: { maxRotation: 0 } },
      y: { beginAtZero: true, title: { display: true, text: "Mb/s" } },
    },
    plugins: {
      legend: { align: "start", labels: { boxWidth: 18, boxHeight: 2 } },
      tooltip: {
        callbacks: { label: (c) => `${c.dataset.label}: ${c.parsed.y == null ? "test nieudany" : `${c.parsed.y.toFixed(1)} Mb/s`}` },
      },
    },
  };
  if (speedChart) {
    speedChart.data.datasets = datasets;
    speedChart.options = options;
  } else {
    speedChart = new Chart(qs("speedChart"), { type: "line", data: { datasets }, options, plugins: [Quality.backgroundPlugin] });
  }
  speedChart.$quality = { boxes };
  speedChart.update();
}

/**
 * Zapytanie zakresu z opcjonalnym filtrem spodziewanych awarii.
 *
 * Lista awarii bierze sie z `/api/outages`, a liczby `q-downtime` i
 * `q-percent` z `/api/report/quality`. Oba wywolania musza dostac ten sam
 * filtr — inaczej naglowek mowilby co innego niz lista pod nim.
 */
function withExpectedFilter(params, hideExpected) {
  const query = params.toString();
  if (!hideExpected) return query;
  return query ? `${query}&expected=exclude` : "expected=exclude";
}

function hideExpectedOutages() {
  return qs("q-hide-expected")?.checked === true;
}

function polishOutages(n) {
  const last = n % 10;
  const teen = n % 100;
  const many = last >= 2 && last <= 4 && !(teen >= 12 && teen <= 14);
  return many ? `${n} spodziewane awarie` : `${n} spodziewanych awarii`;
}

function expectedHiddenNote(count) {
  const n = Number(count) || 0;
  if (n <= 0) return "";
  if (n === 1) return "Ukryto 1 spodziewaną awarię.";
  return `Ukryto ${polishOutages(n)}.`;
}

/**
 * Podpis plakietki przy awarii uznanej za spodziewana, albo `null`.
 *
 * `/api/outages` oddaje samo `expected_rule_id`, wiec nazwa reguly przychodzi
 * z osobnego slownika; gdy jej nie ma (regula skasowana, lista nieczytelna),
 * plakietka i tak sie pokazuje — sama informacja "spodziewana" jest wazniejsza
 * niz jej zrodlo.
 */
function expectedBadgeLabel(item, ruleNames) {
  if (!item || !item.expected) return null;
  if (item.expected_source === "manual") return "oznaczone ręcznie";
  const name = item.expected_rule_id == null ? null : (ruleNames || {})[item.expected_rule_id];
  return name ? `spodziewana: ${name}` : "spodziewana";
}

//: Nazwy okien serwisowych, wczytywane leniwie i tylko wtedy, gdy na liscie
//: pojawi sie regula, ktorej jeszcze nie znamy. Nieudany odczyt zapisuje
//: `null`, zeby nie probowac przy kazdym odswiezeniu.
let expectedWindowNames = {};

async function ensureExpectedWindowNames(items) {
  const ids = items.filter((it) => it.expected_rule_id != null).map((it) => it.expected_rule_id);
  if (!ids.some((id) => !(id in expectedWindowNames))) return expectedWindowNames;
  try {
    const resp = await fetch("/api/quality/expected-windows");
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    for (const w of data.windows || []) expectedWindowNames[w.id] = w.name || null;
  } catch (e) {
    console.error(e);
  }
  for (const id of ids) {
    if (!(id in expectedWindowNames)) expectedWindowNames[id] = null;
  }
  return expectedWindowNames;
}

async function apiErrorText(resp) {
  try {
    const data = await resp.clone().json();
    if (data && typeof data.detail === "string") return data.detail;
    if (data && data.detail) return JSON.stringify(data.detail);
  } catch {
    /* odpowiedz nie jest JSON-em */
  }
  try {
    const text = await resp.text();
    if (text) return text;
  } catch {
    /* cialo juz przeczytane */
  }
  return `HTTP ${resp.status}`;
}

function setOutagesError(message) {
  const el = qs("q-outages-error");
  if (!el) return;
  el.textContent = message || "";
  el.style.display = message ? "" : "none";
}

async function loadQuality(params, signal) {
  const data = await fetchJsonOrThrow(
    `/api/report/quality?${withExpectedFilter(params, hideExpectedOutages())}`,
    signal
  );

  qs("q-incidents").textContent = `${data.incident_count ?? 0}`;
  qs("q-downtime").textContent = formatSeconds(data.downtime_seconds ?? 0);
  qs("q-percent").textContent = `${(data.downtime_percent ?? 0).toFixed(2)}%`;
}

/** Ile trwała awaria; przy trwającej do teraz. */
function outageLength(item) {
  const from = parseIsoToMs(item.started_at);
  const to = parseIsoToMs(item.ended_at);
  return from == null || to == null ? "" : `trwała ${formatSeconds((to - from) / 1000)}`;
}

async function renderOutages(data) {
  const items = data.items || [];

  const note = qs("q-expected-hidden-note");
  if (note) {
    const text = expectedHiddenNote(data.expected_hidden);
    note.textContent = text;
    note.style.display = text ? "" : "none";
  }

  const el = qs("outagesList");
  el.innerHTML = "";
  if (items.length === 0) {
    const div = document.createElement("div");
    div.className = "outage";
    div.textContent = "Brak awarii w wybranym okresie.";
    el.appendChild(div);
    return;
  }
  const ruleNames = await ensureExpectedWindowNames(items);
  for (const it of items) {
    const div = document.createElement("div");
    div.className = "outage";
    div.dataset.outageId = String(it.id);
    const badge = expectedBadgeLabel(it, ruleNames);
    // An outage still running cannot be judged yet — nobody knows whether it
    // will stay inside its window — and the API refuses it with 409. Offering
    // the button anyway would be an invitation to an error message.
    const verdict = it.open
      ? ` <span class="tool-muted">trwa</span>`
      : ` <button type="button" class="btn-small" data-action="toggle-expected"` +
        ` data-expected="${it.expected ? "1" : "0"}">` +
        `${it.expected ? "To była prawdziwa awaria" : "Oznacz jako spodziewaną"}</button>`;
    div.innerHTML =
      `<span>${_escHtml(fmtWhen(it.started_at))}, ${_escHtml(outageLength(it))}</span>` +
      (badge ? ` <span class="badge badge-gray">${_escHtml(badge)}</span>` : "") +
      verdict;
    el.appendChild(div);
  }
}

/**
 * Reczny werdykt o jednej awarii (`PATCH /api/outages/{id}/expected`).
 *
 * Po zapisie odswiezamy i liste, i liczby — zmiana flagi przesuwa czas awarii
 * w naglowku, gdy filtr jest wlaczony.
 */
async function onOutagesListClick(e) {
  const btn = e.target.closest('button[data-action="toggle-expected"]');
  if (!btn) return;
  const row = btn.closest("[data-outage-id]");
  if (!row) return;
  const expected = btn.dataset.expected !== "1";
  btn.disabled = true;
  setOutagesError("");
  try {
    const resp = await fetch(`/api/outages/${Number(row.dataset.outageId)}/expected`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ expected }),
    });
    if (!resp.ok) throw new Error(await apiErrorText(resp));
    await refreshView(true);
  } catch (err) {
    setOutagesError(`Nie udało się oznaczyć awarii: ${err.message}`);
    btn.disabled = false;
  }
}

function refreshExports() {
  const params = paramsFromInputs();
  const q = params.toString();
  qs("export-speed").href = `/api/export/speed.csv${q ? "?" + q : ""}`;
  qs("export-outages").href = `/api/export/outages.csv${q ? "?" + q : ""}`;
  qs("export-pings").href = `/api/export/pings.csv${q ? "?" + q : ""}`;
  qs("s-export").href = `/api/stream/events.csv${q ? "?" + q : ""}`;
  Quality.refreshExportLinks(params);
}

// ---------------------------------------------------------------------------
// widoki
// ---------------------------------------------------------------------------

//: Każdy widok pobiera tylko to, co sam pokazuje. Wspólne odświeżanie całości
//: co 30 s kazało serwerowi czytać całe dni surowych danych dla niewidocznych sekcji.
const VIEW_LOADERS = {
  przeglad: (params, signal) => [Overview.refresh(params, signal), Overview.tickLive()],
  zaciecia: (params, signal) => [StreamPanel.refresh(params, signal)],
  lacze: (params, signal) => [Quality.refresh(params, signal), Devices.refresh(params, signal)],
  predkosc: (params, signal) => [...loadSpeedView(params, signal)],
  narzedzia: () => [],
};
let lastRefreshAt = 0;
//: Co każdy widok ma już narysowane: `{ range, at }`. Powrót do świeżego widoku nic nie pobiera.
let loaded = {};
//: Przy przeklikiwaniu pobierany jest dopiero widok, na którym ktoś się zatrzymał.
const SWITCH_PAUSE_MS = 250;
let lastSwitchAt = 0;
let switchTimer;

function currentView() {
  const name = location.hash.slice(1);
  return Object.hasOwn(VIEW_LOADERS, name) ? name : "przeglad";
}

function showView() {
  const view = currentView();
  for (const name of Object.keys(VIEW_LOADERS)) qs(`view-${name}`).hidden = name !== view;
  for (const a of qs("views").children) {
    if (a.hash === `#${view}`) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  qs("range-bar").hidden = view === "narzedzia";
  switchView();
}

/** Po zmianie widoku albo okresu: poprzednie zapytania stop, nowe od razu lub po chwili spokoju. */
function switchView() {
  latest("view");
  clearTimeout(switchTimer);
  const hurried = Date.now() - lastSwitchAt < SWITCH_PAUSE_MS;
  lastSwitchAt = Date.now();
  if (hurried) switchTimer = setTimeout(() => refreshView(false), SWITCH_PAUSE_MS);
  else refreshView(false);
}

function rangeKey() {
  return currentRange === "custom" ? `${qs("from").value}|${qs("to").value}` : currentRange;
}

function showLoadedAt(at) {
  const d = new Date(at);
  qs("range-updated").textContent = `Stan z ${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** Wczytaj widoczny widok. Bez `force` świeże dane tego samego widoku i okresu zostają. */
async function refreshView(force) {
  clearTimeout(switchTimer);
  const view = currentView();
  const signal = latest("view");
  const range = rangeKey();
  if (force) loaded = {};
  refreshExports();
  const box = qs(`view-${view}`);
  const done = loaded[view];
  if (done && done.range === range && Date.now() - done.at < autoRefreshMs()) {
    lastRefreshAt = done.at;
    box.removeAttribute("aria-busy");
    showLoadedAt(done.at);
    return;
  }
  delete loaded[view];
  const at = Date.now();
  lastRefreshAt = at;
  box.setAttribute("aria-busy", "true");
  Quality.refreshStatus();
  const results = await Promise.allSettled(VIEW_LOADERS[view](paramsFromInputs(), signal));
  if (signal.aborted) return; // to miejsce zajął już nowszy widok albo okres
  box.removeAttribute("aria-busy");
  const failed = results.find((it) => it.status === "rejected");
  if (failed) toast(`Nie udało się wczytać danych: ${failed.reason.message}`, false);
  else loaded[view] = { range, at };
  showLoadedAt(at);
}

async function refreshAll() {
  await loadStatus();
  await refreshView(true);
}

qs("range-custom").addEventListener("submit", (e) => {
  e.preventDefault();
  refreshView(true);
});
qs("range-presets").addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-range]");
  if (btn) setRange(btn.dataset.range);
});
window.addEventListener("hashchange", showView);
document.addEventListener("click", (e) => {
  // menu eksportu zamyka się po wyborze i po kliknięciu obok
  const menu = qs("export-menu");
  if (menu.open && !e.target.closest("#export-menu summary")) menu.open = false;
});
qs("outagesList")?.addEventListener("click", onOutagesListClick);
qs("q-hide-expected")?.addEventListener("change", () => {
  // Filtr dotyczy i listy, i liczb nad nia, wiec odswiezamy obie naraz.
  refreshView(true);
});
qs("run-speedtest")?.addEventListener("click", async () => {
  const btn = qs("run-speedtest");
  if (!btn || btn.disabled) return;
  btn.disabled = true;
  btn.textContent = "Uruchamianie…";
  try {
    await fetch("/api/speedtest/run", { method: "POST" });
    await loadStatus();
  } catch (e) {
    console.error(e);
    btn.disabled = false;
    btn.textContent = "Uruchom test";
  }
});
qs("cfg-save").addEventListener("click", saveConfig);
for (const r of document.querySelectorAll("input[name='speedtest-mode']")) {
  r.addEventListener("change", () => {
    applySpeedtestModeUi(selectedSpeedtestMode());
    updateCfgDirty();
  });
}

//: Start dopiero po wczytaniu wszystkich skryptów (`defer`), więc żaden moduł nie jest jeszcze nieznany.
document.addEventListener("DOMContentLoaded", async () => {
  setChartDefaults();
  datePicker(qs("from"));
  datePicker(qs("to"));
  setRange(localStorage.getItem("range") || "24", false);
  loadVersion();
  loadConfig().catch((e) => toast(`Nie udało się wczytać ustawień: ${e.message}`, false));
  showView();
  // Częściej w trakcie testu prędkości, wcale przy zasłoniętej karcie.
  const poll = async () => {
    if (!document.hidden) await loadStatus().catch((e) => console.error(e));
    setTimeout(poll, lastSpeedtestRunning ? 2000 : 5000);
  };
  poll();
});

function getSettingsDialog() {
  return qs("settings-modal");
}

function showSettingsGroup(group) {
  qs("settings-card").dataset.group = group;
  for (const btn of qs("settings-groups").children) {
    btn.setAttribute("aria-pressed", String(btn.dataset.group === group));
  }
}

/** @param {string} [group] grupa do pokazania  @param {string} [fieldId] pole, które dostaje fokus */
function openSettings(group, fieldId) {
  showSettingsGroup(group || qs("settings-card").dataset.group);
  Quality.ensureConfigApplied();
  Quality.refreshTargetsTable().then(Quality.refreshExpectedWindows);
  Devices.refreshList();
  getSettingsDialog().showModal();
  if (fieldId) qs(fieldId).focus();
}

function closeSettings() {
  const dlg = getSettingsDialog();
  if (!dlg) return;
  if (typeof dlg.close === "function") dlg.close();
  else dlg.removeAttribute("open");
}

qs("open-settings").addEventListener("click", () => openSettings());
qs("settings-groups").addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-group]");
  if (btn) showSettingsGroup(btn.dataset.group);
});
qs("close-settings")?.addEventListener("click", closeSettings);
qs("dismiss-settings")?.addEventListener("click", closeSettings);

getSettingsDialog()?.addEventListener("click", (e) => {
  const dlg = getSettingsDialog();
  if (dlg && e.target === dlg) closeSettings();
});

for (const el of [
  qs("cfg-connect-target"),
  qs("cfg-connect-interval"),
  qs("cfg-speed-url"),
  qs("cfg-speed-interval"),
  qs("cfg-speed-duration"),
  qs("cfg-ping-buffer-seconds"),
  qs("cfg-ping-buffer-max"),
  qs("cfg-ping-timeout-ms"),
]) {
  el?.addEventListener("input", updateCfgDirty);
}

// Toggle switches
qs("cfg-ping-enabled")?.addEventListener("change", () => {
  updateSectionState("ping");
  updateCfgDirty();
});
qs("cfg-speed-enabled")?.addEventListener("change", () => {
  updateSectionState("speed");
  updateCfgDirty();
});
qs("cfg-telemetry-enabled")?.addEventListener("change", updateCfgDirty);

// Schedule buttons
qs("add-ping-schedule")?.addEventListener("click", () => addSchedule("ping"));
qs("add-speed-schedule")?.addEventListener("click", () => addSchedule("speed"));

// ============================================================
// Network Tools Section
// ============================================================

const TOOL_GROUPS = [
  {
    id: "dns", label: "DNS",
    tools: [
      {
        name: "dns_resolve_time",
        label: "Czas odpowiedzi DNS",
        desc: "Zmierz czas rozwiązywania nazwy domeny przez konkretny serwer DNS",
        params: [
          { name: "domain", label: "Domena", type: "text", default: "google.com" },
          { name: "dns_server", label: "Serwer DNS", type: "text", default: "8.8.8.8" },
          { name: "record_type", label: "Typ rekordu", type: "select", options: ["A","AAAA","MX","CNAME","TXT","NS"], default: "A" },
        ],
      },
      {
        name: "dns_propagation",
        label: "Propagacja DNS",
        desc: "Sprawdź wynik DNS na wielu publicznych serwerach (Cloudflare, Google, Quad9, OpenDNS...)",
        params: [
          { name: "domain", label: "Domena", type: "text", default: "example.com" },
          { name: "record_type", label: "Typ rekordu", type: "select", options: ["A","AAAA","MX","CNAME","TXT"], default: "A" },
        ],
      },
      {
        name: "dns_leak_test",
        label: "DNS Leak Test",
        desc: "Wykryj, które serwery DNS są faktycznie używane przez Twoje połączenie",
        params: [],
      },
      {
        name: "dns_doh_dot_status",
        label: "DNS over HTTPS/TLS",
        desc: "Sprawdź dostępność DoH i DoT na podanym serwerze DNS",
        params: [
          { name: "dns_server", label: "Serwer DNS", type: "text", default: "1.1.1.1" },
        ],
      },
      {
        name: "dns_server_comparison",
        label: "Porównanie serwerów DNS",
        desc: "Porównaj wiele serwerów DNS: średni, min i max czas odpowiedzi",
        params: [
          { name: "domain", label: "Domena", type: "text", default: "google.com" },
          { name: "iterations", label: "Iteracje", type: "number", default: "5", min: 1, max: 20 },
        ],
      },
    ],
  },
  {
    id: "routing", label: "Trasa pakietów",
    tools: [
      {
        name: "traceroute",
        label: "Traceroute",
        desc: "Pokaż drogę pakietów do celu z opóźnieniem na każdym przeskoku",
        params: [
          { name: "target", label: "Cel", type: "text", default: "google.com" },
          { name: "max_hops", label: "Najwięcej przeskoków", type: "number", default: "30", min: 1, max: 40 },
        ],
      },
      {
        name: "mtr",
        label: "MTR (My Traceroute)",
        desc: "Ciągły traceroute ze statystykami strat pakietów na każdym przeskoku",
        params: [
          { name: "target", label: "Cel", type: "text", default: "google.com" },
          { name: "count", label: "Liczba prób", type: "number", default: "10", min: 1, max: 100 },
        ],
      },
      {
        name: "bgp_as_path",
        label: "BGP/AS Path Lookup",
        desc: "Sprawdź ASN, nazwę sieci i prefix CIDR dla podanego IP",
        params: [
          { name: "target", label: "IP lub host", type: "text", default: "8.8.8.8" },
        ],
      },
      {
        name: "reverse_dns",
        label: "Reverse DNS Lookup",
        desc: "Wyszukaj nazwę hosta (PTR) dla podanego adresu IP",
        params: [
          { name: "ip", label: "Adres IP", type: "text", default: "8.8.8.8" },
        ],
      },
    ],
  },
  {
    id: "connection", label: "Połączenie",
    tools: [
      {
        name: "mtu_discovery",
        label: "Największy pakiet (MTU)",
        desc: "Odkryj maksymalny rozmiar pakietu (MTU) na drodze do celu",
        params: [
          { name: "target", label: "Cel", type: "text", default: "google.com" },
        ],
      },
      {
        name: "geoip",
        label: "Geolokalizacja IP",
        desc: "Pokaż lokalizację geograficzną, operatora i organizację dla IP (puste = Twój IP)",
        params: [
          { name: "ip", label: "Adres IP (puste = Twój)", type: "text", default: "" },
        ],
      },
      {
        name: "public_ip",
        label: "Publiczny IP",
        desc: "Pobierz publiczny adres IP z 3 niezależnych serwisów i sprawdź spójność",
        params: [],
      },
      {
        name: "nat_type",
        label: "Typ NAT",
        desc: "Wykryj typ NAT (Full Cone, Symmetric, etc.) przez protokół STUN",
        params: [],
      },
    ],
  },
  {
    id: "local", label: "Sieć lokalna",
    tools: [
      {
        name: "port_scan",
        label: "Skaner portów TCP",
        desc: "Skanuj otwarte porty TCP na podanym hoście (do 1000 portów)",
        params: [
          { name: "target", label: "Adres IP / host", type: "text", default: "192.168.1.1" },
          { name: "ports", label: "Porty (np. 22,80,443 lub 1-1024)", type: "text", default: "22,80,443,8080,8443,3389,21,25,53,3306,5432" },
          { name: "timeout", label: "Timeout (sek)", type: "number", default: "2", min: 1, max: 10 },
        ],
      },
      {
        name: "lan_discovery",
        label: "Urządzenia w sieci",
        desc: "Skanuj podsieć w poszukiwaniu urządzeń (nmap -sn), np. 192.168.1.0/24",
        params: [
          { name: "subnet", label: "Podsieć CIDR", type: "text", default: "192.168.1.0/24" },
        ],
      },
      {
        name: "iperf_test",
        label: "Przepustowość LAN (iperf3)",
        desc: "Zmierz przepustowość LAN do serwera iperf3. Wymaga uruchomionego serwera iperf3 na celu.",
        params: [
          { name: "server", label: "Serwer iperf3", type: "text", default: "" },
          { name: "port", label: "Port", type: "number", default: "5201", min: 1, max: 65535 },
          { name: "duration", label: "Czas (sek)", type: "number", default: "5", min: 1, max: 30 },
          { name: "direction", label: "Kierunek", type: "select", options: ["download","upload"], default: "download" },
        ],
      },
      {
        name: "dhcp_leases",
        label: "DHCP / Konfiguracja sieci",
        desc: "Pokaż dzierżawy DHCP lub bieżącą konfigurację sieci kontenera (ip addr/route)",
        params: [],
      },
    ],
  },
];

// ---- Tool rendering ----

// Bezpieczne także w atrybucie: `textContent` -> `innerHTML` nie escapuje
// cudzyslowow, a helper trafia m.in. do `title="..."` w quality.js.
const _ESC_HTML = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

function _escHtml(str) {
  return String(str ?? "").replace(/[&<>"']/g, (ch) => _ESC_HTML[ch]);
}

function renderToolsSection() {
  const body = qs("tools-body");
  if (!body) return;
  body.innerHTML = "";
  for (const group of TOOL_GROUPS) {
    const gDiv = document.createElement("div");
    gDiv.className = "tool-group";

    const gH = document.createElement("h3");
    gH.className = "tool-group-header";
    gH.textContent = group.label;
    gDiv.appendChild(gH);

    const cardsDiv = document.createElement("div");
    cardsDiv.className = "tool-cards";
    for (const tool of group.tools) {
      cardsDiv.appendChild(_createToolCard(tool));
    }
    gDiv.appendChild(cardsDiv);
    body.appendChild(gDiv);
  }
}

function _createToolCard(tool) {
  const card = document.createElement("div");
  card.className = "tool-card";
  card.dataset.tool = tool.name;

  // Title
  const title = document.createElement("div");
  title.className = "tool-card-title";
  title.textContent = tool.label;
  card.appendChild(title);

  // Desc
  const desc = document.createElement("div");
  desc.className = "tool-card-desc";
  desc.textContent = tool.desc;
  card.appendChild(desc);

  // Params
  if (tool.params && tool.params.length) {
    const pDiv = document.createElement("div");
    pDiv.className = "tool-params";
    for (const p of tool.params) {
      pDiv.appendChild(_createParamInput(tool.name, p));
    }
    card.appendChild(pDiv);
  }

  // Actions row
  const actDiv = document.createElement("div");
  actDiv.className = "tool-actions";

  const runBtn = document.createElement("button");
  runBtn.type = "button";
  runBtn.className = "tool-run-btn";
  runBtn.textContent = "Uruchom";
  runBtn.addEventListener("click", () => _runTool(tool.name, card));
  actDiv.appendChild(runBtn);

  const spinner = document.createElement("span");
  spinner.className = "tool-spinner";
  spinner.style.display = "none";
  spinner.textContent = "Trwa…";
  actDiv.appendChild(spinner);

  const dur = document.createElement("span");
  dur.className = "tool-duration";
  actDiv.appendChild(dur);

  card.appendChild(actDiv);

  // Result area
  const resDiv = document.createElement("div");
  resDiv.className = "tool-result";
  resDiv.style.display = "none";
  card.appendChild(resDiv);

  return card;
}

function _createParamInput(toolName, param) {
  const wrap = document.createElement("label");
  wrap.className = "tool-param";

  const lbl = document.createElement("span");
  lbl.textContent = param.label;
  wrap.appendChild(lbl);

  if (param.type === "select") {
    const sel = document.createElement("select");
    sel.id = `tp-${toolName}-${param.name}`;
    for (const opt of (param.options || [])) {
      const o = document.createElement("option");
      o.value = opt; o.textContent = opt;
      if (opt === param.default) o.selected = true;
      sel.appendChild(o);
    }
    wrap.appendChild(sel);
  } else {
    const inp = document.createElement("input");
    inp.type = param.type || "text";
    inp.id = `tp-${toolName}-${param.name}`;
    inp.value = param.default || "";
    inp.placeholder = param.default || "";
    if (param.min !== undefined) inp.min = param.min;
    if (param.max !== undefined) inp.max = param.max;
    wrap.appendChild(inp);
  }
  return wrap;
}

async function _runTool(toolName, card) {
  const runBtn = card.querySelector(".tool-run-btn");
  const spinner = card.querySelector(".tool-spinner");
  const durEl = card.querySelector(".tool-duration");
  const resDiv = card.querySelector(".tool-result");

  // Gather params
  const params = {};
  const inputs = card.querySelectorAll(`[id^="tp-${toolName}-"]`);
  for (const inp of inputs) {
    const pName = inp.id.replace(`tp-${toolName}-`, "");
    const v = inp.value.trim();
    if (v !== "") params[pName] = inp.type === "number" ? Number(v) : v;
  }

  // Loading state
  runBtn.disabled = true;
  spinner.style.display = "";
  durEl.textContent = "";
  resDiv.style.display = "none";
  resDiv.innerHTML = "";

  try {
    const resp = await fetch(`/api/tools/${toolName}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
    });
    const data = await resp.json();

    durEl.textContent = `${data.duration_ms?.toFixed(0) ?? "?"} ms`;

    if (data.status === "error") {
      resDiv.innerHTML = `<div class="tool-error">Błąd: ${_escHtml(data.error)}</div>`;
    } else {
      resDiv.innerHTML = _formatToolResult(toolName, data.result);
    }
    resDiv.style.display = "";
  } catch (e) {
    resDiv.innerHTML = `<div class="tool-error">Błąd sieci: ${_escHtml(e.message)}</div>`;
    resDiv.style.display = "";
  } finally {
    runBtn.disabled = false;
    spinner.style.display = "none";
  }
}

// ---- Result formatters ----

function _formatToolResult(toolName, result) {
  if (!result) return '<div class="tool-empty">Brak wyników</div>';
  switch (toolName) {
    case "dns_resolve_time": return _fmtDnsResolve(result);
    case "dns_propagation": return _fmtDnsPropagation(result);
    case "dns_leak_test": return _fmtDnsLeak(result);
    case "dns_doh_dot_status": return _fmtDohDot(result);
    case "dns_server_comparison": return _fmtDnsComparison(result);
    case "traceroute": return _fmtTraceroute(result);
    case "mtr": return _fmtMtr(result);
    case "bgp_as_path": return _fmtBgp(result);
    case "reverse_dns": return _fmtReverseDns(result);
    case "mtu_discovery": return _fmtMtu(result);
    case "geoip": return _fmtGeoip(result);
    case "public_ip": return _fmtPublicIp(result);
    case "nat_type": return _fmtNat(result);
    case "port_scan": return _fmtPortScan(result);
    case "lan_discovery": return _fmtLanDiscovery(result);
    case "iperf_test": return _fmtIperf(result);
    case "dhcp_leases": return _fmtDhcp(result);
    default: return _fmtGeneric(result);
  }
}

function _fmtDnsResolve(r) {
  return `<table class="tool-table">
    <tr><td class="tool-key">Domena</td><td>${_escHtml(r.domain)}</td></tr>
    <tr><td class="tool-key">Serwer DNS</td><td>${_escHtml(r.dns_server)}</td></tr>
    <tr><td class="tool-key">Typ</td><td>${_escHtml(r.record_type)}</td></tr>
    <tr><td class="tool-key">Czas</td><td><b>${r.resolve_time_ms} ms</b></td></tr>
    <tr><td class="tool-key">Odpowiedzi</td><td>${(r.answers||[]).map(a => _escHtml(a)).join("<br>")}</td></tr>
  </table>`;
}

function _fmtDnsPropagation(r) {
  const consistent = r.consistent
    ? '<span class="tool-ok">Spójne</span>'
    : '<span class="tool-bad">Niespójne</span>';
  let html = `<div>Domena: <b>${_escHtml(r.domain)}</b> (${_escHtml(r.record_type)}) — ${consistent}</div>`;
  html += `<table class="tool-table"><tr><th>Serwer</th><th>IP</th><th>Czas</th><th>Odpowiedzi</th><th></th></tr>`;
  for (const s of (r.servers || [])) {
    const errTd = s.error ? `<td class="tool-bad">${_escHtml(s.error)}</td>` : "<td></td>";
    html += `<tr><td>${_escHtml(s.name)}</td><td class="tool-muted">${_escHtml(s.ip)}</td><td>${s.time_ms} ms</td><td>${(s.answers||[]).map(_escHtml).join(", ")}</td>${errTd}</tr>`;
  }
  html += "</table>";
  return html;
}

function _fmtDnsLeak(r) {
  let html = `<div>Wykryte serwery DNS: <b>${r.count}</b></div>`;
  if (r.detected_dns_servers?.length) {
    html += `<table class="tool-table"><tr><th>IP</th><th>Hostname</th></tr>`;
    for (const s of r.detected_dns_servers) {
      html += `<tr><td>${_escHtml(s.ip)}</td><td class="tool-muted">${_escHtml(s.hostname)}</td></tr>`;
    }
    html += "</table>";
  }
  html += `<div class="tool-muted" style="margin-top:6px;font-size:13px">Metoda: ${_escHtml(r.method)}</div>`;
  return html;
}

function _fmtDohDot(r) {
  const _status = (obj) => obj?.available
    ? `<span class="tool-ok">Dostępny</span> (${obj.time_ms} ms)`
    : `<span class="tool-bad">Niedostępny</span>` + (obj?.error ? ` — ${_escHtml(obj.error)}` : "");
  return `<table class="tool-table">
    <tr><td class="tool-key">Serwer</td><td>${_escHtml(r.dns_server)}</td></tr>
    <tr><td class="tool-key">Plain DNS</td><td>${_status(r.plain_dns)}</td></tr>
    <tr><td class="tool-key">DNS over TLS (853)</td><td>${_status(r.dot)}</td></tr>
    <tr><td class="tool-key">DNS over HTTPS</td><td>${_status(r.doh)}</td></tr>
  </table>`;
}

function _fmtDnsComparison(r) {
  let html = `<div>Domena: <b>${_escHtml(r.domain)}</b>, iteracje: ${r.iterations}</div>`;
  html += `<table class="tool-table"><tr><th>Serwer</th><th>IP</th><th>Avg</th><th>Min</th><th>Max</th></tr>`;
  for (const s of (r.servers || [])) {
    html += `<tr><td>${_escHtml(s.name)}</td><td class="tool-muted">${_escHtml(s.ip)}</td>
      <td><b>${s.avg_ms ?? "-"} ms</b></td><td>${s.min_ms ?? "-"} ms</td><td>${s.max_ms ?? "-"} ms</td></tr>`;
  }
  html += "</table>";
  return html;
}

function _fmtTraceroute(r) {
  let html = `<div>Cel: <b>${_escHtml(r.target)}</b>`;
  if (r.resolved_ip) html += ` (${_escHtml(r.resolved_ip)})`;
  html += "</div>";
  if (r.hops?.length) {
    html += `<table class="tool-table"><tr><th>#</th><th>IP</th><th>RTT 1</th><th>RTT 2</th><th>RTT 3</th></tr>`;
    for (const h of r.hops) {
      const rtt = h.rtt_ms || [];
      const fmtRtt = (v) => v != null ? `${v} ms` : "*";
      html += `<tr><td>${h.hop}</td><td>${_escHtml(h.ip || "*")}</td>
        <td>${fmtRtt(rtt[0])}</td><td>${fmtRtt(rtt[1])}</td><td>${fmtRtt(rtt[2])}</td></tr>`;
    }
    html += "</table>";
  } else if (r.raw) {
    html += `<pre style="white-space:pre-wrap;font-size:13px">${_escHtml(r.raw)}</pre>`;
  }
  return html;
}

function _fmtMtr(r) {
  let html = `<div>Cel: <b>${_escHtml(r.target)}</b>, próby: ${r.count}</div>`;
  if (r.report?.length) {
    html += `<table class="tool-table"><tr><th>#</th><th>Host</th><th>Loss%</th><th>Sent</th><th>Avg</th><th>Best</th><th>Worst</th><th>StDev</th></tr>`;
    for (let i = 0; i < r.report.length; i++) {
      const h = r.report[i];
      const lossClass = h.loss_pct > 0 ? "tool-bad" : "";
      html += `<tr><td>${i+1}</td><td>${_escHtml(h.host)}</td>
        <td class="${lossClass}">${h.loss_pct}%</td><td>${h.sent}</td>
        <td><b>${h.avg_ms} ms</b></td><td>${h.best_ms} ms</td><td>${h.worst_ms} ms</td><td>${h.stdev_ms}</td></tr>`;
    }
    html += "</table>";
  }
  return html;
}

function _fmtBgp(r) {
  return `<table class="tool-table">
    <tr><td class="tool-key">Cel</td><td>${_escHtml(r.target)}</td></tr>
    <tr><td class="tool-key">IP</td><td>${_escHtml(r.ip)}</td></tr>
    <tr><td class="tool-key">ASN</td><td><b>${_escHtml(r.asn)}</b></td></tr>
    <tr><td class="tool-key">Nazwa AS</td><td>${_escHtml(r.as_name)}</td></tr>
    <tr><td class="tool-key">Kraj AS</td><td>${_escHtml(r.as_country)}</td></tr>
    <tr><td class="tool-key">Prefix</td><td>${_escHtml(r.prefix)}</td></tr>
    <tr><td class="tool-key">Sieć</td><td>${_escHtml(r.network_name)}</td></tr>
  </table>`;
}

function _fmtReverseDns(r) {
  let html = `<table class="tool-table">
    <tr><td class="tool-key">IP</td><td>${_escHtml(r.ip)}</td></tr>
    <tr><td class="tool-key">Czas</td><td>${r.time_ms} ms</td></tr>`;
  if (r.hostnames?.length) {
    html += `<tr><td class="tool-key">Hostname(s)</td><td><b>${r.hostnames.map(h => _escHtml(h)).join("<br>")}</b></td></tr>`;
  }
  if (r.error) {
    html += `<tr><td class="tool-key">Błąd</td><td class="tool-bad">${_escHtml(r.error)}</td></tr>`;
  }
  html += "</table>";
  return html;
}

function _fmtMtu(r) {
  return `<table class="tool-table">
    <tr><td class="tool-key">Cel</td><td>${_escHtml(r.target)}</td></tr>
    <tr><td class="tool-key">MTU</td><td><b>${r.mtu} bajtów</b></td></tr>
    <tr><td class="tool-key">Payload MTU</td><td>${r.path_mtu_payload} bajtów</td></tr>
  </table>`;
}

function _fmtGeoip(r) {
  return `<table class="tool-table">
    <tr><td class="tool-key">IP</td><td><b>${_escHtml(r.ip)}</b></td></tr>
    <tr><td class="tool-key">Kraj</td><td>${_escHtml(r.country)} (${_escHtml(r.country_code)})</td></tr>
    <tr><td class="tool-key">Region</td><td>${_escHtml(r.region)}</td></tr>
    <tr><td class="tool-key">Miasto</td><td>${_escHtml(r.city)}</td></tr>
    <tr><td class="tool-key">ISP</td><td>${_escHtml(r.isp)}</td></tr>
    <tr><td class="tool-key">Organizacja</td><td>${_escHtml(r.org)}</td></tr>
    <tr><td class="tool-key">AS</td><td>${_escHtml(r.as)}</td></tr>
    <tr><td class="tool-key">Współrzędne</td><td>${r.lat}, ${r.lon}</td></tr>
    <tr><td class="tool-key">Strefa czasowa</td><td>${_escHtml(r.timezone)}</td></tr>
  </table>`;
}

function _fmtPublicIp(r) {
  const icon = r.consistent ? '<span class="tool-ok">Spójne</span>' : '<span class="tool-bad">Niespójne</span>';
  let html = `<div>Publiczny IP: <b>${_escHtml(r.ip)}</b> — ${icon}</div>`;
  html += `<table class="tool-table"><tr><th>Serwis</th><th>Wynik</th></tr>`;
  for (const [svc, ip] of Object.entries(r.sources || {})) {
    html += `<tr><td>${_escHtml(svc)}</td><td>${_escHtml(ip)}</td></tr>`;
  }
  html += "</table>";
  return html;
}

function _fmtNat(r) {
  return `<table class="tool-table">
    <tr><td class="tool-key">Typ NAT</td><td><b>${_escHtml(r.nat_type)}</b></td></tr>
    <tr><td class="tool-key">Zewnętrzny IP</td><td>${_escHtml(r.external_ip)}</td></tr>
    <tr><td class="tool-key">Zewnętrzny port</td><td>${r.external_port}</td></tr>
  </table>`;
}

function _fmtPortScan(r) {
  const open = (r.open_ports || []).length;
  let html = `<div>Cel: <b>${_escHtml(r.target)}</b> — skanowano ${r.scanned_ports} portów, otwartych: <b>${open}</b></div>`;
  const ports = r.all_ports || r.open_ports || [];
  if (ports.length) {
    html += `<table class="tool-table"><tr><th>Port</th><th>Stan</th><th>Usługa</th></tr>`;
    for (const p of ports) {
      const cls = p.state === "open" ? "tool-ok" : "tool-muted";
      html += `<tr><td>${p.port}</td><td class="${cls}">${p.state}</td><td class="tool-muted">${_escHtml(p.service)}</td></tr>`;
    }
    html += "</table>";
  }
  return html;
}

function _fmtLanDiscovery(r) {
  let html = `<div>Podsieć: <b>${_escHtml(r.subnet)}</b> — znalezione urządzenia: <b>${r.total}</b></div>`;
  if (r.devices?.length) {
    html += `<table class="tool-table"><tr><th>IP</th><th>MAC</th><th>Vendor</th><th>Hostname</th></tr>`;
    for (const d of r.devices) {
      html += `<tr><td>${_escHtml(d.ip)}</td><td class="tool-muted">${_escHtml(d.mac)}</td><td class="tool-muted">${_escHtml(d.vendor)}</td><td>${_escHtml(d.hostname)}</td></tr>`;
    }
    html += "</table>";
  }
  if (r.raw) {
    html += `<pre style="white-space:pre-wrap;font-size:13px;margin-top:8px">${_escHtml(r.raw)}</pre>`;
  }
  return html;
}

function _fmtIperf(r) {
  return `<table class="tool-table">
    <tr><td class="tool-key">Serwer</td><td>${_escHtml(r.server)}:${r.port}</td></tr>
    <tr><td class="tool-key">Kierunek</td><td>${_escHtml(r.direction)}</td></tr>
    <tr><td class="tool-key">Czas</td><td>${r.duration_s} s</td></tr>
    <tr><td class="tool-key">Transfer</td><td>${(r.transfer_bytes / 1048576).toFixed(2)} MB</td></tr>
    <tr><td class="tool-key">Przepustowość</td><td><b>${r.bandwidth_mbps} Mb/s</b></td></tr>
  </table>`;
}

function _fmtDhcp(r) {
  let html = `<div>Źródło: <b>${_escHtml(r.source)}</b> — wpisów: ${r.count}</div>`;
  if (r.leases?.length) {
    html += `<table class="tool-table">`;
    for (const lease of r.leases) {
      for (const [k, v] of Object.entries(lease)) {
        html += `<tr><td class="tool-key">${_escHtml(k)}</td><td>${_escHtml(v)}</td></tr>`;
      }
      html += `<tr><td colspan="2" style="border-bottom:2px solid var(--border)"></td></tr>`;
    }
    html += "</table>";
  }
  return html;
}

function _fmtGeneric(r) {
  let html = '<table class="tool-table">';
  for (const [k, v] of Object.entries(r)) {
    const display = typeof v === "object" ? JSON.stringify(v, null, 2) : String(v);
    html += `<tr><td class="tool-key">${_escHtml(k)}</td><td>${_escHtml(display)}</td></tr>`;
  }
  html += "</table>";
  return html;
}

// Initialize tools section
renderToolsSection();
