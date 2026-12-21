"use strict";

const $ = id => document.getElementById(id);
const token = document.querySelector('meta[name="night-shift-token"]').content;
const roles = ["A", "B", "C"];
const titles = ["Inventory", "Git history", "Staging area", "Working edits", "Drafts"];
const scenarios = {
  clean: ["Intact", "Each part is intact. Withhold one part and test whether the other two can restore your work."],
  scattered: ["Scattered", "A lost inventory data. B lost history data. C lost a draft block. No part is fully intact."],
  assist: ["Rescue", "The same draft block is still missing. Add a renamed editor export and reuse surviving Git data."],
  overlap: ["Overlap", "A and C lost the same draft block. Find the exact byte range that prevents recovery."],
};
let config, receipt, busy = false, scenario = "scattered", mask = 7;

function node(tag, text, cls) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (cls) element.className = cls;
  return element;
}

function banner(title, note, tone = "") {
  $("status").textContent = title;
  $("reason").textContent = note;
  $("banner").dataset.tone = tone;
}

function controls() {
  $("results").setAttribute("aria-busy", String(busy));
  $("run").disabled = busy;
  $("receipt").hidden = !receipt;
  $("proof").hidden = !receipt;
  $("pending").hidden = !!receipt;
  if (!config) return;
  $("choices").replaceChildren(...config.scenarios.map(mode => {
    const b = node("button", scenarios[mode][0]);
    b.disabled = busy;
    b.setAttribute("aria-pressed", String(mode === scenario));
    b.onclick = () => { scenario = mode; mask = 7; run(); };
    return b;
  }));
  $("scenarioText").textContent = scenarios[scenario][1];
  $("parts").replaceChildren(...roles.map((role, i) => {
    const active = Boolean(mask & (1 << i));
    const b = node("button", undefined, "method");
    b.disabled = busy;
    b.setAttribute("aria-pressed", String(active));
    b.setAttribute("aria-label", "Part " + role);
    const label = node("div");
    let detail = active ? "Selected" : "Withheld";
    const p = receipt?.proof;
    if (p && active) {
      const count = p.details.reduce((sum, row) => sum + row.counts[i], 0);
      detail = p.available.includes(role) ? count + " / " + p.total + " valid" : "Unavailable";
    }
    label.append(node("strong", i === 2 ? "Parity" : "Data " + (i + 1)), node("span", detail, "mono"));
    b.append(node("span", role, "id"), label, node("span", undefined, "toggle"));
    b.onclick = () => {
      mask ^= 1 << i;
      receipt = undefined;
      $("raw").textContent = "";
      banner("Selection changed", "Rehearse again to check this combination.");
      $("pending").textContent = "The previous result has been cleared. Choose Rehearse restore to continue.";
      controls();
      $("parts").children[i].focus();
    };
    return b;
  }));
}

function show(result) {
  const ok = result.status === "verified";
  const assisted = result.assistance?.status === "verified";
  banner(ok ? "Git restore verified" : "Recovery blocked",
    ok ? "All five files matched. The staged tree and checkout passed verification." :
      "No checkout released. At least one block has fewer than two valid pieces.", ok ? "good" : "warn");
  $("setId").textContent = "Set " + result.generation.slice(0, 10);
  const facts = [["Intact parts", result.completeParts.length + " / 3"], ["Vault blocks", (result.total - result.missing) + " / " + result.total],
    [assisted ? "Extra sources" : ok ? "Minimum parts" : "Missing blocks", assisted ? result.assistance.minimumSources[0].length : ok ? result.minimum[0].length : result.missing]];
  $("facts").replaceChildren(...facts.map(([key, value]) => {
    const div = node("div");
    div.append(node("span", key, "mono"), node("strong", value));
    return div;
  }));
  const table = node("table");
  const top = table.createTHead().insertRow();
  for (const title of ["Layer", ...roles, "Status"]) top.append(node("th", title));
  const body = table.createTBody();
  result.details.forEach((row, index) => {
    const tr = body.insertRow();
    const heading = node("td", titles[index]);
    heading.title = row.name;
    tr.append(heading);
    row.counts.forEach((count, i) => {
      const td = tr.insertCell();
      const present = result.available.includes(roles[i]);
      const cell = node("span", present ? count + "/" + row.blocks : "Off",
        "cell" + (!present ? " off" : count < row.blocks ? " lost" : ""));
      cell.title = count + " authenticated pieces out of " + row.blocks;
      td.append(cell);
    });
    const state = row.missing ? (assisted ? ["Rescued", "good"] : ["Gap", "problem"]) : row.repaired ? ["Rebuilt", "good"] :
      row.fragile ? ["No spare", "bad"] : ["Intact", "good"];
    tr.append(node("td", ...state));
  });
  $("map").replaceChildren(table);
  $("tree").textContent = ok ? result.tree.slice(0, 12) : "Unavailable";
  $("verdict").textContent = ok ? "Exact match" : "Unverified";
  $("verdict").className = ok ? "good" : "bad";
  $("plans").replaceChildren();
  if (assisted) {
    const details = result.assistance;
    $("next").textContent = "Recovered with extra evidence";
    $("advice").textContent = "Missing versions matched from selected sources: " + details.donated +
      ". Reused from surviving data: " + details.reused + ". All original digests match. Use heal with these inputs to make a fresh set.";
  } else if (ok) {
    $("next").textContent = result.fragile ? "Protect another copy now" : "Any two parts can recover this snapshot";
    $("advice").textContent = result.fragile ? result.fragile + " blocks have no spare piece. Keep " + result.essential.join(" + ") +
      " together for recovery. Use heal to write a new set." : "Choose a minimum set to verify it in a fresh Git checkout.";
    for (const plan of result.minimum) {
      const button = node("button", "Test " + plan.join(" + "));
      button.onclick = () => {
        mask = roles.reduce((bits, role, i) => plan.includes(role) ? bits | (1 << i) : bits, 0);
        run();
      };
      $("plans").append(button);
    }
  } else {
    const broken = result.details.find(row => row.missing);
    const gap = broken.gaps[0];
    if (config.synthetic && scenario === "overlap" && mask === 7) {
      const assist = node("button", "Try the editor export");
      assist.onclick = () => { scenario = "assist"; run(); };
      $("plans").append(assist);
    }
    $("next").textContent = "First missing range · " + broken.name;
    $("advice").textContent = "Bytes " + gap.offset + "–" + (gap.offset + gap.bytes - 1) + " in the serialized layer. " +
      (gap.surviving.length ? "Only " + gap.surviving.join(", ") + " survives here." : "No selected part covers this range.") +
      " Supply another valid piece from this generation.";
  }
  $("raw").textContent = JSON.stringify(receipt, null, 2);
}

async function run() {
  if (busy) return;
  busy = true;
  receipt = undefined;
  controls();
  banner("Rehearsing…", "Temporary workspace on this device.");
  $("pending").textContent = "Checking each block, reconstructing the package and verifying Git in a clean directory.";
  try {
    if (!config) {
      const info = await fetch("/api/vault");
      if (!info.ok) throw new Error("Open the private link from the terminal again.");
      config = await info.json();
      $("scenarios").hidden = !config.synthetic;
      if (!config.synthetic) scenario = "clean";
      $("origin").textContent = config.synthetic ? "Vault  /  Synthetic loss drill" : "Vault  /  Your selected parts";
      $("story").textContent = config.synthetic ?
        "The original checkout is gone. Try different losses on the same encrypted Git snapshot." :
        "This read-only rehearsal uses the key and parts chosen at launch. It never modifies your selected files.";
      controls();
    }
    const response = await fetch("/api/vault", { method: "POST", headers: {
      "Content-Type": "application/json", "X-Night-Shift-Token": token }, body: JSON.stringify({ scenario, mask }) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    receipt = { synthetic: config.synthetic, scenario, mask, proof: result };
    show(result);
  } catch (e) {
    receipt = undefined;
    banner("Rehearsal unavailable", "No result. Correct the inputs and retry.", "warn");
    $("pending").textContent = e.message;
  } finally {
    busy = false;
    controls();
  }
}

$("run").onclick = run;
$("receipt").onclick = () => {
  if (!receipt) return;
  const link = node("a");
  const url = URL.createObjectURL(new Blob([JSON.stringify(receipt, null, 2)], { type: "application/json" }));
  link.href = url;
  link.download = "vault-" + receipt.proof.generation.slice(0, 12) + ".json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};
run();
