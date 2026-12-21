"use strict";

// A receipt belongs to one selection. Discard it before allowing any input change.
(() => {
  const sourceLayer = { "index.json": "Staged", "work.json": "Working", "drafts.json": "Draft",
    "history.bundle": "History", HEAD: "Commit", file: "Loose file" };
  let config, receipt, busy = false;
  let mask = 0;
  const selected = () => config.labels.filter((_, i) => mask & (1 << i));
  const name = id => id === 0 ? "Original" : selected()[id - 1];

  function controls() {
    if (!receipt) updateRescueContext(undefined);
    $("recheck").disabled = busy;
    $("allCopies").disabled = busy || !config;
    $("saveProof").hidden = !receipt;
    $("findings").hidden = !receipt;
    $("awaiting").hidden = !!receipt;
    $("rescueResult").setAttribute("aria-busy", String(busy));
    if (!config) return;
    const proof = receipt?.proof;
    let id = 0;
    const buttons = config.labels.map((label, i) => {
      const on = !!(mask & (1 << i));
      if (on) id++;
      const button = node("button", null, "method");
      button.disabled = busy;
      button.setAttribute("aria-pressed", String(on));
      button.setAttribute("aria-label", label);
      const head = node("div", null, "methodhead");
      head.append(node("span", String(i + 1).padStart(2, "0"), "id"), node("strong", label), node("span", on ? "On" : "Off", on ? "good" : "mono"));
      const hits = proof?.rows.filter(r => r.candidates.some(w => w.source === id)).length;
      const needed = proof?.essential.includes(id);
      let detail = on ? "Included in next rehearsal" : "Withheld";
      if (on && proof) {
        detail = hits ? hits + (hits === 1 ? " exact match" : " exact matches") : "No exact match";
        if (needed) detail += " · Required";
        if (!hits && !proof.tree && proof.rows[0]?.layer === "history.bundle") detail = "No matching bundle";
      }
      button.append(head, node("span", detail, needed && on ? "mono bad" : "mono"));
      button.onclick = () => choose(mask ^ (1 << i));
      return button;
    });
    $("copies").replaceChildren(...(buttons.length ? buttons : [node("p", "Only the surviving package is selected.")]));
  }

  function choose(value) {
    if (busy) return;
    mask = value;
    receipt = undefined;
    $("rescueStatus").textContent = "Selection changed. Run a fresh rehearsal to verify it.";
    $("awaiting").textContent = selected().length + " copies selected alongside the original package.";
    controls();
  }

  function show(proof) {
    const ok = proof.status === "verified";
    const bundleLost = proof.rows.some(r => r.layer === "history.bundle" && !r.via);
    const status = ok ? "Verified in a fresh Git checkout" : "Rescue blocked";
    const note = ok ? "All four artifact checksums match. The original package is unchanged." :
      bundleLost ? "Supply the original history bundle before checking file versions." :
      "Missing exact content for " + proof.missing + (proof.missing === 1 ? " version." : " versions.");
    $("rescueStatus").replaceChildren(node("strong", status, ok ? "good" : "bad"), node("span", note));
    $("damage").textContent = proof.damaged.length ? "Damaged  /  " + proof.damaged.join("  ·  ") : "All layers intact";
    $("rescueTitle").textContent = ok ? "Every version accounted for" : "Missing evidence";
    const totals = [
      ["Pieces matched", (proof.rows.length - proof.missing) + " / " + proof.rows.length],
      ["Sufficient sets", proof.sufficient + " / " + proof.combinations],
      ["Minimum copies", proof.minimum[0]?.length ?? "—"],
    ];
    $("stats").replaceChildren(...totals.map(([title, value]) => {
      const metric = node("div");
      metric.append(node("span", title, "mono"), node("strong", value));
      return metric;
    }));
    const rows = proof.rows.slice(0, 100).map(row => {
      const item = node("div", null, "trace");
      const v = row.via;
      const from = node("div");
      from.append(node("strong", sourceLayer[row.layer] + " · " + row.path), node("code", row.id.slice(0, 12)));
      const to = node("div");
      to.append(node("strong", v ? name(v.source) : "Unresolved", v ? "good" : "bad"),
        node("code", v ? [sourceLayer[v.from], v.path].filter(Boolean).join(" · ") : "Exact match required"));
      item.append(from, node("span", "←", "mono"), to);
      return item;
    });
    if (proof.rows.length > rows.length) rows.push(node("p", "The receipt lists all remaining versions."));
    $("trail").replaceChildren(...rows);
    $("treeProof").replaceChildren(node("span", "Expected tree"), node("code", proof.expectedTree.slice(0, 12)),
      node("span", "→"), node("code", proof.tree?.slice(0, 12) ?? "Unverified", ok ? "good" : "bad"));
    $("planLabel").textContent = ok ? "Rehearse a minimum set" : "What to look for";
    const choices = proof.minimum.slice(0, 8).map(set => {
      const button = node("button", set.map(name).join(" + ") || "Original only");
      button.onclick = () => {
        const keep = set.map(name);
        choose(config.labels.reduce((bits, label, i) => keep.includes(label) ? bits | (1 << i) : bits, 0));
        run();
      };
      return button;
    });
    $("choices").replaceChildren(...choices);
    const required = proof.essential.map(name).join(", ");
    $("planHelp").textContent = ok ?
      (required ? "Keep " + required + ". " : "") + "Set counts use exact content matches. Select a set to test it in Git." :
      bundleLost ? "An identical history.bundle can come from a partial copy." :
      "Try another snapshot or a renamed file with the same bytes. A matching name alone cannot recover the missing version.";
  }

  async function run() {
    if (busy) return;
    busy = true;
    receipt = undefined;
    controls();
    $("rescueStatus").textContent = "Checking the available pieces…";
    $("awaiting").textContent = "Comparing file identities, rebuilding damaged layers and checking Git in a temporary directory.";
    try {
      if (!config) {
        const info = await fetch("/api/salvage");
        if (!info.ok) throw new Error("Reopen the private lab link from your terminal.");
        config = await info.json();
        mask = (1 << config.labels.length) - 1;
        $("rescueOrigin").textContent = config.synthetic ? "Synthetic loss drill  /  Real Git restore" : "Private local rescue  /  Read-only rehearsal";
        $("incident").textContent = config.synthetic ?
          "You staged 120, edited it to 125, then lost three layers. One surviving copy has the right filename and the wrong price." :
          "Find exact versions in the sources you selected at launch. The browser only rehearses the repair.";
        controls();
      }
      const result = await fetch("/api/salvage", { method: "POST", headers: {
        "Content-Type": "application/json", "X-Night-Shift-Token": token }, body: JSON.stringify({ mask }) });
      const body = await result.json();
      if (!result.ok) throw new Error(body.error);
      show(body.proof);
      receipt = body;
      const p = body.proof;
      const missing = p.rows.filter(row => !row.via);
      const first = missing[0];
      const gaps = first ? missing.length + " unresolved. First missing piece is " + sourceLayer[first.layer] +
        " · " + first.path + " (" + first.id.slice(0, 12) + ")." :
        "Verified all four artifacts and staged tree " + p.tree.slice(0, 12) + " in a fresh checkout.";
      const copies = !p.minimum.length ? "No selected combination can recover every required version." :
        "Smallest set: " + (p.minimum[0].map(name).join(" + ") || "original alone") +
        ". Required across all sufficient sets: " + (p.essential.map(name).join(", ") || "none") + ".";
      updateRescueContext({ receipt, gaps, copies });
    } catch (e) {
      $("rescueStatus").textContent = "Could not complete the rehearsal";
      $("awaiting").textContent = e.message;
    } finally {
      busy = false;
      controls();
    }
  }

  $("recheck").onclick = run;
  $("allCopies").onclick = () => choose((1 << config.labels.length) - 1);
  $("saveProof").onclick = () => {
    if (!receipt) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(receipt, null, 2)], { type: "application/json" }));
    const link = node("a");
    link.href = url;
    link.download = "stillgone-rescue-" + receipt.proof.fingerprint.slice(0, 10) + ".json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  function openRescue() {
    if (location.hash === "#salvage" && !config) run();
  }
  addEventListener("hashchange", openRescue);
  openRescue();
})();
