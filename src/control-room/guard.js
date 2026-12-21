"use strict";
const $ = id => document.getElementById(id);
const token = document.querySelector('meta[name="night-shift-token"]').content;
const skip = new Set(), keep = new Set();
let archive, proof, busy = false, through = 0;

function el(tag, text, cls) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

function button(label, fn, pressed) {
  const b = el("button", label);
  b.disabled = busy;
  b.onclick = fn;
  if (pressed !== undefined) b.setAttribute("aria-pressed", String(pressed));
  return b;
}

function banner(title, note, tone = "") {
  $("status").textContent = title;
  $("message").textContent = note;
  $("banner").dataset.tone = tone;
}

async function api(query, preference) {
  const response = await fetch("/api/guard" + (preference ? "?compare=" + encodeURIComponent(preference) : ""), query ? { method: "POST", redirect: "error",
    headers: { "Content-Type": "application/json", "X-Night-Shift-Token": token }, body: JSON.stringify(query) } : { redirect: "error" });
  if (response.status === 429) throw new RangeError("Try again in " + response.headers.get("Retry-After") + " seconds.");
  if (!response.ok) throw new Error("Refresh the timeline and check the selected parts or key.");
  return response.json();
}

function changed() {
  proof = null;
  keep.clear();
  banner(skip.size ? "Plan changed" : "Choose a checkpoint", skip.size ?
    "Rehearse again to verify this selection." : "Select an agent or an individual checkpoint to remove.", "wait");
  render();
}

function timeline() {
  const agents = new Map();
  $("list").replaceChildren();
  for (const frame of archive.frames) {
    const { id, agent, health } = frame;
    const removed = skip.has(id), ahead = id > through;
    if (id > 1 && !ahead) {
      if (!agents.has(agent)) agents.set(agent, []);
      agents.get(agent).push(id);
    }
    const row = el("div", undefined, "entry" + (removed ? " removed" : ahead ? " excluded" : ""));
    const meta = el("div");
    const badge = el("span", health.status + " · " + health.intact.length + "/3 intact",
      "mono " + (health.status === "healthy" ? "good" : "bad"));
    badge.title = "Last restore check " + new Date(health.at).toLocaleString();
    meta.append(el("strong", id === 1 ? "Baseline" : agent), badge);
    if (frame.resilience) meta.append(el("span", frame.resilience.survives ? "All volume pairs passed" : "Volume pair failed",
      "mono " + (frame.resilience.survives ? "good" : "bad")));
    if (!archive.synthetic) meta.append(el("span", new Date(frame.at).toLocaleString(), "mono"));
    row.append(el("span", String(id).padStart(2,"0"), "dot"), meta);
    if (id === 1 || ahead) row.append(el("span", ahead ? "Later" : "Fixed", "action-label"));
    else {
      const toggle = button(removed ? (scoped() ? "Partial" : "Removed") : "Keep", () => {
        if (removed) skip.delete(id); else skip.add(id);
        changed();
      }, removed);
      toggle.setAttribute("aria-label", (removed ? "Restore" : "Remove") + " checkpoint " + id);
      row.append(toggle);
    }
    $("list").append(row);
  }
  $("agents").replaceChildren();
  if (agents.size) $("agents").append(el("span", "Remove all by", "mono"));
  for (const [name, ids] of agents) {
    const selected = ids.every(id => skip.has(id));
    $("agents").append(button(name, () => {
      for (const id of ids) { if (selected) skip.delete(id); else skip.add(id); }
      changed();
    }, selected));
  }
}

function metric(label, value) {
  const cell = el("div", undefined, "summary-cell");
  cell.append(el("strong", value), el("span", label));
  return cell;
}

function showResult() {
  const clean = proof.status === "verified";
  $("tag").textContent = clean ? "Verified in isolation" : "Stopped at #" + proof.conflicts[0].id;
  $("tag").className = "chip " + (clean ? "good" : "bad");
  $("metrics").replaceChildren(proof.partial ? metric("Partial steps", 1) : metric("Omitted steps", proof.removed.length),
    metric("Shared paths", proof.shared.length), metric("Conflicts", proof.conflicts.length));
  $("conflicts").replaceChildren();
  for (const c of proof.conflicts.slice(0, 16)) {
    const row = el("div", undefined, "alert");
    row.append(el("strong", c.path + " · " + c.layer), el("p", c.agent + " · " + c.reason));
    const choices = el("div", undefined, "actions");
    if (!proof.partial && c.layer !== "history") choices.append(button("Keep entire file", () => { keep.add(c.path); execute(); }),
      button("Also remove #" + c.id, () => { skip.add(c.id); execute(); }));
    row.append(choices);
    $("conflicts").append(row);
  }
  $("overrides").replaceChildren(...[...keep].map(path => button("Keep all edits to " + path + " ×", () => {
    keep.delete(path); execute();
  })));
  const files = new Map();
  for (const d of proof.decisions) {
    if (!files.has(d.path)) files.set(d.path, []);
    files.get(d.path).push(d);
  }
  const names = { "syntax-undo": "partially undone", "syntax-rebase": "rebased", keep: "kept", same: "unchanged", override: "retained", promote: "carried over", merge: "merged", remove: "removed" };
  $("trace").replaceChildren();
  for (const [path, decisions] of files) {
    const row = el("div", undefined, "action");
    const left = el("div");
    left.append(el("strong", path));
    const steps = [...new Set(decisions.map(d => d.agent + " " + names[d.via]))];
    left.append(el("span", steps.join("  ·  "), "sub"));
    const layers = [...new Set(decisions.map(d => ({ work: "Working", index: "Staged", head: "Commit" })[d.layer]))];
    const marker = decisions.some(d => d.via === "merge") ? "chip good" : "chip";
    row.append(left, el("span", layers.join(" + "), marker));
    $("trace").append(row);
  }
  if (Object.values(proof.counts).reduce((n,x) => n+x,0) > proof.decisions.length)
    $("trace").append(el("p", "Showing the first 500 decisions."));
  $("trees").hidden = !clean;
  if (clean) {
    const short = s => s.slice(0, 11);
    $("trees").replaceChildren(el("span", "Staged tree"), el("code", short(proof.sourceTree) + " → " + short(proof.result.tree)),
      el("span", proof.result.files + " files checked", "good"));
  }
  $("conclusion").textContent = proof.partial ? (clean ? "Verified Git state for " + proof.partial.symbol +
    (proof.partial.statement ? " · statement " + proof.partial.statement : "") + ". Run behavior checks before export." :
    "Syntax replay stopped. Review the dependency before choosing a broader rollback.") : clean ?
    "HEAD, staged entries, files and drafts matched the replay plan. Review behavior and run your project tests before adopting it." :
    "No checkout was exported. Keeping a whole file restores all turns for that path, including the removed agent’s work.";
  $("raw").textContent = JSON.stringify(proof, null, 2);
}

function clearSearch() {
  if (proof?.comparison) {
    delete proof.comparison;
    $("raw").textContent = JSON.stringify(proof, null, 2);
  }
  $("routes").replaceChildren();
  $("searchState").textContent = "";
}

$("priority").onchange = clearSearch;
$("search").onclick = async () => {
  if (busy || !proof) return;
  busy = true;
  clearSearch();
  $("searchState").textContent = "Restoring and checking each alternative…";
  render();
  try {
    const report = await api({ through, skip: [...skip], keep: [...keep] }, $("priority").value);
    $("searchState").textContent = report.candidates.length + " verified · " + report.tried + " tried · " + report.pending + " unexplored";
    for (const c of report.candidates) {
      const row = el("div", undefined, "choice");
      if (c.extra.length) row.append(el("strong", "Also remove " + c.extra.map(n => "#" + n).join(", ") + " (" + c.agents.join(", ") + ")"));
      if (c.retained.length) row.append(el("strong", "Keep all edits to " + c.retained.join(", ")));
      row.append(el("span", c.files + " files · staged tree " + c.tree.slice(0, 10), "mono"));
      for (const flag of c.flags) row.append(el("span", flag, "warning"));
      const apply = el("button", "Review this plan");
      apply.onclick = () => {
        if (busy) return;
        skip.clear(); keep.clear();
        c.plan.skip.forEach(n => skip.add(n));
        c.plan.keep.forEach(p => keep.add(p));
        execute();
      };
      row.append(apply);
      $("routes").append(row);
    }
    if (!report.candidates.length) $("routes").append(el("p", "No verified alternative found within this search. Review the conflicting turn."));
    proof.comparison = report;
  } catch (e) {
    $("searchState").textContent = e instanceof RangeError ? e.message : "No result. Check the archive and retry.";
  } finally { busy = false; render(); }
};

function scoped() {
  return archive && !archive.synthetic && $("depth").value !== "all";
}
function render() {
  $("scope").hidden = !archive || archive.synthetic;
  $("syntax").hidden = !scoped();
  $("ordinal").hidden = $("depth").value !== "statement";
  for (const field of ["depth", "source", "symbol", "statement"]) $(field).disabled = busy;
  $("compare").hidden = !proof || proof.partial !== undefined || proof.status !== "blocked" || proof.conflicts[0]?.layer === "history";
  $("priority").disabled = $("search").disabled = busy;
  if (!proof) clearSearch();
  $("play").disabled = busy || !skip.size || (scoped() && (skip.size !== 1 || !$("source").value.trim() ||
    !$("symbol").value.trim() || ($("depth").value === "statement" && (!$("statement").value || !$("statement").validity.valid))));
  $("refresh").disabled = busy;
  $("through").disabled = busy;
  $("save").hidden = !proof;
  $("result").hidden = !proof;
  $("prompt").hidden = !!proof;
  $("panel").setAttribute("aria-busy", String(busy));
  $("prompt").textContent = busy ? "Verifying snapshots in a disposable Git repository…" :
    archive?.frames.length === 1 ? "Waiting for the first change. Refresh after a checkpoint." :
    "Select checkpoints on the timeline, then rehearse the change.";
  if (archive) timeline();
  if (proof) showResult();
  else { $("tag").textContent = "Preview only"; $("tag").className = "chip"; }
}

function failed(e) {
  if (e instanceof RangeError) return banner("Request limit reached", e.message, "warn");
  banner("Rehearsal unavailable", "Refresh and check your timeline, key and storage. The original workspace was left alone.", "warn");
}

async function execute() {
  if (busy || !skip.size) return;
  busy = true;
  proof = null;
  banner("Replaying edits…", "Checking each checkpoint and the resulting Git state.", "wait");
  render();
  try {
    const target = scoped() ? { path: $("source").value.trim(), symbol: $("symbol").value.trim(),
      statement: $("depth").value === "statement" ? Number($("statement").value) : undefined } : undefined;
    proof = await api({ through, skip: [...skip], keep: [...keep], target });
    if (proof.status === "verified") banner("Rollback verified", "A fresh checkout matched the replay plan. Your original workspace is unchanged.");
    else banner("Review required", proof.partial ? "Check the selected syntax and later dependencies." : "A later change depends on an edit you removed.", "warn");
  } catch (e) { failed(e); }
  finally { busy = false; render(); }
}

async function load() {
  busy = true;
  proof = null;
  keep.clear();
  skip.clear();
  render();
  banner("Reading timeline…", "Checking the local archive.", "wait");
  try {
    archive = await api();
    $("mode").textContent = archive.synthetic ? "Guard / Simulated agent turns" : "Guard / Protected timeline";
    through = archive.synthetic ? 3 : archive.frames.length;
    $("through").replaceChildren(...archive.frames.map(f => new Option("#" + f.id + " · " + f.agent, String(f.id))));
    $("through").value = String(through);
    if (archive.synthetic) skip.add(2);
    $("footnote").textContent = archive.synthetic ? "Try #4 to include the reviewer’s conflicting price edit. These are disposable local files." :
      archive.frames.length + " / " + archive.limit + " snapshots · " + (archive.bytes / 1048576).toFixed(2) + " MiB · " +
      (archive.active ? "Active turn " + archive.active : "No active turn") + ". Refresh to see watcher updates.";
    const issues = [];
    if (!archive.synthetic && archive.devices < 3) issues.push("Storage locations share a filesystem.");
    if (archive.issue) issues.push(archive.issue + ". Latest edits may be unprotected.");
    if (archive.frames.some(f => f.health.status !== "healthy")) issues.push("Some stored checkpoints need attention.");
    $("problem").textContent = issues.join(" ");
    $("problem").hidden = !issues.length;
    banner("Timeline loaded", "Choose a checkpoint or agent to remove.", "wait");
  } catch (e) { failed(e); }
  finally { busy = false; render(); }
  if (skip.size) execute();
}

$("through").onchange = () => {
  through = Number($("through").value);
  for (const id of skip) if (id > through) skip.delete(id);
  changed();
};
for (const field of ["depth", "source", "symbol", "statement"]) $(field).oninput = changed;
$("play").onclick = execute;
$("refresh").onclick = load;
$("save").onclick = () => {
  const url = URL.createObjectURL(new Blob([JSON.stringify(proof, null, 2)], { type: "application/json" }));
  const link = el("a");
  link.href = url;
  link.download = "stillgone-replay-" + through + ".json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};
load();
