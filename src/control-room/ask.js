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
    if (item.receipt) row.append(link("/receipts/" + encodeURIComponent(item.receipt), "Open receipt"));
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
