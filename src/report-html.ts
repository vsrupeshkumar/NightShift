import { fontFaces } from "./fonts.ts";
import type { ReportData } from "./report.ts";
import { isOrder } from "./orders.ts";
import { itemLabel, itemsHeading, planSentence, ruleText, statusWord } from "./report.ts";
import type { ItemStatus, PrRef } from "./state.ts";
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
    .map(([x, y]) => `<circle cx="${x}" cy="${y}" r="1.8" fill="#f4efe3"/>`)
    .join("");
  const bot = (x: number, y: number, color: string, mood: "ok" | "worried" = "ok") =>
    `<g transform="translate(${x} ${y})"><rect x="-16" y="-16" width="32" height="28" rx="7" fill="${color}"/><circle cx="-6" cy="-4" r="3" fill="#161513"/><circle cx="6" cy="-4" r="3" fill="#161513"/>${
      mood === "ok" ? '<path d="M-6 5 Q0 10 6 5" stroke="#161513" stroke-width="2" fill="none"/>' : '<path d="M-6 8 Q0 3 6 8" stroke="#161513" stroke-width="2" fill="none"/>'
    }<line x1="0" y1="-16" x2="0" y2="-23" stroke="${color}" stroke-width="2"/><circle cx="0" cy="-25" r="3" fill="#d22b1f"/></g>`;
  return [
    {
      title: `${clockTime(new Date(data.night.startedAt)).slice(0, 5)} · Clock in`,
      caption: clockInCaption(data),
      art: `<rect width="240" height="150" fill="#1f3f9e"/>${stars}<circle cx="200" cy="38" r="20" fill="#f4efe3"/><circle cx="208" cy="32" r="18" fill="#1f3f9e"/><rect x="40" y="108" width="160" height="10" rx="3" fill="#161513"/>${bot(90, 92, "#ded5c1")}<rect x="130" y="80" width="40" height="28" rx="3" fill="#f4efe3"/><line x1="136" y1="88" x2="164" y2="88" stroke="#8f887a" stroke-width="2"/><line x1="136" y1="95" x2="158" y2="95" stroke="#8f887a" stroke-width="2"/>`,
    },
    {
      title: "The work",
      caption: `Tirion fixes, the Inspector checks: ${plural(ready, "fix", "fixes")} through, ${stopped} stopped.`,
      art: `<rect width="240" height="150" fill="#1a3586"/>${stars}${bot(70, 95, "#f0b622")}${bot(170, 95, "#f4efe3", stopped > 0 ? "worried" : "ok")}<path d="M100 92 h40" stroke="#f0b622" stroke-width="3" stroke-dasharray="6 5"/><text x="58" y="138" fill="#f4efe3" font-size="12" font-family="Figtree, system-ui, sans-serif">Tirion</text><text x="148" y="138" fill="#f4efe3" font-size="12" font-family="Figtree, system-ui, sans-serif">Inspector</text><text x="112" y="60" fill="#f0b622" font-size="22" font-family="Figtree, system-ui, sans-serif">✓${ready}</text><text x="112" y="82" fill="#f4efe3" font-size="16" font-family="Figtree, system-ui, sans-serif">✗${stopped}</text>`,
    },
    {
      title: "The bumpy bit",
      caption:
        drills > 0
          ? `Plug pulled ${plural(drills, "time")}. Back each time; finished steps repeated: ${repeated}.`
          : (data.wentWrong[0] ?? "No bumps tonight."),
      art: `<rect width="240" height="150" fill="#13275f"/>${stars}<path d="M60 70 h50 v-14 h18 v42 h-18 v-14 h-50z" fill="#f4efe3"/><rect x="135" y="62" width="28" height="30" rx="4" fill="#f4efe3"/><line x1="163" y1="70" x2="178" y2="70" stroke="#f4efe3" stroke-width="4"/><line x1="163" y1="84" x2="178" y2="84" stroke="#f4efe3" stroke-width="4"/><path d="M118 30 l-12 26 h12 l-8 24 l24 -32 h-13 l9 -18z" fill="#f0b622"/>${bot(200, 120, "#ded5c1", drills > 0 || data.wentWrong.length ? "worried" : "ok")}`,
    },
    {
      title: `${clockTime(new Date(data.night.finishedAt ?? data.night.endAt)).slice(0, 5)} · Handover`,
      caption: `${plural(s.shipped.length, s.shipped.length > 0 && s.shipped.every((i) => i.pr?.local) ? "fix" : "pull request", s.shipped.length > 0 && s.shipped.every((i) => i.pr?.local) ? "fixes" : undefined)} ready for review; ${plural(data.needsYou.length, "thing needs", "things need")} you.`,
      art: `<rect width="240" height="150" fill="#8a2f5e"/><circle cx="120" cy="150" r="60" fill="#f0b622" opacity="0.9"/><rect y="128" width="240" height="22" fill="#161513"/>${bot(70, 112, "#f0b622")}${bot(170, 112, "#ded5c1")}<rect x="104" y="78" width="32" height="40" rx="3" fill="#f4efe3"/><line x1="110" y1="88" x2="130" y2="88" stroke="#8f887a" stroke-width="2"/><line x1="110" y1="96" x2="126" y2="96" stroke="#8f887a" stroke-width="2"/><line x1="110" y1="104" x2="128" y2="104" stroke="#8f887a" stroke-width="2"/>`,
    },
  ];
}

/**
 * Night Shift's look, shared by the morning report and the control room: cream paper and ink, a deep blue for what is
 * proven, coral for what needs you, and yellow for where you are and what to press. The grain is a few lines of SVG.
 */
export const PALETTE = [
  ":root{color-scheme:light",
  "--cream:#ece5d6;--paper:#f4efe3;--beige:#ded5c1;--deep:#1f3f9e;--ink:#161513;--coral:#d22b1f;--yellow:#f0b622;--gold:#f3c64a;--red:#b3221a",
  "--line:rgba(22,21,19,.15);--line-strong:rgba(22,21,19,.4);--dim:rgba(22,21,19,.78);--faint:rgba(22,21,19,.62)",
  "--r:2px;--shadow:3px 3px 0 0 var(--ink)",
  '--display:"EB Garamond","Iowan Old Style",Georgia,serif;--ui:Figtree,system-ui,-apple-system,"Segoe UI",sans-serif;--mono:"Geist Mono",ui-monospace,SFMono-Regular,Menlo,Consolas,monospace',
  "--dither:linear-gradient(90deg,var(--coral) 0%,#8a2f5e 50%,var(--deep) 100%)",
  `--grain:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='160' height='160'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.9' numOctaves='2' stitchTiles='stitch'/%3E%3CfeColorMatrix values='0 0 0 0 .1 0 0 0 0 .08 0 0 0 0 .05 0 0 0 .09 0'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E")}`,
].join(";");

const READY: readonly ItemStatus[] = ["shipped", "merged", "confirmed"];
const BAD: readonly ItemStatus[] = ["rejected", "gate-failed", "error", "closed"];

/** A verdict as the control room shows it: a square in the verdict's tone, then the words without their emoji. */
function verdict(status: ItemStatus): string {
  let tone = "wait";
  if (READY.includes(status)) tone = "good";
  else if (BAD.includes(status)) tone = "bad";
  return `<span class="pill ${tone}">${escapeHtml(statusWord(status).replace(/^[^\p{L}\p{N}]+/u, ""))}</span>`;
}

const STYLE = `
${PALETTE}
*{box-sizing:border-box}
body{margin:0;background:var(--grain),var(--cream);color:var(--ink);font:500 15.5px/1.55 var(--ui);-webkit-font-smoothing:antialiased}
main{max-width:1080px;margin:0 auto;padding:44px 22px 0;overflow:hidden}
a{color:var(--deep);text-underline-offset:3px}
code{font:400 12.5px/1.4 var(--mono);background:var(--beige);padding:1px 5px;border-radius:var(--r)}
.eyebrow{margin:0 0 8px;font-size:12px;font-weight:700;letter-spacing:.05em;text-transform:uppercase;color:var(--dim)}
h1{margin:0;font:400 clamp(40px,6vw,64px)/1.02 var(--display);letter-spacing:-.03em}
.lede{margin:12px 0 0;color:var(--dim);font-size:16px}
h2{margin:52px 0 14px;padding-bottom:8px;border-bottom:1.5px solid var(--ink);font:400 34px/1.1 var(--display);letter-spacing:-.02em}
h3{margin:28px 0 8px;font-size:12px;font-weight:700;letter-spacing:.05em;text-transform:uppercase;color:var(--dim)}
.meta{color:var(--dim)}
.pill{display:inline-flex;align-items:baseline;gap:7px;font-weight:700}.pill::before{content:"";flex:none;width:8px;height:8px;border-radius:2px;background:currentColor}.pill.good{color:var(--deep)}.pill.bad{color:var(--red)}.pill.bad::before{background:var(--coral)}.pill.wait::before{background:var(--yellow);box-shadow:inset 0 0 0 1px var(--ink)}
.sim{margin:22px 0 0;padding:12px 16px;background:var(--deep);color:var(--paper);border:1.5px solid var(--ink);border-radius:var(--r)}
.strip{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:16px;margin:28px 0}
.strip figure{margin:0;background:var(--paper);border:1.5px solid var(--ink);border-radius:var(--r);box-shadow:var(--shadow);overflow:hidden}
.strip svg{display:block;width:100%;height:auto;border-bottom:1.5px solid var(--ink)}
.strip figcaption{padding:12px 14px 14px;font-size:13.5px;line-height:1.45;color:var(--dim)}
.strip b{display:block;margin-bottom:4px;font:400 20px/1.15 var(--display);letter-spacing:-.01em;color:var(--ink)}
@media(max-width:820px){.strip{grid-template-columns:repeat(2,minmax(0,1fr))}}
.letter{padding:24px 26px 22px;background:var(--paper);border:1.5px solid var(--ink);border-radius:var(--r)}
.kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));border:1.5px solid var(--ink);border-radius:var(--r)}
.kpi{padding:16px 18px 14px;border-left:1px solid var(--line);font-size:13px;font-weight:600;color:var(--dim)}
.kpi:first-child{border-left:0}
.kpi strong{display:block;margin-bottom:6px;font:400 44px/1 var(--display);letter-spacing:-.03em;color:var(--ink)}
.kpi.good strong{color:var(--deep)}.kpi.bad strong{color:var(--red)}
@media(max-width:700px){.kpis{grid-template-columns:repeat(2,minmax(0,1fr))}.kpi:nth-child(3){border-left:0}.kpi:nth-child(n+3){border-top:1px solid var(--line)}}
.narrative{margin-top:20px;max-width:72ch;font-size:16.5px}
.narrative p{margin:0 0 10px}
.narrative .sign{font:italic 400 19px var(--display);color:var(--dim)}
.cards{display:grid;grid-template-columns:1fr 1fr;gap:18px}@media(max-width:820px){.cards{grid-template-columns:1fr}}
.card{padding:2px 20px 12px;background:var(--paper);border:1.5px solid var(--ink);border-top-width:5px;border-radius:var(--r)}
.card.wrong{border-top-color:var(--coral)}.card.you{border-top-color:var(--yellow)}
ol,ul{padding-left:22px}li{margin:6px 0}
table{width:100%;border-collapse:collapse;margin:8px 0 4px;font-size:14px}
th,td{text-align:left;padding:9px 12px 9px 0;border-bottom:1px solid var(--line);vertical-align:top}
th{font-size:11.5px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:var(--dim);border-bottom:1.5px solid var(--ink)}
.timeline{list-style:none;margin:8px 0 0;padding:0;border-left:1px solid var(--line-strong)}
.timeline li{position:relative;margin:0;padding:4px 0 4px 18px}
.timeline li::before{content:"";position:absolute;left:-4.5px;top:13px;width:8px;height:8px;border-radius:1px;background:var(--deep)}
footer{margin-top:56px;padding-top:16px;border-top:1px solid var(--line-strong);color:var(--dim);font-size:13.5px}
.wordmark{margin:40px 0 0;font:400 clamp(72px,14vw,176px)/.9 var(--display);letter-spacing:-.045em;white-space:nowrap}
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
      return `<tr><td>${i + 1}</td><td>${escapeHtml(itemLabel(item))}<br><span class="meta">${escapeHtml(item.issue.message)}</span></td><td>${rule}</td><td>${verdict(item.status)}</td><td>${item.attempts.length}</td><td>${escapeHtml(last?.tests.after ?? "–")}</td><td>${escapeHtml(item.gate?.state ?? "–")}</td><td>${pr}</td><td>${receipt}</td></tr>`;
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
<meta name="color-scheme" content="light"><title>Night Shift handover: ${escapeHtml(night.id)}</title><style>${fontFaces("inline")}
${STYLE}</style></head>
<body><main>
<p class="eyebrow">Morning report</p>
<h1>Night Shift handover</h1>
<p class="lede">Night of ${escapeHtml(night.id)} · ${escapeHtml(data.hours)} · project <code>${escapeHtml(night.settings.projectKey)}</code> · base <code>${escapeHtml(night.settings.baseBranch)}</code> · Scribe: ${escapeHtml(data.narrator)}</p>
${night.simulated ? '<div class="sim"><strong>Simulated night.</strong> SonarQube and Tirion were stand-ins (the keyless demo). The crew, the checks and the crash-safety are real; the fixes and gates are not.</div>' : ""}
<div class="strip">${strip}</div>
<section class="letter">
<div class="kpis">
<div class="kpi good"><strong>${s.shipped.length}</strong>ready for review</div>
<div class="kpi ${s.rejected.length + s["gate-failed"].length + s.error.length ? "bad" : ""}"><strong>${s.rejected.length + s["gate-failed"].length + s.error.length}</strong>stopped or failed</div>
<div class="kpi"><strong>${resilience.drills.length}</strong>plugs pulled</div>
<div class="kpi ${resilience.effects.finishedRepeated.length ? "bad" : "good"}"><strong>${resilience.effects.finishedRepeated.length}</strong>finished steps repeated</div>
</div>
${data.narrative ? `<div class="narrative">${data.narrative.split(/\n+/).map((p) => `<p>${inline(p)}</p>`).join("")}<p class="sign">The Scribe</p></div>` : ""}
</section>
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
<h3>Timeline</h3><ul class="timeline">${timeline}</ul>
<h2>R · Recommendation</h2>${list(data.recommendations, "", true)}
<footer>Evidence: <a href="${escapeHtml(data.files.log)}">${escapeHtml(data.files.log)}</a>, ${escapeHtml(data.files.events)}, ${escapeHtml(data.files.effects)}, ${escapeHtml(data.files.drills)}, and a receipt per attempt in ${escapeHtml(data.files.receipts)}.</footer>
<p class="wordmark" aria-hidden="true">Night Shift</p>
</main></body></html>
`;
}
