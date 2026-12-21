"use strict";
const $ = id => document.getElementById(id);
const token = document.querySelector('meta[name="night-shift-token"]').content;
const names = { history: "History only", flat: "Visible files", layered: "Layered restore" };
const layers = { "index.json": "staging", "work.json": "edits", "drafts.json": "drafts" };
const title = r => r.omit ? "Without " + layers[r.omit] : names[r.strategy];
const tag = r => r.mask === null ? "Local package" : "Case " + String(r.mask).padStart(2, "0");
const flags = ["Staged", "Edited again", "Deleted", "Draft"];
const modes = ["lab", "salvage", "evidence", "room"];
let state = {};
let selected = 1;
let caseId = 15;
let generation = 0;
let rescueContext;
function updateRescueContext(value) {
  rescueContext = value;
  $("rescueEvidence").hidden = !value;
  $("noEvidence").hidden = !!state.run || !!value;
  $("rescueNote").textContent = value ? value.gaps : "";
  $("rescueRecord").textContent = value ? JSON.stringify(value.receipt, null, 2) : "";
}
$("exportRescue").onclick = () => $("saveProof").click();
let timer;

function node(type, text, cls) {
  const el = document.createElement(type);
  if (text != null) el.textContent = String(text);
  if (cls) el.className = cls;
  return el;
}

function setStatus(id, value, type) {
  $(id).textContent = value;
  $(id).classList.toggle("good", type === true);
  $(id).classList.toggle("bad", type === false);
}

function switchView() {
  const active = modes.includes(location.hash.slice(1)) ? location.hash.slice(1) : "lab";
  for (const el of document.querySelectorAll("main > .intro, main > .ribbon, main > #err")) {
    el.classList.toggle("rescueHidden", active === "salvage");
  }
  for (const id of modes) $(id).hidden = active !== id;
  for (const link of document.querySelectorAll("nav a")) {
    if (link.hash === "#" + active) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
}
addEventListener("hashchange", switchView);
switchView();

function getResult(i = selected, mask = caseId) {
  const run = state.run;
  const plan = run?.plans[i];
  return plan && run.results.find(r => r.mask === mask && r.strategy === plan.strategy && r.omit === (plan.omit ?? null));
}

function table(headers, rows) {
  const el = node("table");
  const head = el.createTHead().insertRow();
  for (const header of headers) head.append(node("th", header));
  const body = el.createTBody();
  for (const row of rows) {
    const tr = body.insertRow();
    for (const value of row) tr.insertCell().append(value instanceof Node ? value : document.createTextNode(String(value)));
  }
  return el;
}

function explain(r) {
  if (!r) return "Waiting for the selected restore.";
  const c = r.verdict.checks;
  if (!c.head) return "The commit or active branch changed. Check the receipt before continuing.";
  if (!c.index && c.files) return "The visible files match, but Git would commit different content.";
  if (!c.deletions) return "An intentionally deleted file came back. Inspect the missing workspace changes.";
  if (!c.index) return "The staged changes differ. Compare the two index trees below.";
  if (!c.drafts) return "An approved draft was lost, changed or staged.";
  if (!c.files) return "The staging area matches, but the working files differ.";
  return "HEAD, staged content, working files, selected drafts and deletions match.";
}

function renderComparison() {
  const r = getResult();
  const checks = r?.verdict.checks;
  $("ref").textContent = r ? tag(r) + "  /  " + title(r) + "  /  " + r.durationMs + " ms" : "Workspace comparison";
  $("verdict").textContent = !r ? "Waiting for results" : r.verdict.exact ? "Exact workspace match" :
    checks.files && !checks.index ? "Same files, different next commit" : "Workspace differs";
  $("why").textContent = explain(r);
  $("smoke").hidden = r?.smoke == null;
  setStatus("smoke", r?.smoke ? "✓ Price check passed" : "Price check failed", r?.smoke);
  $("before").textContent = r?.verdict.expectedTree.slice(0, 10) ?? "—";
  $("after").textContent = r?.verdict.tree.slice(0, 10) ?? "—";
  setStatus("equal", !r ? "" : checks.index ? "Match" : "Mismatch", checks?.index);
  $("comparison").replaceChildren();
  if (!r) return;
  if (r.expected && r.observed) {
    const fields = [["Staged price", "staged"], ["Working price", "visible"], ["retired.txt", "retired"], ["draft.txt", "draft"]];
    const display = v => typeof v === "boolean" ? v ? "Present" : "Absent" : v;
    const rows = fields.map(([name, key]) => {
      const same = r.expected[key] === r.observed[key];
      return [name, display(r.expected[key]), display(r.observed[key]), node("span", same ? "Match" : "Differs", same ? "good" : "bad")];
    });
    $("comparison").append(table(["Property", "Source", "Restore", "Result"], rows));
  } else {
    const labels = { head: "HEAD and branch", index: "Next commit tree", files: "Visible files", deletions: "Deletions", drafts: "Drafts" };
    $("comparison").append(table(["Property", "Result"], Object.entries(checks).map(([key, ok]) =>
      [labels[key], node("span", ok ? "Match" : "Differs", ok ? "good" : "bad")])));
  }
  $("receipt").value = String(state.run.results.indexOf(r));
  receipt();
}

function select(i, mask) {
  selected = i;
  caseId = mask;
  if (mask !== null) $("mask").value = String(mask);
  renderSelection();
}

function renderSelection() {
  const run = state.run;
  if (!run) return;
  $("trial").textContent = caseId === null ? "Run synthetic case" : "Replay case";
  $("conditions").replaceChildren(...flags.map((name, i) => node("span", name, Number($("mask").value) & (1 << i) ? "" : "off")));
  const buttons = run.plans.map((plan, i) => {
    const total = state.summary.rows[i];
    const btn = node("button", null, "method");
    const header = node("span", null, "methodhead");
    const current = getResult(i);
    const verdict = !current ? node("span", "…", "mono") : node("span", current.verdict.exact ? "Exact" : "Differs", current.verdict.exact ? "good" : "bad");
    header.append(node("span", String.fromCharCode(65 + i), "id"), node("strong", title(plan)), verdict);
    btn.append(header, node("span", total.total ? total.exact + "/" + total.total + " exact · " + total.medianMs + " ms median" : "Awaiting measurement", "mono"));
    btn.setAttribute("aria-pressed", String(i === selected));
    btn.onclick = () => select(i, caseId);
    return btn;
  });
  $("methods").replaceChildren(...buttons);
  $("legend").textContent = run.kind === "omissions" ? "Each trial skips one restore layer. The original package stays intact." :
    "A restores HEAD. B also restores visible files. C preserves the staging area separately.";
  $("matrix").hidden = run.cases.length < 2;
  if (!$("matrix").hidden) {
    const masks = [...run.cases].reverse();
    const matrix = run.plans.map((plan, i) => [title(plan), ...masks.map(m => {
      const result = getResult(i, m);
      const btn = node("button", !result ? "·" : result.verdict.exact ? "✓" : "×", result && !result.verdict.exact ? "bad" : "");
      btn.setAttribute("aria-label", title(plan) + " case " + m + " " + (!result ? "pending" : result.verdict.exact ? "exact" : "differs"));
      btn.setAttribute("aria-pressed", String(i === selected && caseId === m));
      btn.onclick = () => select(i, m);
      return btn;
    })]);
    $("matrix").replaceChildren(node("h3", "All 16 cases"), node("p", "Select a result to inspect the original and recovered state."), table(["Strategy", ...masks], matrix));
  }
  renderComparison();
}

function receipt() {
  const row = state.run?.results[Number($("receipt").value)];
  $("record").textContent = row ? JSON.stringify(row, null, 2) : "Waiting for a completed restore.";
}

function evidence(run, summary) {
  $("metadata").textContent = [run.id, run.git, run.started, "Resumes " + run.resumes, "Reused " + run.previousResults].filter(Boolean).join(" · ");
  $("summary").textContent = summary.verdict;
  $("totals").replaceChildren(table(["Method", "Exact", "Visible", "Staged", "Returned", "Drafts lost", "False greens", "Median"],
    summary.rows.map((r, i) => [title(run.plans[i]), r.exact + "/" + r.total, r.visible, r.staged, r.returned + "/" + r.deletions,
      r.draftsLost + "/" + r.drafts, r.smokeTests ? r.falseGreen : "—", r.medianMs == null ? "—" : r.medianMs + " ms"])));
  $("scope").textContent = run.cases[0] === null ? "No application code was run. Receipts include private paths and Git identifiers. Keep exports private." :
    "A false green passes the positive-integer price check but differs from the original workspace. Timings cover restore and verification.";
  $("examples").hidden = !summary.examples.length;
  $("examples").replaceChildren(node("h3", "Smallest failing cases"), node("p", "Fewest changes needed to reproduce each mismatch among the 16 cases."));
  for (const item of summary.examples) {
    const b = node("button", names[item.strategy] + " · " + item.field + " · case " + item.mask);
    b.onclick = () => {
      select(run.plans.findIndex(p => p.strategy === item.strategy), item.mask);
      location.hash = "lab";
    };
    $("examples").append(b);
  }
  const previous = $("receipt").value;
  $("receipt").replaceChildren(...run.results.map((r, i) => new Option(tag(r) + " · " + title(r), String(i))));
  if (previous) $("receipt").value = previous;
  receipt();
}

function render(data) {
  const run = data.run;
  const changed = run?.id !== state.run?.id;
  state = data;
  $("recoveryEvidence").hidden = !run;
  $("noEvidence").hidden = !!run || !!rescueContext;
  const local = run?.cases[0] === null;
  $("source").textContent = local ? "Selected local package" : "Synthetic data  /  real Git restores";
  $("real").hidden = !data.hasPackage;
  $("omit").hidden = local && !data.hasPackage;
  $("trial").title = "Use the selected synthetic case";
  $("stop").hidden = !data.busy;
  $("resume").hidden = !run || data.busy || run.status === "complete";
  for (const b of document.querySelectorAll("[data-job]")) b.disabled = data.busy;
  $("run").hidden = data.busy;
  $("err").hidden = !data.failure && !run?.error;
  $("err").textContent = run?.error || data.failure || "";
  if (!run) {
    $("phase").textContent = "Ready";
    $("count").textContent = "Choose a synthetic case to begin";
    return;
  }
  if (changed) {
    caseId = run.cases[0];
    if (!local) $("mask").value = String(caseId);
    selected = local ? 2 : 1;
    $("trial").textContent = caseId === null ? "Run synthetic case" : "Replay case";
  }
  const count = run.results.length;
  const total = run.plans.length * run.cases.length;
  $("phase").textContent = data.failure ? "Worker stopped" : run.phase;
  $("progress").max = total;
  $("progress").value = count;
  $("count").textContent = count + " / " + total + " restores";
  if (run.status === "complete") {
    const falseGreen = run.results.filter(r => r.falseGreen).length;
    $("lede").textContent = local ? data.summary.verdict : falseGreen + " of " + count + " restores passed the price check while losing workspace state.";
  } else $("lede").textContent = "Reconstructing isolated Git workspaces and comparing the results.";
  evidence(run, data.summary);
  renderSelection();
}

async function request(kind) {
  clearTimeout(timer);
  const current = ++generation;
  const options = kind ? { method: "POST", headers: { "Content-Type": "application/json", "X-Night-Shift-Token": token },
    body: JSON.stringify({ kind, mask: Number($("mask").value) }) } : {};
  try {
    const response = await fetch("/api/recovery", options);
    if (current !== generation) return;
    if (!response.ok) throw new Error(response.status === 401 ? "Open the private link printed by Night Shift." : (await response.json()).error);
    const next = await response.json();
    if (current !== generation) return;
    if (JSON.stringify(next) !== JSON.stringify(state) || !$("err").hidden) render(next);
  } catch (error) {
    $("err").hidden = false;
    $("err").textContent = error.message;
  } finally {
    if (current === generation) timer = setTimeout(() => request(), state.busy ? 500 : 3500);
  }
}

function save(report) {
  if (!state.run) return;
  const file = report ? state.summary.report : JSON.stringify(state.run, null, 2);
  const url = URL.createObjectURL(new Blob([file], { type: report ? "text/markdown" : "application/json" }));
  const a = node("a");
  a.href = url;
  a.download = "stillgone-" + state.run.id + (report ? ".md" : ".json");
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function reply(command) {
  const current = getResult();
  const li = node("li");
  const rescueCommand = command === "@inspector gaps" || command === "@scout copies";
  const responses = {
    "@inspector gaps": () => rescueContext?.gaps ?? "Open Rescue and run a rehearsal first.",
    "@scout copies": () => rescueContext?.copies ?? "Open Rescue and run a rehearsal first.",
    "@inspector explain": () => explain(current),
    "@scout inventory": () => current ? current.deleted + " expected deletions and " + current.drafts + " approved drafts." : "Select a result.",
    "@scribe summary": () => state.summary?.verdict ?? "Run an experiment first.",
    "@restorer replay": () => {
      if (state.busy) return "A run is already active.";
      if (!current) return "Select a completed result.";
      if (current.mask === null && !state.hasPackage) return "Reopen with --package to replay a local restore.";
      if (current.mask !== null) $("mask").value = String(current.mask);
      request(state.run.kind === "omissions" ? "omissions" : current.mask === null ? "package" : "case");
      return "Replay requested. Follow progress in the recovery lab.";
    },
  };
  const text = Object.hasOwn(responses, command) ? responses[command]() : "Choose a local command above.";
  li.append(node("b", command + (rescueCommand ? " · Rescue" : current ? " · " + tag(current) + " / " + title(current) : "")), node("div", text));
  $("messages").prepend(li);
}

for (let i = 0; i < 16; i++) $("mask").add(new Option("Case " + String(i).padStart(2, "0"), String(i)));
$("mask").value = "15";
$("mask").onchange = () => {
  const value = Number($("mask").value);
  if (state.run?.cases.includes(value)) select(selected, value);
  else {
    $("conditions").replaceChildren(...flags.map((name, i) => node("span", name, value & (1 << i) ? "" : "off")));
    $("trial").textContent = "Run case " + value;
  }
};
for (const button of document.querySelectorAll("[data-job]")) button.onclick = () => request(button.dataset.job);
$("stop").onclick = () => request("stop");
$("resume").onclick = () => request("resume");
$("receipt").onchange = receipt;
$("markdown").onclick = () => save(true);
$("export").onclick = () => save(false);
for (const command of ["@inspector gaps", "@scout copies", "@inspector explain", "@scout inventory", "@scribe summary", "@restorer replay"]) {
  const button = node("button", command);
  button.onclick = () => reply(command);
  $("shortcuts").append(button);
  $("commands").append(new Option(command));
}
$("ask").onsubmit = event => {
  event.preventDefault();
  reply($("question").value.trim());
  $("question").value = "";
};
request();
