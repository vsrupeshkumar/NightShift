"use strict";
const byId = id => document.getElementById(id);
const toggles = [...document.querySelectorAll("#replay input")];
const methods = [...document.querySelectorAll("#replay button")];
let selected = "flat";

function display(cases) {
  const mask = toggles.reduce((n, el) => n + (el.checked ? Number(el.value) : 0), 0);
  const rows = cases.filter(r => r.strategy === selected);
  const r = rows.find(row => row.mask === mask);
  for (const method of methods) method.setAttribute("aria-pressed", String(method.dataset.method === selected));
  const verdict = r.exact ? "Every checked property matched." :
    r.stagedTree !== r.originalTree ? "The next staged tree changed." : "The recovered workspace differs.";
  byId("conclusion").textContent = (r.smoke ? "Price check passed. " : "Price check failed. ") + verdict;
  const table = byId("observed");
  table.replaceChildren();
  const format = x => typeof x === "boolean" ? x ? "Present" : "Absent" : String(x);
  for (const [label, key] of [["Staged price", "staged"], ["Visible price", "visible"], ["Retired file", "retired"], ["Draft", "draft"]]) {
    const tr = table.insertRow();
    tr.insertCell().textContent = label;
    tr.insertCell().textContent = format(r.expected[key]);
    tr.insertCell().textContent = format(r.observed[key]);
    if (r.expected[key] !== r.observed[key]) tr.className = "diff";
  }
  byId("score").textContent = rows.filter(row => row.exact).length + " of " + rows.length +
    " cases matched exactly with this method. This restore took " + r.durationMs + " ms.";
}

fetch("cases.json").then(response => response.json()).then(({ cases, at, git }) => {
  byId("origin").textContent = "Recorded synthetic run · " + at.slice(0, 10) + " · " + git + ".";
  for (const el of toggles) el.onchange = () => display(cases);
  for (const el of methods) el.onclick = () => { selected = el.dataset.method; display(cases); };
  display(cases);
  byId("loading").hidden = true;
  byId("experiment").hidden = false;
}).catch(() => {
  byId("loading").textContent = "The recorded observations are unavailable. Run npm run lab in the checkout to reproduce them.";
});
