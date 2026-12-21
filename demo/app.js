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
  const receipt = linkCell(item.receipt && `receipts/${encodeURIComponent(item.receipt)}`, "receipt", "—");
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

function onTakeBack(order) {
  sample.orders = sample.orders.filter(entry => entry.id !== order.id);
  render(sample);
  say("Demo order removed.", "good");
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
  if (night?.report) links.push(link("report.html", "Morning report"));
  if (night) links.push(link("log.txt", "The whole night log"));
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

function updateCount() {
  byId("order-count").textContent = `${byId("order-text").value.length} / ${MAX_ORDER}`;
}

let sample;
let nextId;
function leaveOrder(event) {
  event.preventDefault();
  const text = byId("order-text").value.trim();
  const path = byId("order-file").value.trim();
  if (!text || !path) return say("Enter a task and a file.", "bad");
  sample.orders.push({id: nextId++, text, path, line: byId("order-line").value || null,
    status:"waiting", statusText:"Demo only · unsaved", cancellable:true});
  event.currentTarget.reset();
  updateCount();
  render(sample);
  say("Added to this tab. Reload to reset.", "good");
}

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
// Read-only shift search. Questions and generated text stay in this tab.
function answerShift(night, question) {
  const q = question.toLowerCase().trim();
  const items = night.items;
  const ready = items.filter((item) => READY.includes(item.status));
  const attention = items.filter((item) => NEEDS_A_PERSON.includes(item.status));
  const waiting = items.filter((item) => WAITING.includes(item.status));
  const results = (title, detail, rows, target = "work") => ({ title, detail, rows, target });
  const matches = items.filter((item) =>
    [item.label, item.key, item.rule, item.pr?.branch].some((field) => field?.toLowerCase().includes(q)));
  const identifiers = q.match(/\bs\d{3,}\b|[\w./-]+\.[a-z0-9]+\b/g);
  if (matches.length || identifiers) {
    const rows = matches.length ? matches : items.filter((item) =>
      identifiers.every((id) => [item.label, item.key, item.rule].some((field) => field.toLowerCase().includes(id))));
    return results(plural(rows.length, "matching item"), rows.length ? "Recorded results for this shift." :
      "No selected item matches. Check the spelling or ask what was skipped.", rows);
  }
  if (/\b(skip\w*|deferred|excluded)\b/.test(q)) {
    const skipped = night.plan?.skipped ?? [];
    return results(night.plan ? plural(skipped.length, "skipped item") : "No plan recorded yet",
      night.plan?.sentence ?? "The plan will appear after dispatch.", skipped.map(({ label, reason }) => ({ label, note: reason })));
  }
  if (/\b(retr\w*|reattempt\w*|second try|multiple attempts)\b/.test(q)) {
    const repeated = items.filter((item) => item.attempts > 1);
    const recovered = repeated.filter((item) => READY.includes(item.status));
    return results(plural(recovered.length, "ready fix", "ready fixes") + " after multiple attempts",
      plural(repeated.length, "item") + " with more than one attempt. Counts include unsuccessful work.", repeated,
      night.phase === "done" && items.some((item) => item.attempts) ? "replay" : "work");
  }
  if (/\b(fail\w*|attention|reject\w*|blocked|wrong|errors?|broken|problems?)\b/.test(q)) {
    return results(plural(attention.length, "item") + " needing attention",
      "Rejected fixes, gate failures and errors. " + plural(waiting.length, "additional item") + " held or awaiting a gate.", attention);
  }
  if (/\b(ready|shipped|successful|passed)\b/.test(q)) {
    return results(ready.length + " of " + items.length + " ready", "Includes shipped, merged and confirmed fixes.", ready);
  }
  if (/\b(summary|summarize|happened|overview|handoff|recap)\b/.test(q)) {
    return results(ready.length + " of " + items.length + " ready · " + attention.length + " needing attention",
      "Phase: " + night.phase + ". " + (night.plan?.sentence ?? "No dispatch plan yet."), items);
  }
  return results("No matching evidence", "Try a suggested question, rule ID, branch or file name. This local search only covers the current shift.", []);
}

function draftFollowUp(item) {
  const text = byId("order-text");
  const file = byId("order-file");
  const line = byId("order-line");
  if (text.value || file.value || line.value || byId("order-submit").disabled) {
    say("Your existing order is unchanged. Finish it before drafting another.", "");
  } else {
    file.value = item.file;
    line.value = item.line ?? "";
    text.value = ("Investigate " + item.label + ". Check the previous failure, fix the underlying cause and verify the result.").slice(0, MAX_ORDER);
    updateCount();
    say("Draft only. Check the file, line and task before leaving the order.", "");
  }
  text.focus();
  byId("orders-panel").scrollIntoView({ block: "start" });
}

let askState;
let askQuestion = "";
const askInput = byId("ask-query");
const askPrompts = [...byId("ask-prompts").querySelectorAll("button")];

function updateAsk(state) {
  const night = state.night;
  if (askState?.night?.id !== night?.id) {
    askQuestion = "";
    askInput.value = "";
    byId("ask-answer").hidden = true;
    byId("ask-save").onclick = null;
  }
  askState = state;
  byId("ask-mode").textContent = night ? (night.simulated ? "Demo" : "Recorded") + " · Local search" : "Waiting for a shift";
  for (const control of [...byId("ask-form").elements, ...askPrompts]) control.disabled = !night;
  for (const button of askPrompts) button.setAttribute("aria-pressed", String(button.textContent === askQuestion));
  if (!night || !askQuestion) return;
  const answer = answerShift(night, askQuestion);
  if (!changed("answer", [night.id, askQuestion, answer]) && !byId("ask-answer").hidden) return;
  byId("ask-answer").hidden = false;
  byId("ask-title").textContent = answer.title;
  byId("ask-detail").textContent = answer.detail;
  const lines = [state.project + " · " + night.id + (night.simulated ? " · DEMO" : ""),
    state.now, askQuestion, answer.title, answer.detail, ""];
  byId("ask-sources").replaceChildren(...answer.rows.map((item) => {
    const row = el("li");
    const status = item.statusText ? plainStatus(item.statusText) + " · " + plural(item.attempts, "attempt") : "";
    row.append(el("b", "", item.label), el("span", "", status));
    if (item.note) row.append(el("p", "", item.note));
    if (item.receipt) row.append(link("receipts/" + encodeURIComponent(item.receipt), "Open receipt"));
    if (item.file && NEEDS_A_PERSON.includes(item.status)) {
      const draft = el("button", "quiet", "Draft follow-up");
      draft.type = "button";
      draft.addEventListener("click", () => draftFollowUp(item));
      row.append(draft);
    }
    lines.push([item.label, status, item.note, item.receipt].filter(Boolean).join(" · "));
    return row;
  }));
  const jump = byId("ask-jump");
  jump.href = "#" + answer.target;
  jump.textContent = answer.target === "replay" ? "Compare retry limits ↓" : "View all work ↓";
  byId("ask-save").onclick = () => {
    const url = URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/plain;charset=utf-8" }));
    const file = el("a");
    file.href = url;
    file.download = "shift-" + night.id + ".txt";
    file.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
}

function askShift(value) {
  if (!askState?.night) return;
  askInput.value = askQuestion = value.trim() || askPrompts[0].textContent;
  updateAsk(askState);
}
byId("ask-form").addEventListener("submit", (event) => {
  event.preventDefault();
  askShift(askInput.value);
});
for (const button of askPrompts) button.addEventListener("click", () => askShift(button.textContent));

followSections();
followScroll();
byId("order-submit").disabled=true;
fetch("shift.json").then(response=>response.json()).then(data=>{
  sample=data;
  nextId=1+Math.max(0,...sample.orders.map(order=>order.id));
  render(data);
  live("on","Recorded demo");
  byId("order-submit").disabled=false;
  for(const item of data.night.items) {
    const opt=el("option");
    opt.value=item.file;
    byId("files").append(opt);
  }
}).catch(()=>live("off","Sample unavailable. Reload to retry."));
