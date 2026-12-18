import type { ReportData } from "./report.ts";
import { isOrder } from "./orders.ts";
import { itemLabel, itemsHeading, planSentence, ruleText, statusWord } from "./report.ts";
import type { PrRef } from "./state.ts";
import { clockTime, formatDuration, plural } from "./util.ts";

export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** Escapes, then renders the little markdown the report uses: `code`, **bold** and [text](url) with http(s) or relative links. */
function inline(text: string): string {
  return escapeHtml(text)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\[([^[\]]+)\]\(((?:https?:\/\/|receipts\/)[^)\s]+)\)/g, '<a href="$2">$1</a>');
}


interface Panel {
  readonly title: string;
  readonly caption: string;
  readonly art: string;
}

function clockInCaption(data: ReportData): string {
  const plan = data.night.plan;
  if (plan) {
    const orders = plan.orders ? ` and ${plural(plan.orders, "Night Order")}` : "";
    return `The Dispatcher reads ${plural(plan.considered, "SonarQube issue")}${orders} and picks ${data.night.items.length}.`;
  }
  if (data.night.base && !data.night.base.tests.passed) return "The tests are red on main. The crew stands down.";
  return "The crew clocks in.";
}

/** The PR column: the local branch, or the PR's number, linked when its URL is known. */
function prCell(pr: PrRef | null): string {
  if (!pr) return "–";
  if (pr.local) return `<code>${escapeHtml(pr.branch)}</code>`;
  return pr.url ? `<a href="${escapeHtml(pr.url)}">#${pr.number}</a>` : `#${pr.number}`;
}

function panels(data: ReportData): Panel[] {
  const s = data.byStatus;
  const ready = s.shipped.length + s.merged.length + s.confirmed.length;
  const stopped = s.rejected.length + s["gate-failed"].length + s.error.length;
  const drills = data.resilience.drills.length;
  const repeated = data.resilience.effects.finishedRepeated.length;
  const stars = [
    [30, 30],
    [70, 18],
    [120, 40],
    [190, 22],
    [215, 60],
    [160, 70],
  ]
    .map(([x, y]) => `<circle cx="${x}" cy="${y}" r="1.8" fill="#f8f1d8"/>`)
    .join("");
  const bot = (x: number, y: number, color: string, mood: "ok" | "worried" = "ok") =>
    `<g transform="translate(${x} ${y})"><rect x="-16" y="-16" width="32" height="28" rx="7" fill="${color}"/><circle cx="-6" cy="-4" r="3" fill="#10162a"/><circle cx="6" cy="-4" r="3" fill="#10162a"/>${
      mood === "ok" ? '<path d="M-6 5 Q0 10 6 5" stroke="#10162a" stroke-width="2" fill="none"/>' : '<path d="M-6 8 Q0 3 6 8" stroke="#10162a" stroke-width="2" fill="none"/>'
    }<line x1="0" y1="-16" x2="0" y2="-23" stroke="${color}" stroke-width="2"/><circle cx="0" cy="-25" r="3" fill="#ffcf5c"/></g>`;
  return [
    {
      title: `${clockTime(new Date(data.night.startedAt)).slice(0, 5)} · Clock in`,
      caption: clockInCaption(data),
      art: `<rect width="240" height="150" fill="#141d3b"/>${stars}<circle cx="200" cy="38" r="20" fill="#f8f1d8"/><circle cx="208" cy="32" r="18" fill="#141d3b"/><rect x="40" y="108" width="160" height="10" rx="3" fill="#2b375f"/>${bot(90, 92, "#7cc4ff")}<rect x="130" y="80" width="40" height="28" rx="3" fill="#e9eef9"/><line x1="136" y1="88" x2="164" y2="88" stroke="#9aa6c4" stroke-width="2"/><line x1="136" y1="95" x2="158" y2="95" stroke="#9aa6c4" stroke-width="2"/>`,
    },
    {
      title: "The work",
      caption: `Tirion fixes, the Inspector checks: ${plural(ready, "fix", "fixes")} through, ${stopped} stopped.`,
      art: `<rect width="240" height="150" fill="#18234a"/>${stars}${bot(70, 95, "#9be29b")}${bot(170, 95, "#ffb37c", stopped > 0 ? "worried" : "ok")}<path d="M100 92 h40" stroke="#ffcf5c" stroke-width="3" stroke-dasharray="6 5"/><text x="58" y="138" fill="#f8f1d8" font-size="12" font-family="system-ui">Tirion</text><text x="148" y="138" fill="#f8f1d8" font-size="12" font-family="system-ui">Inspector</text><text x="112" y="60" fill="#9be29b" font-size="22" font-family="system-ui">✓${ready}</text><text x="112" y="82" fill="#ff8a8a" font-size="16" font-family="system-ui">✗${stopped}</text>`,
    },
    {
      title: "The bumpy bit",
      caption:
        drills > 0
          ? `Plug pulled ${plural(drills, "time")}. Back each time; finished steps repeated: ${repeated}.`
          : (data.wentWrong[0] ?? "No bumps tonight."),
      art: `<rect width="240" height="150" fill="#1c1f3f"/>${stars}<path d="M60 70 h50 v-14 h18 v42 h-18 v-14 h-50z" fill="#c9d2ea"/><rect x="135" y="62" width="28" height="30" rx="4" fill="#c9d2ea"/><line x1="163" y1="70" x2="178" y2="70" stroke="#c9d2ea" stroke-width="4"/><line x1="163" y1="84" x2="178" y2="84" stroke="#c9d2ea" stroke-width="4"/><path d="M118 30 l-12 26 h12 l-8 24 l24 -32 h-13 l9 -18z" fill="#ffcf5c"/>${bot(200, 120, "#7cc4ff", drills > 0 || data.wentWrong.length ? "worried" : "ok")}`,
    },
    {
      title: `${clockTime(new Date(data.night.finishedAt ?? data.night.endAt)).slice(0, 5)} · Handover`,
      caption: `${plural(s.shipped.length, s.shipped.length > 0 && s.shipped.every((i) => i.pr?.local) ? "fix" : "pull request", s.shipped.length > 0 && s.shipped.every((i) => i.pr?.local) ? "fixes" : undefined)} ready for review; ${plural(data.needsYou.length, "thing needs", "things need")} you.`,
      art: `<rect width="240" height="150" fill="#3b3f73"/><circle cx="120" cy="150" r="60" fill="#ffcf5c" opacity="0.9"/><rect y="128" width="240" height="22" fill="#2b375f"/>${bot(70, 112, "#9be29b")}${bot(170, 112, "#7cc4ff")}<rect x="104" y="78" width="32" height="40" rx="3" fill="#f8f1d8"/><line x1="110" y1="88" x2="130" y2="88" stroke="#9aa6c4" stroke-width="2"/><line x1="110" y1="96" x2="126" y2="96" stroke="#9aa6c4" stroke-width="2"/><line x1="110" y1="104" x2="128" y2="104" stroke="#9aa6c4" stroke-width="2"/>`,
    },
  ];
}

/** The night palette the morning report and the control room share. */
export const PALETTE =
  ":root{color-scheme:light dark;--bg:#0f1428;--panel:#182041;--ink:#eef1fb;--muted:#a8b2d1;--line:#2b375f;--good:#7fdc8f;--bad:#ff8f8f;--warn:#ffcf5c;--link:#8cc8ff}";

const STYLE = `
${PALETTE}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.55 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
main{max-width:1080px;margin:0 auto;padding:32px 20px 64px}h1{font-size:28px;margin:0 0 4px}h2{margin:36px 0 10px;font-size:20px;border-bottom:1px solid var(--line);padding-bottom:6px}
h3{font-size:16px;margin:22px 0 8px;color:var(--muted);text-transform:uppercase;letter-spacing:.06em}a{color:var(--link)}code{background:#00000040;padding:1px 5px;border-radius:4px;font-size:13px}
.meta{color:var(--muted)}.sim{background:#ffcf5c22;border:1px solid var(--warn);padding:10px 14px;border-radius:10px;margin:14px 0}
.note{border-left:4px solid var(--link);background:var(--panel);padding:12px 16px;border-radius:6px;margin:18px 0}
.strip{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin:18px 0}.strip figure{margin:0;background:var(--panel);border:1px solid var(--line);border-radius:12px;overflow:hidden}
.strip svg{display:block;width:100%;height:auto}.strip figcaption{padding:10px 12px}.strip b{display:block;font-size:13px;color:var(--warn)}
@media(max-width:820px){.strip{grid-template-columns:repeat(2,1fr)}}
.cards{display:grid;grid-template-columns:1fr 1fr;gap:16px}@media(max-width:820px){.cards{grid-template-columns:1fr}}
.card{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:6px 18px 14px}.card.wrong{border-color:#ff8f8f66}.card.you{border-color:#ffcf5c66}
ol,ul{padding-left:22px}li{margin:6px 0}table{width:100%;border-collapse:collapse;margin:8px 0;font-size:14px}th,td{text-align:left;padding:7px 8px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--muted);font-weight:600}.kpis{display:flex;flex-wrap:wrap;gap:10px;margin:12px 0}.kpi{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:10px 14px;min-width:150px}
.kpi strong{display:block;font-size:24px}.kpi.good strong{color:var(--good)}.kpi.bad strong{color:var(--bad)}footer{margin-top:40px;color:var(--muted);font-size:13px}
`;

/** The morning report as one self-contained page: no scripts, no external assets, every value escaped. */
export function renderHtml(data: ReportData): string {
  const { night, resilience } = data;
  const s = data.byStatus;
  const list = (items: readonly string[], empty: string, ordered = false): string => {
    if (!items.length) return `<p>${escapeHtml(empty)}</p>`;
    const tag = ordered ? "ol" : "ul";
    const entries = items.map((i) => `<li>${inline(i)}</li>`).join("");
    return `<${tag}>${entries}</${tag}>`;
  };
  const rows = night.items
    .map((item, i) => {
      const last = item.attempts.at(-1)?.outcome;
      const pr = prCell(item.pr);
      const receipt = last ? `<a href="receipts/${escapeHtml(last.receipt.split("/").pop() ?? "")}">receipt</a>` : "–";
      const rule = isOrder(item.issue) ? escapeHtml(ruleText(item)) : `<code>${escapeHtml(item.issue.rule)}</code>`;
      return `<tr><td>${i + 1}</td><td>${escapeHtml(itemLabel(item))}<br><span class="meta">${escapeHtml(item.issue.message)}</span></td><td>${rule}</td><td>${escapeHtml(statusWord(item.status))}</td><td>${item.attempts.length}</td><td>${escapeHtml(last?.tests.after ?? "–")}</td><td>${escapeHtml(item.gate?.state ?? "–")}</td><td>${pr}</td><td>${receipt}</td></tr>`;
    })
    .join("");
  const trustRows = data.trust
    .map(
      (t) =>
        `<tr><td><code>${escapeHtml(t.rule)}</code></td><td>${t.successes}</td><td>${t.failures}</td><td>${t.mean.toFixed(2)} <span class="meta">(${t.low.toFixed(2)}–${t.high.toFixed(2)})</span></td><td>${escapeHtml(t.tonight)}</td><td>${t.benched ? "benched" : "active"}</td></tr>`,
    )
    .join("");
  const drillRows = resilience.drills
    .map((d) => `<tr><td>${d.n}</td><td>${escapeHtml(clockTime(new Date(d.at)))}</td><td>${escapeHtml(d.during)}</td><td>${d.downMs === null ? "not restarted" : escapeHtml(formatDuration(d.downMs))}</td></tr>`)
    .join("");
  const strip = panels(data)
    .map(
      (p) =>
        `<figure><svg viewBox="0 0 240 150" role="img" aria-label="${escapeHtml(p.title)}">${p.art}</svg><figcaption><b>${escapeHtml(p.title)}</b>${escapeHtml(p.caption)}</figcaption></figure>`,
    )
    .join("");
  const timeline = data.timeline
    .slice(0, 60)
    .map((t) => `<li><code>${escapeHtml(t.time)}</code> <strong>${escapeHtml(t.actor)}</strong> ${inline(t.message)}</li>`)
    .join("");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Night Shift handover: ${escapeHtml(night.id)}</title><style>${STYLE}</style></head>
<body><main>
<h1>Night Shift handover</h1>
<div class="meta">Night of ${escapeHtml(night.id)} · ${escapeHtml(data.hours)} · project <code>${escapeHtml(night.settings.projectKey)}</code> · base <code>${escapeHtml(night.settings.baseBranch)}</code> · Scribe: ${escapeHtml(data.narrator)}</div>
${night.simulated ? '<div class="sim"><strong>Simulated night.</strong> SonarQube and Tirion were stand-ins (the keyless demo). The crew, the checks and the crash-safety are real; the fixes and gates are not.</div>' : ""}
<div class="strip">${strip}</div>
${data.narrative ? `<div class="note">${data.narrative.split(/\n+/).map((p) => `<p>${inline(p)}</p>`).join("")}<div class="meta">Scribe</div></div>` : ""}
<div class="kpis">
<div class="kpi good"><strong>${s.shipped.length}</strong>ready for review</div>
<div class="kpi ${s.rejected.length + s["gate-failed"].length + s.error.length ? "bad" : ""}"><strong>${s.rejected.length + s["gate-failed"].length + s.error.length}</strong>stopped or failed</div>
<div class="kpi"><strong>${resilience.drills.length}</strong>plugs pulled</div>
<div class="kpi ${resilience.effects.finishedRepeated.length ? "bad" : "good"}"><strong>${resilience.effects.finishedRepeated.length}</strong>finished steps repeated</div>
</div>
<h2>S · Situation</h2>
<div class="cards"><div class="card wrong"><h3>What went wrong</h3>${list(data.wentWrong, "Nothing the crew could see went wrong.", true)}</div>
<div class="card you"><h3>Needs you</h3>${list(data.needsYou, "Nothing.")}</div></div>
<h2>B · Background</h2>
<p>${escapeHtml(planSentence(night, data.line.source))}${data.line.sourceNote ? ` ${escapeHtml(data.line.sourceNote)}` : ""}${data.line.outages.length ? ` The line to SonarQube or GitHub was down ${plural(data.line.outages.length, "time")} tonight; the crew kept working on this machine.` : ""}</p>
${data.skippedByCode.length ? `<table><tr><th>Left out because</th><th>Issues</th><th>For example</th></tr>${data.skippedByCode.map((r) => `<tr><td>${escapeHtml(r.code)}</td><td>${r.count}</td><td>${escapeHtml(r.example)}</td></tr>`).join("")}</table>` : ""}
<p>Every fix went through eight checkpointed Omega steps: brief → fix (Tirion) → inspect → explain → commit → publish → gate (SonarQube) → record.</p>
<h2>A · Assessment</h2>
<h3>${escapeHtml(itemsHeading(night))}</h3>
${rows ? `<table><tr><th>#</th><th>Issue</th><th>Rule</th><th>Verdict</th><th>Attempts</th><th>Tests after</th><th>Gate</th><th>PR</th><th>Receipt</th></tr>${rows}</table>` : "<p>None.</p>"}
<h3>Trust ledger</h3>
${trustRows ? `<table><tr><th>Rule</th><th>Good</th><th>Bad</th><th>Trust (80% range)</th><th>Tonight</th><th>Status</th></tr>${trustRows}</table>` : "<p>No rule was judged tonight.</p>"}
<h3>Resilience</h3>
<p>${resilience.processes} crew processes, ${plural(resilience.restarts, "restart")}, ${resilience.unexpectedCrashes} unexpected crashes. ${resilience.effects.executions} step executions; <strong>${resilience.effects.finishedRepeated.length} finished steps repeated</strong>; ${resilience.effects.inFlightReruns.length} cut off mid-way and run again; ${resilience.effects.replays.length} finished steps handed back instead of running again (${resilience.effects.replays.filter((r) => r.by === "journal").length} by Omega's journal, ${resilience.effects.replays.filter((r) => r.by === "step-result").length} from the step's saved result).</p>
${drillRows ? `<table><tr><th>Drill</th><th>At</th><th>The crew was</th><th>Back after</th></tr>${drillRows}</table>` : ""}
<h3>Timeline</h3><ul>${timeline}</ul>
<h2>R · Recommendation</h2>${list(data.recommendations, "", true)}
<footer>Evidence: <a href="${escapeHtml(data.files.log)}">${escapeHtml(data.files.log)}</a>, ${escapeHtml(data.files.events)}, ${escapeHtml(data.files.effects)}, ${escapeHtml(data.files.drills)}, and a receipt per attempt in ${escapeHtml(data.files.receipts)}.</footer>
</main></body></html>
`;
}
