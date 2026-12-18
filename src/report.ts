import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, relative } from "node:path";
import { AgentWorkflowRunner, OmegaRuntime, ProviderRegistry, ToolRegistry, agentStep, defineWorkflow, inputStep, outputStep } from "@future-agi/omega-core";
import type { NightShiftConfig } from "./config.ts";
import { deliverSummary, deliveryTargets } from "./deliver.ts";
import type { LogEvent } from "./log.ts";
import { factsMessage, SCRIBE_INSTRUCTIONS, writeMorningOffline, type MorningFacts, type ScribeModel } from "./model.ts";
import { issueLabel, isOrder, orderNumber } from "./orders.ts";
import { renderHtml } from "./report-html.ts";
import { prLabel } from "./receipt.ts";
import {
  effectStats,
  readDrills,
  readEffects,
  type DrillEntry,
  type EffectStats,
  type IssueSource,
  type ItemStatus,
  type NightItem,
  type NightPaths,
  type NightState,
  type Outage,
} from "./state.ts";
import { summarize, type RuleTrust, type TrustEvent, type TrustLedger } from "./trust.ts";
import { clockTime, formatDuration, plural, readJsonLines, spot } from "./util.ts";

export interface Resilience {
  readonly processes: number;
  readonly restarts: number;
  readonly drills: readonly DrillEntry[];
  readonly unexpectedCrashes: number;
  readonly effects: EffectStats;
}

export interface ReportData {
  readonly night: NightState;
  readonly hours: string;
  readonly narrative: string;
  readonly narrator: string;
  readonly wentWrong: readonly string[];
  readonly needsYou: readonly string[];
  readonly recommendations: readonly string[];
  readonly byStatus: Readonly<Record<ItemStatus, readonly NightItem[]>>;
  readonly trust: readonly (RuleTrust & { readonly tonight: string })[];
  readonly resilience: Resilience;
  readonly skippedByCode: readonly { code: string; count: number; example: string }[];
  readonly timeline: readonly { time: string; actor: string; message: string }[];
  readonly files: { readonly log: string; readonly events: string; readonly effects: string; readonly drills: string; readonly receipts: string };
  readonly bench: { readonly after: number; readonly below: number };
  /** The line to SonarQube and GitHub tonight, and where the issues came from. */
  readonly line: { readonly outages: readonly Outage[]; readonly downMs: number; readonly source: string; readonly sourceNote: string };
}

const STATUSES: readonly ItemStatus[] = ["queued", "working", "awaiting-gate", "held", "shipped", "rejected", "gate-failed", "error", "not-started", "merged", "confirmed", "closed"];
const TIMELINE_KINDS = new Set([
  "started",
  "restarted",
  "planned",
  "red-base",
  "repair",
  "drill",
  "done",
  "stale",
  "crashed",
  "gave-up",
  "attempt-error",
  "line-down",
  "line-up",
  "held",
  "released",
  "issues-offline",
]);

/** Where the night's issues came from, in the report's words. */
export function sourceWords(source: IssueSource | undefined): string {
  switch (source) {
    case "snapshot":
      return "SonarQube's snapshot on this machine";
    case "analyzer":
      return "SonarSource's analyzer on this machine";
    case "orders":
      return "tonight's orders";
    default:
      return "SonarQube";
  }
}

export const itemLabel = (item: NightItem): string => issueLabel(item.issue);

/** The items table's rule column: the SonarQube rule, or the order's number. */
export const ruleText = (item: NightItem): string => (isOrder(item.issue) ? `Night Order ${orderNumber(item.issue)}` : item.issue.rule);

/** The items table's heading. */
export const itemsHeading = (night: NightState): string => (night.items.some((i) => isOrder(i.issue)) ? "Every issue and order the crew worked" : "Every issue the crew worked");

/** What the Dispatcher read and picked, in the report's words. */
export function planSentence(night: NightState, source: string): string {
  const plan = night.plan;
  if (!plan) return "No plan was made.";
  const issues = plan.source === "orders" ? "no SonarQube issues (SonarQube could not be asked)" : `${plural(plan.considered, "open issue")} from ${source}`;
  const read = plan.orders ? `${issues} and ${plural(plan.orders, "Night Order")}` : issues;
  return `The Dispatcher read ${read}, and picked ${night.items.length} within the risk budget (${plan.budget.used} of ${plan.budget.total} points).`;
}

export function buildReportData(input: {
  night: NightState;
  config: Pick<NightShiftConfig, "rules" | "publish" | "budget" | "repo">;
  paths: NightPaths;
  trustEvents: readonly TrustEvent[];
  narrative?: string;
  narrator?: string;
}): ReportData {
  const { night, config, paths } = input;
  const byStatus = Object.fromEntries(STATUSES.map((s) => [s, night.items.filter((i) => i.status === s)])) as Record<ItemStatus, NightItem[]>;
  const events = readJsonLines<LogEvent>(paths.events);
  const drills = readDrills(paths.drills);
  const effects = effectStats(readEffects(paths.effects));
  const drilledPids = new Set(drills.map((d) => d.pid));
  const vanished = night.processes.filter((p) => p.how?.startsWith("vanished"));
  const unexpectedCrashes = vanished.filter((p) => !drilledPids.has(p.pid)).length + night.processes.filter((p) => p.how?.startsWith("error")).length;
  const resilience: Resilience = {
    processes: night.processes.length,
    restarts: Math.max(0, night.processes.length - 1),
    drills,
    unexpectedCrashes,
    effects,
  };

  const wentWrong: string[] = [];
  const needsYou: string[] = [];
  const recommendations: string[] = [];
  for (const note of night.notes) wentWrong.push(note);
  if (night.base && !night.base.tests.passed) {
    needsYou.push(`Make the tests on ${night.settings.baseBranch} pass (${night.base.tests.summary}); the crew stands down on a red base.`);
    recommendations.push(`Fix the failing tests on ${night.settings.baseBranch} first; tonight's crew could not prove any fix while they fail.`);
  }
  if (effects.finishedRepeated.length) {
    wentWrong.push(`${plural(effects.finishedRepeated.length, "finished step")} ran a second time (${effects.finishedRepeated.map((r) => `${r.step} of ${r.runId}`).join(", ")}). This should never happen; please report it.`);
  }
  if (unexpectedCrashes) wentWrong.push(`The crew went down ${plural(unexpectedCrashes, "time")} without a drill (a crash or an outside kill); it came back from its checkpoints each time it was restarted.`);
  for (const item of byStatus.rejected) {
    const reasons = item.attempts.at(-1)?.outcome?.reasons.join("; ") ?? item.note;
    wentWrong.push(`The Inspector rejected the fix for ${itemLabel(item)}: ${reasons}.`);
    const rule = isOrder(item.issue) ? "" : ` (\`${item.issue.rule}\`)`;
    needsYou.push(`${itemLabel(item)}${rule} needs a person. The crew's ${isOrder(item.issue) ? "change" : "fix"} was rejected: ${reasons}.`);
  }
  for (const item of byStatus["gate-failed"]) {
    wentWrong.push(`SonarQube's gate failed on ${prLabel(item.pr)} for ${itemLabel(item)} after ${plural(item.attempts.length, "attempt")}: ${item.gate?.detail ?? "no detail"}`);
    needsYou.push(`Look at ${prLabel(item.pr)} (${itemLabel(item)}): SonarQube's gate still fails after ${plural(item.attempts.length, "attempt")}. Close it or fix it by hand.`);
  }
  for (const item of night.items) {
    const last = item.attempts.at(-1);
    if (!last || !["shipped", "merged", "confirmed"].includes(item.status)) continue;
    for (const attempt of item.attempts.slice(0, -1)) {
      if (attempt.outcome?.verdict !== "gate-failed") continue;
      const found = attempt.outcome.newIssues.map((i) => `${i.rule.split(":").pop()} at line ${i.line ?? "?"}: ${i.message.replace(/\.$/, "")}`).join("; ");
      wentWrong.push(`SonarQube failed attempt ${attempt.n} at ${itemLabel(item)}${found ? ` (${found})` : ""}; Tirion repaired it in attempt ${last.n}.`);
    }
  }
  for (const item of byStatus.error) {
    const back = isOrder(item.issue) ? " The order waits for the next night." : "";
    wentWrong.push(`${itemLabel(item)}: ${item.note}`);
    needsYou.push(`Check why the crew could not finish ${itemLabel(item)}: ${item.note}${back}`);
  }
  if (byStatus["not-started"].length) {
    const orders = byStatus["not-started"].filter((i) => isOrder(i.issue)).length;
    let back = "";
    if (orders === 1) back = " The Night Order among them waits for the next night.";
    else if (orders > 1) back = ` The ${orders} Night Orders among them wait for the next night.`;
    wentWrong.push(`The night ran out before ${plural(byStatus["not-started"].length, "planned fix", "planned fixes")}: ${byStatus["not-started"].map(itemLabel).join(", ")}.${back}`);
  }
  const outages = night.outages ?? [];
  const downMs = outages.reduce((sum, o) => sum + Math.max(0, Date.parse(o.to ?? night.finishedAt ?? new Date().toISOString()) - Date.parse(o.from)), 0);
  if (outages.length) {
    wentWrong.push(
      `The line to SonarQube or GitHub was down ${plural(outages.length, "time")}, ${formatDuration(downMs)} in all (first: ${outages[0]?.reason ?? "no answer"}). The crew kept working on this machine and held back what had to go out.`,
    );
  }
  for (const item of byStatus.held) {
    const sha = item.attempts.at(-1)?.outcome?.commitSha;
    needsYou.push(
      `${itemLabel(item)} is fixed and committed${sha ? ` (\`${sha.slice(0, 7)}\`)` : ""} on \`${item.branch}\` but the line was down. Run \`night-shift sync\` once it is back: the crew publishes it and asks SonarQube's gate.`,
    );
  }
  for (const item of byStatus.closed) {
    const counted = isOrder(item.issue) ? "" : `; the crew counts that against \`${item.issue.rule}\``;
    wentWrong.push(`A person closed ${prLabel(item.pr)} (${itemLabel(item)}) without merging${counted}.`);
  }
  for (const item of byStatus["awaiting-gate"]) {
    needsYou.push(
      item.pr?.local
        ? `${itemLabel(item)} waits on local branch \`${item.pr.branch}\`; push it and open a PR to get SonarQube's verdict.`
        : `SonarQube has not judged ${prLabel(item.pr)} (${itemLabel(item)}); check that the scan runs on pull requests.`,
    );
  }
  for (const item of byStatus.shipped) {
    const lines = (item.attempts.at(-1)?.outcome?.files ?? []).reduce((sum, f) => sum + f.added + f.removed, 0);
    needsYou.push(`Review ${prLabel(item.pr)}: ${itemLabel(item)}, ${plural(lines, "line")}, tests green, SonarQube gate passed.`);
  }

  const touchedRules = new Set(night.items.map((i) => i.issue.rule));
  const trustNow = summarize(input.trustEvents, config.rules.benchAfter, config.rules.benchBelow);
  const before = summarize(
    input.trustEvents.filter((e) => e.night !== night.id),
    config.rules.benchAfter,
    config.rules.benchBelow,
  );
  const trust = [...trustNow.values()]
    .filter((t) => touchedRules.has(t.rule) || t.benched)
    .map((t) => {
      const was = before.get(t.rule);
      const delta = was ? t.mean - was.mean : t.mean - 0.5;
      return { ...t, tonight: trustChange(delta) };
    })
    .sort((a, b) => a.mean - b.mean);
  for (const t of trust.filter((r) => r.benched)) {
    const open = night.plan?.skipped.filter((s) => s.rule === t.rule && s.code === "benched").length ?? 0;
    if (open) needsYou.push(`Rule \`${t.rule}\` is benched (trust ${t.mean.toFixed(2)} after ${t.judged} judged attempts); its ${plural(open, "open issue")} ${open === 1 ? "waits" : "wait"} for a person.`);
  }
  if (night.settings.publishMode === "local" && night.items.some((i) => i.pr?.local) && !night.simulated) {
    needsYou.push("Fixes are on local branches (publish mode local). Push them, or set publish.mode to github for pull requests.");
  }

  if (byStatus.shipped.length) {
    const local = byStatus.shipped.every((i) => i.pr?.local);
    recommendations.push(
      local
        ? `Review the ${plural(byStatus.shipped.length, "fix", "fixes")} that passed SonarQube's gate on their local branches; each has a receipt. Push them to open pull requests.`
        : `Review and merge the ${plural(byStatus.shipped.length, "pull request")} that passed SonarQube's gate; each carries its receipt.`,
    );
  }
  if (byStatus.rejected.length || byStatus["gate-failed"].length) recommendations.push("Read the receipts of the failed attempts before changing the crew's rules: they show what Tirion tried and why it was stopped.");
  if (trust.some((t) => t.benched)) recommendations.push("Fix the benched rules' issues by hand; the crew will keep sitting them out until its record on them improves.");
  if (byStatus["not-started"].length) recommendations.push("Start the crew earlier, or lower budget.maxFixes, so the planned work fits in the night.");
  if (byStatus.held.length) recommendations.push(`Run \`night-shift sync\` when the network is back: ${plural(byStatus.held.length, "fix", "fixes")} ${byStatus.held.length === 1 ? "waits" : "wait"} on this machine to go out.`);
  if (!recommendations.length) recommendations.push("Nothing to do: no fixes were ready tonight. Check the plan section for why.");

  const skippedCounts = new Map<string, { count: number; example: string }>();
  for (const s of night.plan?.skipped ?? []) {
    const row = skippedCounts.get(s.code) ?? { count: 0, example: `${s.rule.split(":").pop()} in ${s.path}: ${s.reason}` };
    row.count++;
    skippedCounts.set(s.code, row);
  }
  const timeline = events
    .filter((e) => TIMELINE_KINDS.has(e.kind) || e.kind.startsWith("verdict-") || (e.kind === "patrol" && Array.isArray(e.data?.changed) && (e.data.changed as unknown[]).length > 0))
    .map((e) => ({ time: clockTime(new Date(e.at)), actor: e.actor, message: e.message }));

  const start = new Date(night.startedAt);
  const end = new Date(night.finishedAt ?? new Date().toISOString());
  return {
    night,
    hours: `${clockTime(start).slice(0, 5)} → ${clockTime(end).slice(0, 5)} (${formatDuration(end.getTime() - start.getTime())})`,
    narrative: input.narrative ?? "",
    narrator: input.narrator ?? "offline writer",
    wentWrong,
    needsYou,
    recommendations,
    byStatus,
    trust,
    resilience,
    skippedByCode: [...skippedCounts.entries()].map(([code, v]) => ({ code, ...v })).sort((a, b) => b.count - a.count),
    timeline,
    files: {
      log: relative(paths.runDir, paths.humanLog),
      events: relative(paths.runDir, paths.events),
      effects: relative(paths.runDir, paths.effects),
      drills: relative(paths.runDir, paths.drills),
      receipts: "receipts/",
    },
    bench: { after: config.rules.benchAfter, below: config.rules.benchBelow },
    line: { outages, downMs, source: sourceWords(night.plan?.source), sourceNote: night.plan?.sourceNote ?? "" },
  };
}

export function morningFacts(data: ReportData): MorningFacts {
  const s = data.byStatus;
  return {
    kind: "morning",
    simulated: data.night.simulated,
    hours: data.hours,
    shipped: s.shipped.length + s.merged.length + s.confirmed.length,
    awaitingGate: s["awaiting-gate"].length,
    held: s.held.length,
    lineDownMinutes: Math.round(data.line.downMs / 60_000),
    rejected: s.rejected.length,
    gateFailed: s["gate-failed"].length,
    crewErrors: s.error.length,
    notStarted: s["not-started"].length,
    benchedRules: data.trust.filter((t) => t.benched).map((t) => t.rule),
    plugsPulled: data.resilience.drills.length,
    finishedStepsRepeated: data.resilience.effects.finishedRepeated.length,
    inFlightReruns: data.resilience.effects.inFlightReruns.length,
    handedBack: data.resilience.effects.replays.length,
    wentWrong: data.wentWrong,
    needsYou: data.needsYou.length,
  };
}

/** Has Scribe write a note from the night's facts through Omega; the offline writer stands in if the model fails. */
export async function scribeWrite(scribe: ScribeModel, facts: MorningFacts): Promise<string> {
  try {
    const runtime = new OmegaRuntime({ tools: new ToolRegistry(), providers: new ProviderRegistry().register(scribe.provider) });
    const agent = { id: "scribe", name: "Scribe", instructions: SCRIBE_INSTRUCTIONS, model: scribe.provider.id, tools: [] };
    const { workflow } = defineWorkflow({
      id: "night-shift-morning-note",
      name: "Night Shift: morning note",
      steps: [inputStep(), agentStep("note", agent, { input: "{{input.message}}" }), outputStep("final", { inputFrom: "nodes.note.content" })],
    });
    const result = await new AgentWorkflowRunner({ runtime, agents: [agent as never] }).run(workflow, { input: { message: factsMessage(facts) } });
    if (result.status === "succeeded" && typeof result.output === "string" && result.output.trim()) return result.output.trim();
  } catch {
    // fall through to the offline writer
  }
  return writeMorningOffline(facts);
}

const STATUS_WORD: Record<ItemStatus, string> = {
  queued: "queued",
  working: "in progress",
  "awaiting-gate": "⏳ waiting for SonarQube",
  held: "📦 held: the line was down",
  shipped: "✅ ready for review",
  rejected: "🛑 rejected by Inspector",
  "gate-failed": "❌ SonarQube gate failed",
  error: "⚠️ crew error",
  "not-started": "⌛ not started",
  merged: "🔀 merged",
  confirmed: "🟢 merged, fixed on main",
  closed: "🚫 closed by a person",
};

export function statusWord(status: ItemStatus): string {
  return STATUS_WORD[status];
}

const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\n/g, " ");

export function renderMarkdown(data: ReportData): string {
  const { night, resilience } = data;
  const out: string[] = [];
  out.push(`# Night Shift handover: night of ${night.id}`, "");
  if (night.simulated) out.push("> **Simulated night.** SonarQube and Tirion were stand-ins (the keyless demo). The crew, the checks and the crash-safety are real; the fixes and gates are not.", "");
  out.push(
    `**Shift** ${data.hours} · **Project** \`${night.settings.projectKey}\` · **Base** \`${night.settings.baseBranch}\`${night.base ? ` @ \`${night.base.sha.slice(0, 7)}\`` : ""} · **Publish** ${night.settings.publishMode} · **Scribe** ${data.narrator}`,
    "",
  );
  if (data.narrative) out.push(...data.narrative.split("\n").map((l) => `> ${l}`), `> — Scribe`, "");

  out.push("## S · Situation", "", "### What went wrong", "");
  if (data.wentWrong.length) data.wentWrong.forEach((w, i) => out.push(`${i + 1}. ${w}`));
  else out.push("Nothing the crew could see went wrong.");
  out.push("", "### Needs you", "");
  if (data.needsYou.length) data.needsYou.forEach((n) => out.push(`- [ ] ${n}`));
  else out.push("Nothing.");
  out.push("");

  out.push("## B · Background", "");
  if (night.plan) {
    out.push(`${planSentence(night, data.line.source)} At most ${night.settings.maxFixes} fixes a night, ${night.settings.maxAttempts} attempts each.`, "");
    if (data.skippedByCode.length) {
      out.push("| Left out because | Issues | For example |", "|---|---|---|");
      for (const s of data.skippedByCode) out.push(`| ${s.code} | ${s.count} | ${cell(s.example)} |`);
      out.push("");
    }
  } else if (night.base && !night.base.tests.passed) {
    out.push(`No plan: the tests fail on \`${night.base.ref}\` (${night.base.tests.summary}).`, "");
  }
  out.push(
    "Every fix went through the same eight Omega workflow steps, each checkpointed to disk: **brief** (Dispatcher) → **fix** (Fixer: Tirion, run as an Omega subagent with only allow-listed environment variables) → **inspect** (Inspector: scope guard, SonarSource's rules run on this machine, then the tests against the base run) → **explain** (Scribe) → **commit** and **publish** (Courier: a draft PR, never a merge) → **gate** (Inspector: SonarQube's quality gate on that exact commit) → **record** (Dispatcher: receipt and trust).",
    "",
  );

  if (data.line.sourceNote || data.line.outages.length) {
    out.push("### The line", "");
    if (data.line.sourceNote) out.push(data.line.sourceNote, "");
    if (data.line.outages.length) {
      out.push("| Down from | Back at | For | Why |", "|---|---|---|---|");
      for (const o of data.line.outages) {
        const to = o.to ? clockTime(new Date(o.to)) : "still down at the handover";
        const length = formatDuration(Math.max(0, Date.parse(o.to ?? night.finishedAt ?? new Date().toISOString()) - Date.parse(o.from)));
        out.push(`| ${clockTime(new Date(o.from))} | ${to} | ${length} | ${cell(o.reason)} |`);
      }
      out.push("");
    }
  }

  out.push("## A · Assessment", "", `### ${itemsHeading(night)}`, "");
  if (night.items.length) {
    out.push("| # | Issue | Rule | Verdict | Attempts | Tests after | SonarQube gate | PR | Receipt |", "|---|---|---|---|---|---|---|---|---|");
    night.items.forEach((item, i) => {
      const last = item.attempts.at(-1)?.outcome;
      const rule = isOrder(item.issue) ? ruleText(item) : `\`${item.issue.rule}\``;
      out.push(
        `| ${i + 1} | ${cell(`${spot(item.issue)}: ${item.issue.message}`)} | ${rule} | ${statusWord(item.status)} | ${item.attempts.length} | ${cell(last?.tests.after ?? "–")} | ${item.gate?.state ?? "–"} | ${cell(prLabel(item.pr))} | ${last ? `[receipt](receipts/${last.receipt.split("/").pop()})` : "–"} |`,
      );
    });
    out.push("");
  } else out.push("None.", "");

  out.push("### Trust ledger (kept in Omega memory across nights)", "");
  if (data.trust.length) {
    out.push("| Rule | Good | Bad | Trust | 80% range | Tonight | Status |", "|---|---|---|---|---|---|---|");
    for (const t of data.trust) out.push(`| \`${t.rule}\` | ${t.successes} | ${t.failures} | ${t.mean.toFixed(2)} | ${t.low.toFixed(2)}–${t.high.toFixed(2)} | ${t.tonight} | ${t.benched ? "benched" : "active"} |`);
    out.push(
      "",
      `Trust is the mean of Beta(1 + good, 1 + bad) over each issue's latest verdict. A rule with at least ${data.bench.after} judged attempts and trust below ${data.bench.below} is benched: the crew leaves its issues to people.`,
      "",
    );
  } else out.push("No rule was judged tonight.", "");

  out.push("### Resilience: pulling the plug", "");
  const { inFlightReruns: reruns, replays } = resilience.effects;
  const steps = (rows: readonly { step: string }[]) => (rows.length ? ` (${rows.map((r) => r.step).join(", ")})` : "");
  const byJournal = replays.filter((r) => r.by === "journal");
  const bySaved = replays.filter((r) => r.by === "step-result");
  out.push(
    `- Crew processes: ${resilience.processes} (${plural(resilience.restarts, "restart")}); plugs pulled by drill: ${resilience.drills.length}; unexpected crashes: ${resilience.unexpectedCrashes}.`,
    `- Step executions: ${resilience.effects.executions}. **Finished steps repeated: ${resilience.effects.finishedRepeated.length}.** Steps cut off mid-way and run again: ${reruns.length}${steps(reruns)}.`,
    `- Finished steps handed back after a restart instead of running again: ${replays.length}; ${byJournal.length} by Omega's journal${steps(byJournal)}, ${bySaved.length} from the step's saved result${steps(bySaved)}.`,
    `- Source: \`${data.files.effects}\` records when each step's work starts, when its result is saved, and when a saved result is handed back; \`${data.files.drills}\` records every pulled plug.`,
    "",
  );
  if (resilience.drills.length) {
    out.push("| Drill | At | The crew was | Back after |", "|---|---|---|---|");
    for (const d of resilience.drills) out.push(`| ${d.n} | ${clockTime(new Date(d.at))} | ${cell(d.during)} | ${d.downMs === null ? "not restarted" : formatDuration(d.downMs)} |`);
    out.push("");
  }

  out.push("### Timeline", "");
  for (const t of data.timeline.slice(0, 60)) out.push(`- \`${t.time}\` **${t.actor}** ${t.message}`);
  if (data.timeline.length > 60) out.push(`- … ${data.timeline.length - 60} more in \`${data.files.log}\``);
  out.push("");

  out.push("## R · Recommendation", "");
  data.recommendations.forEach((r, i) => out.push(`${i + 1}. ${r}`));
  out.push(
    "",
    "---",
    "",
    `Evidence: [\`${data.files.log}\`](${data.files.log}) (the human log), \`${data.files.events}\`, \`${data.files.effects}\`, \`${data.files.drills}\`, and one receipt per attempt in \`${data.files.receipts}\`.`,
    "",
  );
  return out.join("\n");
}

/** The short version for Slack and Discord. */
export function renderSummary(data: ReportData, reportPath: string): string {
  const s = data.byStatus;
  const lines = [
    `Night Shift handover, night of ${data.night.id}${data.night.simulated ? " (simulated)" : ""}: ${plural(s.shipped.length, "fix", "fixes")} ready for review, ${s.rejected.length} rejected, ${s["gate-failed"].length} failed SonarQube's gate${s.held.length ? `, ${s.held.length} held while the line was down` : ""}.`,
  ];
  if (data.wentWrong.length) lines.push(`What went wrong: ${data.wentWrong.slice(0, 3).join(" | ")}`);
  if (data.needsYou.length) lines.push(`Needs you: ${data.needsYou.length} item${data.needsYou.length === 1 ? "" : "s"}.`);
  lines.push(`Plugs pulled: ${data.resilience.drills.length}; finished steps repeated: ${data.resilience.effects.finishedRepeated.length}.`, `Report: ${reportPath}`);
  return lines.join("\n");
}

export async function writeReport(input: {
  night: NightState;
  config: NightShiftConfig;
  paths: NightPaths;
  trust: TrustLedger;
  scribe: ScribeModel;
  env: NodeJS.ProcessEnv;
  /** Post the summary to the configured webhooks; an object picks the channels (a retry skips those already sent). */
  deliver: boolean | { readonly slack: boolean; readonly discord: boolean };
}): Promise<{ markdownPath: string; htmlPath: string; delivered: { slack: string; discord: string } | null }> {
  const { night, config, paths } = input;
  const trustEvents = await input.trust.events();
  const draft = buildReportData({ night, config, paths, trustEvents });
  const narrative = await scribeWrite(input.scribe, morningFacts(draft));
  const data = { ...draft, narrative, narrator: input.scribe.label };
  mkdirSync(dirname(paths.reportMd), { recursive: true });
  writeFileSync(paths.reportMd, renderMarkdown(data));
  writeFileSync(paths.reportHtml, renderHtml(data));
  let delivered: { slack: string; discord: string } | null = null;
  if (input.deliver) {
    const all = deliveryTargets(input.env, config.report.slackWebhookEnv, config.report.discordWebhookEnv);
    const only = input.deliver === true ? { slack: true, discord: true } : input.deliver;
    const targets = { slack: only.slack ? all.slack : null, discord: only.discord ? all.discord : null };
    if (targets.slack || targets.discord) delivered = await deliverSummary(targets, renderSummary(data, relative(config.repo.path, paths.reportMd)));
    else delivered = { slack: "skipped", discord: "skipped" };
  }
  return { markdownPath: paths.reportMd, htmlPath: existsSync(paths.reportHtml) ? paths.reportHtml : "", delivered };
}

/** A rule's trust change tonight as the report prints it: `+0.12`, `−0.05` or `no change`. */
function trustChange(delta: number): string {
  if (Math.abs(delta) < 0.005) return "no change";
  return `${delta > 0 ? "+" : "−"}${Math.abs(delta).toFixed(2)}`;
}
