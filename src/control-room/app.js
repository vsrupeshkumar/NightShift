// The control room's page script. Every few seconds it asks the control room for the night as JSON, and it writes what
// it gets with textContent and createElement, never as HTML, so nothing an order or a log line says can run as code.
"use strict";

const POLL_MS = 3000;
const PHASES = ["planning", "working", "patrol", "reporting", "done"];
const READY = ["shipped", "merged", "confirmed"];
const WAITING = ["held", "awaiting-gate"];
const NEEDS_A_PERSON = ["rejected", "gate-failed", "error"];
const BAD = new Set([...NEEDS_A_PERSON, "closed"]);
const MAX_ORDER = 500;
const token = document.querySelector('meta[name="night-shift-token"]').content;
const byId = (id) => document.getElementById(id);
const rendered = new Map();
let polling = false;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function link(href, text) {
  const a = el("a", "", text);
  a.href = href;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  return a;
}

function plural(n, one, many) {
  const word = n === 1 ? one : (many ?? `${one}s`);
  return `${n} ${word}`;
}

function clock(iso, seconds) {
  if (!iso) return "?";
  const options = seconds ? { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" } : { hour: "2-digit", minute: "2-digit" };
  return new Date(iso).toLocaleTimeString([], options);
}

function duration(ms) {
  const minutes = Math.max(0, Math.round(ms / 60000));
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

function tone(status) {
  if (READY.includes(status)) return "good";
  return BAD.has(status) ? "bad" : "wait";
}

function logTone(kind) {
  if (/error|fail|rejected|gave-up|red-base|crash/.test(kind)) return "bad";
  if (/warning|line-down|held|offline|fallback|no-model|resume/.test(kind)) return "warn";
  if (/shipped|line-up|released|ready/.test(kind)) return "good";
  return "";
}

/** True when a section's data differs from what is on the page: unchanged sections keep their focus and scroll. */
function changed(section, value) {
  const json = JSON.stringify(value ?? null);
  if (rendered.get(section) === json) return false;
  rendered.set(section, json);
  return true;
}

function kpi(label, value, note, mood) {
  const box = el("div", mood ? `kpi ${mood}` : "kpi");
  box.append(el("span", "label", label), el("strong", "", value));
  if (note) box.append(el("span", "note", note));
  return box;
}

const count = (items, statuses) => items.filter((item) => statuses.includes(item.status)).length;

function timeKpi(night, now) {
  if (night.phase === "done") return kpi("Finished", clock(night.finishedAt), `on shift from ${clock(night.startedAt)}`, "good");
  const left = Date.parse(night.endAt) - now;
  return kpi("Time left", left > 0 ? duration(left) : "past its end", `the night ends ${clock(night.endAt)}`);
}

function lineKpi(line) {
  if (line.down) return kpi("Line to SonarQube", "down", `since ${clock(line.since)}: the crew works on this machine and holds what it cannot send`, "bad");
  const note = line.outages ? `back up after ${plural(line.outages, "outage")} tonight` : "no outage tonight";
  return kpi("Line to SonarQube", "up", note, "good");
}

function crewKpi(night) {
  const crew = night.crew;
  const restarts = crew.restarts ? `${plural(crew.restarts, "restart")}, resumed each time` : "no restarts";
  if (crew.running) return kpi("Crew", "on shift", restarts, "good");
  if (night.phase === "done") return kpi("Crew", "off shift", restarts);
  return kpi("Crew", "not running", "the Supervisor restarts it, or night-shift start resumes the night", "bad");
}

function renderHeader(state) {
  const night = state.night;
  byId("subtitle").textContent = night
    ? `${state.project} · night ${night.id} · on shift ${clock(night.startedAt)} to ${clock(night.endAt)}`
    : `${state.project} · no night on record yet. Start one with night-shift start, or watch one with night-shift demo --serve.`;
  byId("simulated").hidden = !night?.simulated;
  byId("on-this-machine").hidden = Boolean(night?.simulated);
  const at = night ? PHASES.indexOf(night.phase) : -1;
  for (const step of byId("phases").children) {
    const index = PHASES.indexOf(step.dataset.phase);
    let mark = "";
    if (index < at) mark = "past";
    else if (index === at) mark = "now";
    step.className = mark;
    if (mark === "now") step.setAttribute("aria-current", "step");
    else step.removeAttribute("aria-current");
  }
}

function renderKpis(state) {
  const night = state.night;
  const waiting = state.orders.filter((order) => order.status === "waiting").length;
  const ordersKpi = kpi("Orders waiting", String(waiting), "taken first at the next night", waiting ? "warn" : "");
  if (!night) {
    byId("kpis").replaceChildren(kpi("Night", "none yet", "night-shift start begins one"), ordersKpi);
    byId("kpis").classList.add("two");
    return;
  }
  byId("kpis").classList.remove("two");
  const items = night.items;
  const ready = count(items, READY);
  const held = count(items, WAITING);
  const needs = count(items, NEEDS_A_PERSON);
  byId("kpis").replaceChildren(
    timeKpi(night, Date.parse(state.now)),
    kpi("Ready for review", String(ready), `of ${plural(items.length, "item")} taken on`, ready ? "good" : ""),
    kpi("Waiting", String(held), "held for the line, or for SonarQube's gate", held ? "warn" : ""),
    kpi("Needs a person", String(needs), "rejected, gate failed, or a crew error", needs ? "bad" : ""),
    lineKpi(night.line),
    crewKpi(night),
    kpi("Drills", String(night.drills), night.drills ? "plugs pulled tonight" : "no plug pulled tonight"),
    ordersKpi,
  );
}

function cell(text) {
  return el("td", "", text);
}

function linkCell(href, text, fallback) {
  const td = el("td");
  if (href) td.append(link(href, text));
  else td.textContent = fallback;
  return td;
}

/** A local branch by its last part, with the whole name on hover; the note under the item names it in full. */
function branchCell(pr) {
  if (!pr) return cell("—");
  const td = el("td");
  td.title = pr.branch;
  td.append(el("code", "", pr.branch.split("/").pop()));
  return td;
}

/** The status words without their leading emoji: the pill's square already carries the tone. */
const plainStatus = (text) => String(text ?? "").replace(/^[^\p{L}\p{N}]+/u, "");

function itemRow(item) {
  const what = el("td");
  what.append(el("span", "", item.label));
  if (item.note) what.append(el("small", "", item.note));
  const status = el("td");
  status.append(el("span", `pill ${tone(item.status)}`, plainStatus(item.statusText)));
  const where = item.pr?.url ? linkCell(item.pr.url, item.pr.label, "") : branchCell(item.pr);
  const receipt = linkCell(item.receipt && `/receipts/${encodeURIComponent(item.receipt)}`, "receipt", "—");
  const row = el("tr");
  row.append(what, status, cell(item.attempts), where, receipt);
  return row;
}

const planText = (night) => night.plan?.sentence ?? "The Dispatcher is still planning.";

function renderWork(night) {
  const items = night ? night.items : [];
  byId("plan").textContent = night ? planText(night) : "";
  byId("items").replaceChildren(...items.map(itemRow));
  byId("no-items").hidden = items.length > 0;
  const skipped = night?.plan?.skipped ?? [];
  byId("skipped-box").hidden = skipped.length === 0;
  byId("skipped-title").textContent = `Left for people (${skipped.length})`;
  byId("skipped").replaceChildren(
    ...skipped.map((s) => {
      const li = el("li");
      li.append(el("b", "", s.label), document.createTextNode(`: ${s.reason}`));
      return li;
    }),
  );
}

function say(text, mood) {
  const message = byId("order-msg");
  message.textContent = text;
  message.className = mood ? `msg ${mood}` : "msg";
}

async function post(path, body) {
  const response = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Night-Shift-Token": token },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  return { ok: response.ok, data };
}

async function takeBack(order, button) {
  button.disabled = true;
  try {
    const { ok, data } = await post(`/api/orders/${order.id}/cancel`, {});
    if (ok) say(`Order ${order.id} is taken back.`, "good");
    else say(data.error || "The control room refused.", "bad");
    await refresh();
  } catch {
    say("The control room did not answer; look at the list once the page is live again.", "bad");
  } finally {
    button.disabled = false;
  }
}

/** The first click arms the button and the second takes the order back; left alone for four seconds, it disarms. */
function onTakeBack(order, button) {
  if (button.classList.contains("armed")) {
    takeBack(order, button);
    return;
  }
  button.classList.add("armed");
  button.textContent = "Sure? Click again";
  setTimeout(() => {
    button.classList.remove("armed");
    button.textContent = "Take back";
  }, 4000);
}

function orderItem(order) {
  const li = el("li");
  li.append(el("span", "id", `#${order.id}`), el("span", "text", order.text));
  if (order.cancellable) {
    const button = el("button", "quiet", "Take back");
    button.type = "button";
    button.addEventListener("click", () => onTakeBack(order, button));
    li.append(button);
  } else li.append(el("span"));
  const where = order.line ? `${order.path}:${order.line}` : order.path;
  const state = el("span", "state", `${order.statusText} · `);
  state.append(el("span", "where", where));
  li.append(state);
  return li;
}

function renderOrders(orders) {
  byId("orders").replaceChildren(...[...orders].reverse().map(orderItem));
}

let latestEvents = [];
let frozenEvents = null;

function renderLog() {
  const source = frozenEvents ?? latestEvents;
  const query = byId("log-search").value.trim().toLowerCase();
  const filter = byId("log-filter").value;
  const events = source.filter(({ actor, kind, message }) => {
    const tone = logTone(kind);
    if (filter === "attention" ? !["warn", "bad"].includes(tone) : filter && filter !== tone) return false;
    return !query || [actor, kind, message].some((field) => field.toLowerCase().includes(query));
  });
  const box = byId("log");
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 24;
  box.replaceChildren(
    ...events.map((event) => {
      const li = el("li", logTone(event.kind));
      const time = el("time", "", clock(event.at, true));
      time.dateTime = event.at;
      li.append(time, el("span", "actor", event.actor), el("span", "text", event.message));
      return li;
    }),
  );
  if (atBottom) box.scrollTop = box.scrollHeight;
  byId("log-empty").hidden = !source.length || events.length > 0;
  const count = source.length ? `${events.length} of ${plural(source.length, "line")}` : "nothing yet";
  byId("log-note").textContent = frozenEvents ? `Paused · ${count}` : count;
}

function renderLinks(night) {
  const links = [];
  if (night?.report) links.push(link("/report", "Morning report"));
  if (night) links.push(link("/log", "The whole night log"));
  byId("links").replaceChildren(...links);
  byId("nav-report").hidden = !night?.report;
}

// Replay only the recorded prefix of each selected item's attempts.
function replayPolicy(items, budget, cap) {
  const result = { budget, cap, risk: 0, ready: 0, attempts: 0, seconds: 0, unknown: 0, changes: [] };
  for (const item of items) {
    const fits = result.risk + item.risk <= budget;
    const tries = fits ? Math.min(cap, item.attempts) : 0;
    if (fits) result.risk += item.risk;
    result.attempts += tries;
    for (let i = 0; i < tries; i++) {
      const seconds = item.attemptSeconds[i];
      if (Number.isFinite(seconds)) result.seconds += seconds;
      else result.unknown++;
    }
    const ready = READY.includes(item.status);
    if (fits && tries === item.attempts) {
      if (ready && tries > 0) result.ready++;
    } else {
      result.changes.push({ label: item.label, ready, reason: fits ? "attempt limit" : "risk budget" });
    }
  }
  return result;
}

function renderVariant(id, title, result, total) {
  const meter = el("meter");
  meter.max = total;
  meter.value = result.ready;
  meter.setAttribute("aria-label", "Ready fixes retained");
  const row = (label, value) => {
    const line = el("p");
    line.append(el("span", "", label), el("b", "", value));
    return line;
  };
  byId(id).replaceChildren(el("b", "", title), el("strong", "", result.ready + " ready"), meter,
    row("Risk used", result.risk), row("Attempts", result.attempts),
    row("Tirion time", Math.round(result.seconds) + (result.unknown ? " s + unknown" : " s")));
}

function setupReplay(night) {
  const items = night?.items ?? [];
  const panel = byId("replay");
  panel.hidden = night?.phase !== "done" || !items.some((item) => item.attempts);
  if (panel.hidden) return;

  const risk = byId("risk-limit");
  const tries = byId("try-limit");
  const total = items.reduce((sum, item) => sum + item.risk, 0);
  const maximum = items.reduce((max, item) => Math.max(max, item.attempts), 1);
  const baseline = replayPolicy(items, total, maximum);
  risk.max = String(total);
  tries.max = String(maximum);
  tries.disabled = maximum === 1;
  byId("replay-tag").textContent = (night.simulated ? "DEMO" : "RECORDED") + " / A/B REPLAY";
  renderVariant("replay-a", "A · Recorded", baseline, items.length);

  let candidate;
  function update() {
    candidate = replayPolicy(items, risk.valueAsNumber, tries.valueAsNumber);
    byId("risk-value").textContent = risk.value + " / " + total;
    byId("try-value").textContent = tries.value;
    renderVariant("replay-b", "B · Replay", candidate, items.length);
    const lost = baseline.ready - candidate.ready;
    const saved = baseline.attempts - candidate.attempts;
    byId("replay-summary").textContent = (lost ? plural(lost, "ready fix", "ready fixes") + " lost" : "Same ready count")
      + " · " + (saved ? plural(saved, "attempt") + " removed" : "same attempt count");
    byId("replay-detail").textContent = plural(candidate.changes.length, "item") + " affected";
    byId("replay-list").replaceChildren(...candidate.changes.map((entry) =>
      el("li", "", entry.label + " — " + entry.reason + (entry.ready ? " (ready fix lost)" : ""))));
    byId("replay-detail").parentElement.hidden = !candidate.changes.length;
  }
  function select(budget, cap) {
    risk.value = String(budget);
    tries.value = String(cap);
    update();
  }
  risk.oninput = tries.oninput = update;
  byId("replay-reset").onclick = () => select(total, maximum);
  // Skipping an expensive item may make room for several later fixes. Sweep every
  // combination instead of assuming a higher budget always improves the result.
  const policies = [];
  const winners = new Map();
  const sweep = byId("sweep");
  sweep.replaceChildren();
  const cost = total * maximum * (items.length + baseline.attempts);
  if (cost <= 200000) {
    for (let budget = 1; budget <= total; budget++) {
      for (let cap = 1; cap <= maximum; cap++) {
        const { ready, risk, attempts, seconds, unknown } = replayPolicy(items, budget, cap);
        const policy = { budget, cap, ready, risk, attempts, seconds, unknown };
        policies.push(policy);
        const previous = winners.get(ready);
        if (!previous || attempts < previous.attempts) winners.set(ready, policy);
      }
    }
  }
  byId("sweep-note").textContent = policies.length
    ? plural(policies.length, "policy", "policies") + " tested · Fewest attempts for each ready count, then lowest budget"
    : "Large shift · Use the sliders to compare individual policies.";
  for (const [ready, policy] of [...winners].sort(([a], [b]) => a - b)) {
    const button = el("button", "quiet", ready + " ready · " + plural(policy.attempts, "attempt"));
    button.type = "button";
    button.onclick = () => select(policy.budget, policy.cap);
    sweep.append(button);
  }
  const best = byId("replay-best");
  const winner = winners.get(baseline.ready);
  best.hidden = !baseline.ready || !winner;
  best.onclick = () => select(winner.budget, winner.cap);
  byId("replay-save").onclick = () => {
    const data = { kind: "historical-replay", night: night.id, simulated: night.simulated, baseline, candidate, policies };
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
    const anchor = el("a");
    anchor.href = url;
    anchor.download = "night-shift-" + night.id + "-replay.json";
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  select(total, 1);
}

function render(state) {
  renderHeader(state);
  renderKpis(state);
  updateAsk(state);
  const night = state.night;
  if (changed("replay", night && [night.id, night.phase, night.items])) setupReplay(night);
  if (changed("work", night && { items: night.items, plan: night.plan })) renderWork(night);
  if (changed("orders", state.orders)) renderOrders(state.orders);
  if (changed("log", state.events)) {
    latestEvents = state.events;
    if (!frozenEvents) renderLog();
  }
  if (changed("links", night && { id: night.id, report: night.report })) renderLinks(night);
}

function live(mood, text) {
  byId("live").className = `live ${mood}`;
  byId("live-text").textContent = text;
}

byId("log-search").addEventListener("input", renderLog);
byId("log-filter").addEventListener("change", renderLog);
byId("log-reset").addEventListener("click", () => {
  byId("log-search").value = "";
  byId("log-filter").value = "";
  renderLog();
});
byId("log-pause").addEventListener("click", ({ currentTarget }) => {
  frozenEvents = frozenEvents ? null : latestEvents;
  currentTarget.setAttribute("aria-pressed", String(Boolean(frozenEvents)));
  currentTarget.textContent = frozenEvents ? "Resume log" : "Pause log";
  renderLog();
});

async function refresh() {
  if (polling) return;
  polling = true;
  try {
    const response = await fetch("/api/state", { cache: "no-store", signal: AbortSignal.timeout(10000) });
    if (response.status === 401) {
      live("off", "signed out: open the link night-shift serve printed");
      return;
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    render(await response.json());
    live("on", `live · ${clock(new Date().toISOString(), true)}`);
  } catch {
    live("off", "not answering: is night-shift serve still running?");
  } finally {
    polling = false;
  }
}

async function loadFiles() {
  try {
    const response = await fetch("/api/files");
    if (!response.ok) return;
    const { files } = await response.json();
    byId("files").replaceChildren(
      ...files.map((path) => {
        const option = el("option");
        option.value = path;
        return option;
      }),
    );
  } catch {
    // The suggestions are a convenience: the form works without them.
  }
}

function updateCount() {
  byId("order-count").textContent = `${byId("order-text").value.length} / ${MAX_ORDER}`;
}

async function leaveOrder(event) {
  event.preventDefault();
  const form = event.currentTarget;
  if (!form.reportValidity()) return;
  const submit = byId("order-submit");
  submit.disabled = true;
  try {
    const line = byId("order-line").value;
    const body = { text: byId("order-text").value, file: byId("order-file").value, line: line ? Number(line) : null };
    const { ok, data } = await post("/api/orders", body);
    if (!ok) {
      say(data.error || "The control room refused the order.", "bad");
      return;
    }
    say(`Order ${data.order.id} is in. The crew takes it first at the next night.`, "good");
    form.reset();
    updateCount();
    await refresh();
  } catch {
    say("The control room did not answer, so the order may not be in; look at the list once the page is live again.", "bad");
  } finally {
    submit.disabled = false;
  }
}

/** The menu marks the part of the page in view, or the top of the page when none of its parts is. */
/** The bar casts its hard shadow once the page moves under it. */
function followScroll() {
  const bar = document.querySelector(".topbar");
  const update = () => bar.classList.toggle("scrolled", window.scrollY > 8);
  window.addEventListener("scroll", update, { passive: true });
  update();
}

function followSections() {
  const links = [...byId("nav").querySelectorAll('a[href^="#"]')];
  const inView = new Map();
  const mark = () => {
    const current = links.find((a) => inView.get(a.hash.slice(1))) ?? links[0];
    for (const a of links) {
      a.classList.toggle("active", a === current);
      if (a === current) a.setAttribute("aria-current", "location");
      else a.removeAttribute("aria-current");
    }
  };
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) inView.set(entry.target.id, entry.isIntersecting);
      mark();
    },
    { rootMargin: "-110px 0px -55% 0px" },
  );
  for (const a of links) {
    const section = byId(a.hash.slice(1));
    if (section) observer.observe(section);
  }
}

byId("order-form").addEventListener("submit", leaveOrder);
byId("order-text").addEventListener("input", updateCount);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refresh();
});
setInterval(() => {
  if (!document.hidden) refresh();
}, POLL_MS);
followSections();
followScroll();
loadFiles();
refresh();
