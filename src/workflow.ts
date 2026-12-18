import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative } from "node:path";
import {
  AgentWorkflowRunner,
  FileOmegaDurableTaskJournalStore,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  agentStep,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
} from "@future-agi/omega-core";
import type { JsonObject, JsonValue, ModelProvider, ModelRequest, ModelResponse } from "@future-agi/omega-core";
import { rspecUrl, type LocalAnalyzer, type LocalCheck } from "./analyzer.ts";
import type { NightShiftConfig, Secrets } from "./config.ts";
import { changesSince, commitOnce, diffSince, git, prepareWorktree, pushBranch } from "./git.ts";
import type { GitHubClient, PullRequestInfo } from "./github.ts";
import { inspect, runCommand, type TestRun } from "./inspector.ts";
import { isNetworkError, type Lineman } from "./lineman.ts";
import type { NightLog } from "./log.ts";
import { factsMessage, SCRIBE_INSTRUCTIONS, type PrFacts, type ScribeModel } from "./model.ts";
import { issueLabel, isOrder, orderNumber } from "./orders.ts";
import { renderPrBody, renderReceipt, type ReceiptInput } from "./receipt.ts";
import type { AnalysisTarget, GateResult, SonarApi, SonarIssue } from "./sonar.ts";
import {
  recordEffect,
  type AttemptOutcome,
  type EffectPhase,
  type FoundIssue,
  type GateSummary,
  type NightPaths,
  type PrRef,
  type ReplaySource,
  type Verdict,
} from "./state.ts";
import { ORDER_INSTRUCTION, runTirion, type TirionStatus } from "./tirion.ts";
import type { TrustLedger } from "./trust.ts";
import { errorMessage, formatDuration, matchesAny, plural, readJson, sleep, spot, writeJsonAtomic } from "./util.ts";

/** The eight steps every fix goes through, in order. */
export const WORK_STEPS = ["brief", "fix", "inspect", "explain", "commit", "publish", "gate", "record"] as const;
export type WorkStep = (typeof WORK_STEPS)[number];

/** One attempt at one issue: the workflow's input. Everything a step needs to redo its work after a restart is here. */
export interface Job {
  readonly night: string;
  readonly runId: string;
  readonly attempt: number;
  readonly issue: SonarIssue;
  readonly branch: string;
  readonly worktree: string;
  readonly baseSha: string;
  /** Where the worktree is reset before Tirion starts: the base, or the previous attempt's commit for a repair. */
  readonly startSha: string;
  readonly repairOf: readonly FoundIssue[];
  readonly pr: PrRef | null;
}

/**
 * The points a step passes once its work is done: `work` (its result not saved yet), `saved` (saved, but Omega's journal
 * has not recorded the step yet) and `journaled` (Omega's journal recorded it; the checkpoint comes next).
 */
export const PARK_POINTS = ["work", "saved", "journaled"] as const;
export type ParkPoint = (typeof PARK_POINTS)[number];

export interface CrewHooks {
  /** Called at each of a step's points. Drills park the crew at one of them to pull the plug at that exact instant. */
  readonly at?: (point: ParkPoint, step: WorkStep, job: Job) => void | Promise<void>;
}

export interface Crew {
  readonly config: NightShiftConfig;
  readonly secrets: Secrets;
  readonly env: NodeJS.ProcessEnv;
  readonly night: string;
  readonly paths: NightPaths;
  readonly log: NightLog;
  readonly sonar: SonarApi;
  readonly github: GitHubClient | null;
  readonly trust: TrustLedger;
  readonly scribe: ScribeModel;
  readonly baseTests: TestRun;
  readonly gitEnv: Record<string, string>;
  readonly tirionEnv: Record<string, string>;
  /** SonarSource's analyzer on this machine; null when it is not installed, left out when the config turns it off. */
  readonly analyzer?: LocalAnalyzer | null;
  /** Watches the line to SonarQube and GitHub; without one the crew assumes it is always up. */
  readonly lineman?: Lineman | null;
  readonly hooks?: CrewHooks;
}

interface BriefOut {
  readonly file: string;
  readonly chars: number;
  readonly ruleName: string;
}
interface FixOut {
  readonly status: TirionStatus;
  readonly exitCode: number | null;
  readonly outcome: string | null;
  readonly seconds: number;
  readonly note: string;
  readonly sessionId: string | null;
  readonly commandLine: readonly string[];
}
interface InspectOut {
  readonly accepted: boolean;
  readonly infra: boolean;
  readonly reasons: readonly string[];
  readonly files: readonly { path: string; added: number; removed: number }[];
  readonly linesChanged: number;
  readonly tests: TestRun | null;
  readonly local: LocalCheck | null;
  readonly repairOf: readonly FoundIssue[];
  readonly message: string;
}
interface CommitOut {
  readonly committed: boolean;
  readonly sha: string | null;
}
interface PublishOut {
  readonly published: boolean;
  readonly pr: PrRef | null;
  readonly error: string | null;
  /** The line was down: the commit waits on this machine until it is back. */
  readonly held?: boolean;
}
interface GateOut extends GateSummary {
  readonly newIssues: readonly FoundIssue[];
  /** SonarQube could not be reached at all, so there is no verdict yet. */
  readonly offline?: boolean;
}

const INFRA: readonly TirionStatus[] = ["spawn_failed", "connection_lost", "malformed", "not_found", "cancelled", "no_model"];
const ACTOR: Record<WorkStep, "Dispatcher" | "Fixer" | "Inspector" | "Scribe" | "Courier"> = {
  brief: "Dispatcher",
  fix: "Fixer",
  inspect: "Inspector",
  explain: "Scribe",
  commit: "Courier",
  publish: "Courier",
  gate: "Inspector",
  record: "Dispatcher",
};


export const label = (issue: SonarIssue): string => issueLabel(issue);

/** What the brief and the receipt call an order's "rule". */
const ORDER_INFO = { name: "Night Order", description: "" } as const;

/** The code the brief shows: 12 lines either side of the issue's line, marked; with no line, the start of the file. */
async function codeAround(crew: Crew, job: Job): Promise<string> {
  const shown = await git(crew.config.repo.path, ["show", `${job.startSha}:${job.issue.path}`], { allowFail: true });
  if (shown.code !== 0) return "(the file could not be read from the base commit)";
  const lines = shown.stdout.replace(/\n$/, "").split("\n");
  const at = job.issue.line;
  const from = at ? Math.max(1, at - 12) : 1;
  const to = Math.min(lines.length, at ? at + 12 : 40);
  const width = String(to).length;
  const out: string[] = [];
  for (let n = from; n <= to; n++) out.push(`${n === at ? ">" : " "} ${String(n).padStart(width)} | ${lines[n - 1] ?? ""}`);
  if (to < lines.length && !at) out.push(`  … ${plural(lines.length - to, "more line")}`);
  return out.join("\n");
}

/** What the brief says about the work itself: the SonarQube issue and its rule, or the person's order. */
function briefHead(job: Job, rule: { name: string; description: string }, code: string): string[] {
  const { issue } = job;
  const where = `- Where: \`${issue.path}\`${issue.line ? ` line ${issue.line}` : ""}`;
  const codeBlock = ["## Code around it", "", "```", code, "```", ""];
  if (isOrder(issue)) {
    return [
      "# Carry out one Night Order",
      "",
      "You are the Fixer on Night Shift, a crew that works overnight while the team sleeps. A person on the team left this order before going to bed. Do exactly what it asks, with the smallest change that does it, and keep everything it does not mention working as before.",
      "",
      `- Order ${orderNumber(issue)}, written ${issue.createdAt}: ${issue.message}`,
      where,
      "",
      ...codeBlock,
    ];
  }
  const lines = [
    "# Fix one SonarQube issue",
    "",
    "You are the Fixer on Night Shift, a crew that works overnight while the team sleeps. Make the smallest change that resolves exactly this issue and keeps behaviour the same.",
    "",
    `- Issue: \`${issue.rule}\` (${issue.severity} ${issue.type}): ${issue.message}`,
    where,
    `- Rule: ${rule.name}`,
    "",
    ...codeBlock,
  ];
  if (rule.description) lines.push("## What the rule says", "", rule.description.slice(0, 1_500), "");
  return lines;
}

/** The issues a repair attempt must deal with, and where it starts from. */
function briefRepair(job: Job): string[] {
  if (job.repairOf.length === 0) return [];
  const order = isOrder(job.issue);
  const task = order ? "what the order asked for" : "the original fix";
  // A repair after a failed gate starts from the previous attempt's commit; after the analyzer turned an attempt down,
  // nothing of it was kept and the worktree starts from the base again.
  const lines =
    job.startSha === job.baseSha
      ? [
          "## Your previous attempt was not kept",
          "",
          `SonarSource's analyzer on this machine found these issues in it, so the worktree is back where it started. ${order ? "Carry out the order" : "Fix the issue"} again without them:`,
          "",
        ]
      : ["## SonarQube found new issues in your previous attempt", "", `Fix these as well, without undoing ${task}:`, ""];
  for (const found of job.repairOf) lines.push(`- \`${found.rule}\` at \`${spot(found)}\`: ${found.message}`);
  lines.push("");
  return lines;
}

export function renderBrief(job: Job, rule: { name: string; description: string }, code: string, config: NightShiftConfig): string {
  const { issue } = job;
  const order = isOrder(issue);
  const meta = { issueKey: issue.key, rule: issue.rule, path: issue.path, line: issue.line, attempt: job.attempt, repairOf: job.repairOf, ...(order ? { order: issue.message } : {}) };
  const lines = [`<!-- nightshift-brief ${JSON.stringify(meta)} -->`, ...briefHead(job, rule, code), ...briefRepair(job)];
  if (config.tirion.vortex && !config.simulated) {
    const check = order
      ? `Use it, where it can analyze your change, to check that you brought no new issue into \`${issue.path}\`.`
      : `Use it to read the rule above and, where it can analyze your change, to check that this issue is gone from \`${issue.path}\` and that you brought in no new issue.`;
    lines.push(
      "## Check your work with SonarQube",
      "",
      `You can reach SonarQube (project \`${config.sonar.projectKey}\`) through Vortex. ${check} SonarQube's quality gate on the pull request decides either way.`,
      "",
    );
  }
  const others = matchesAny(issue.path, config.guard.testPaths) ? "other tests" : "tests";
  lines.push(
    "## The rules for this change",
    "",
    `- Change only \`${issue.path}\`${config.guard.allowOtherFiles ? " unless another file must change with it" : ""}. Do not edit ${others}, lockfiles, CI or SonarQube settings.`,
    `- Keep the change under ${config.guard.maxChangedLines} changed lines.`,
    `- The tests (\`${config.checks.test.join(" ")}\`) must still pass. You may run them.`,
    "- Do not commit, push or open a pull request. Night Shift's Inspector checks your work and its Courier publishes it.",
    order
      ? "- When you are done, reply in one or two sentences: what you changed, and how it carries out the order."
      : "- When you are done, reply in one or two sentences: what you changed, and why it keeps behaviour the same.",
  );
  return lines.join("\n");
}

function verdictOf(inspection: InspectOut, publish: PublishOut, gate: GateOut): Verdict {
  if (inspection.infra) return "error";
  if (!inspection.accepted) return "rejected";
  if (publish.held || gate.offline) return "held";
  if (!publish.published) return "error";
  if (gate.state === "OK") return "shipped";
  if (gate.state === "ERROR") return "gate-failed";
  return "awaiting-gate";
}

/** How a test run went, in the receipt's words. */
function testsWord(run: { readonly passed: boolean } | null | undefined): string {
  if (!run) return "not run";
  return run.passed ? "passed" : "failing";
}

/** Tirion's command line as the receipt shows it: the program's name, and placeholders for this machine's paths. */
function receiptArg(arg: string, index: number, worktree: string, answerFile: string): string {
  if (index === 0) return arg.split("/").pop() ?? arg;
  if (arg === worktree) return "<worktree>";
  if (arg === answerFile) return "<answer-file>";
  if (arg.startsWith("/")) return `<${arg.split("/").pop()}>`;
  return arg;
}

/** What an attempt's verdict tells the trust ledger: shipped is a success, rejected or gate-failed a failure. */
function trustVerdict(verdict: Verdict): "success" | "failure" | null {
  if (verdict === "shipped") return "success";
  return verdict === "rejected" || verdict === "gate-failed" ? "failure" : null;
}

function summaryOf(verdict: Verdict, inspection: InspectOut, publish: PublishOut, gate: GateOut): string {
  let where = "";
  if (publish.pr) where = publish.pr.local ? `Local branch ${publish.pr.branch}` : `PR #${publish.pr.number}`;
  switch (verdict) {
    case "shipped":
      return `${where} passed SonarQube's quality gate (${plural(inspection.linesChanged, "line")} changed; tests green).`;
    case "awaiting-gate":
      return `${where} is published; ${gate.detail}`;
    case "held":
      return publish.held
        ? `Fixed, checked and committed, but GitHub could not be reached (${publish.error ?? "no answer"}); the commit waits here and goes out when the line is back.`
        : `${where} is ready, but SonarQube could not be reached for its gate; the crew asks again when the line is back.`;
    case "gate-failed":
      return `${where} failed SonarQube's quality gate: ${gate.detail}`;
    case "rejected":
      return `Inspector rejected the change: ${inspection.reasons.join("; ")}.`;
    case "error":
      return inspection.infra ? `The Fixer could not run: ${inspection.reasons.join("; ")}.` : `Publishing failed: ${publish.error ?? "unknown error"}.`;
  }
}

export function prTitle(issue: SonarIssue): string {
  const what = isOrder(issue) ? `Order ${orderNumber(issue)}` : issue.rule.split(":").pop();
  const text = `Night Shift: ${what} · ${issue.message}`;
  return text.length > 96 ? `${text.slice(0, 95)}…` : text;
}

export function toPrRef(pr: PullRequestInfo, branch: string, headSha: string): PrRef {
  return { branch, local: false, number: pr.number, url: pr.url, nodeId: pr.nodeId, headSha };
}

/**
 * Builds the Omega workflow for one attempt at one issue. Each step saves its result before it counts as finished, and a
 * step that already finished hands that result back instead of running again. Omega's journal does the same for a step
 * it recorded, and re-runs a step cut off mid-way: every tool here is safe to run again until it has finished.
 */
export function buildFixWorkflow(crew: Crew, job: Job) {
  const { config, paths, log } = crew;
  const repo = config.repo.path;

  /** Steps this process ran, or handed back from a saved result. A step that finishes without being here, Omega replayed. */
  const handled = new Map<WorkStep, "ran" | "handed-back">();
  const ledger = (step: WorkStep, phase: EffectPhase, extra: { ms?: number; by?: ReplaySource } = {}) =>
    recordEffect(paths.effects, { at: new Date().toISOString(), pid: process.pid, runId: job.runId, step, phase, ...extra });
  const stepFile = (step: WorkStep) => paths.step(job.issue.key, job.attempt, step);
  const handedBack = (step: WorkStep, what: string) => {
    handled.set(step, "handed-back");
    ledger(step, "replay", { by: "step-result" });
    log.line(ACTOR[step], `Step ${WORK_STEPS.indexOf(step) + 1}/8 (${step}) had finished before the restart, but Omega had not recorded it yet; handed back ${what} instead of running it again.`, "replayed", {
      runId: job.runId,
      step,
      by: "step-result",
    });
  };

  /** Wraps a tool step's work: a saved result is handed back; otherwise the work runs, and its result is saved. */
  const effect =
    <A extends { job: Job }, R>(step: WorkStep, work: (args: A) => Promise<R>) =>
    async (input: JsonObject): Promise<JsonValue> => {
      const saved = readJson<{ result: JsonValue }>(stepFile(step));
      if (saved) {
        handedBack(step, "its saved result");
        return saved.result;
      }
      handled.set(step, "ran");
      const started = Date.now();
      ledger(step, "start");
      const result = (await work(input as unknown as A)) as unknown as JsonValue;
      await crew.hooks?.at?.("work", step, job);
      writeJsonAtomic(stepFile(step), { result });
      ledger(step, "finish", { ms: Date.now() - started });
      await crew.hooks?.at?.("saved", step, job);
      return result;
    };

  /** Scribe's model, with this attempt's answer saved, so a restart hands the explanation back instead of asking again. */
  const scribeProvider = {
    id: crew.scribe.provider.id,
    supports: crew.scribe.provider.supports,
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const asked = createHash("sha256")
        .update(JSON.stringify(request.messages.map((m) => [m.role, m.content])))
        .digest("hex");
      const saved = readJson<{ asked: string; response: ModelResponse }>(stepFile("explain"));
      if (saved?.asked === asked) {
        handedBack("explain", "the explanation it had written");
        return saved.response;
      }
      handled.set("explain", "ran");
      const started = Date.now();
      ledger("explain", "start");
      const response = await crew.scribe.provider.generate(request);
      await crew.hooks?.at?.("work", "explain", job);
      writeJsonAtomic(stepFile("explain"), { asked, response });
      ledger("explain", "finish", { ms: Date.now() - started });
      await crew.hooks?.at?.("saved", "explain", job);
      return response;
    },
  } as ModelProvider;

  const briefTool = tool({
    name: "nightshift_brief",
    description: "Dispatcher: write Tirion's brief for one SonarQube issue.",
    inputSchema: { job: "object" },
    annotations: { idempotent: true },
    execute: effect("brief", async ({ job }: { job: Job }): Promise<BriefOut> => {
      // An order has no SonarQube rule to look up: the person's words are the whole brief.
      const rule = isOrder(job.issue) ? ORDER_INFO : ((await crew.sonar.rule(job.issue.rule).catch(() => null)) ?? { name: job.issue.rule, description: "" });
      const brief = renderBrief(job, rule, await codeAround(crew, job), config);
      const file = paths.brief(job.issue.key, job.attempt);
      writeJsonAtomic(`${file}.json`, { ruleName: rule.name });
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, brief);
      const repairNote = job.repairOf.length ? ` (repair attempt ${job.attempt}: ${plural(job.repairOf.length, "new issue")} to fix too)` : "";
      log.line("Dispatcher", `Briefed Tirion on ${label(job.issue)}${repairNote}.`, "brief", {
        runId: job.runId,
      });
      return { file, chars: brief.length, ruleName: rule.name };
    }),
  });

  const fixTool = tool({
    name: "nightshift_fix",
    description: "Fixer: reset the worktree and have Tirion fix the issue.",
    inputSchema: { job: "object", brief: "object" },
    annotations: { idempotent: true },
    execute: effect("fix", async ({ job, brief }: { job: Job; brief: BriefOut }): Promise<FixOut> => {
      await prepareWorktree(repo, job.worktree, job.branch, job.startSha);
      if (config.checks.setup) {
        const marker = `${paths.nightDir}/setup/${job.issue.key.replace(/[^\w.-]/g, "_")}.json`;
        if (!existsSync(marker)) {
          const setup = await runCommand(job.worktree, config.checks.setup, config.checks.timeoutSeconds, crew.env);
          writeJsonAtomic(marker, { passed: setup.passed, summary: setup.summary });
          if (!setup.passed) log.line("Fixer", `Setup (${config.checks.setup.join(" ")}) failed in the worktree: ${setup.summary}.`, "setup-failed");
        }
      }
      if (crew.lineman && !crew.lineman.up) await crew.lineman.probe();
      const offline = Boolean(crew.lineman && !crew.lineman.up && config.offline.tirionArgs.length > 0);
      log.line(
        "Fixer",
        `Tirion is on ${label(job.issue)} (time limit ${formatDuration(config.tirion.timeoutSeconds * 1000)})${offline ? `; the line is down, so it runs with ${config.offline.tirionArgs.join(" ")}` : ""}.`,
        "fix-started",
        { runId: job.runId, offline },
      );
      const run = await runTirion({
        command: config.tirion.command,
        baseArgs: offline ? [...config.tirion.args, ...config.offline.tirionArgs] : config.tirion.args,
        worktree: job.worktree,
        brief: readFileSync(brief.file, "utf8"),
        access: config.tirion.access,
        timeoutSeconds: config.tirion.timeoutSeconds,
        answerFile: paths.answer(job.issue.key, job.attempt),
        passEnv: config.tirion.passEnv,
        env: crew.tirionEnv,
        retryDelayMs: config.simulated ? 200 : 30_000,
        ...(isOrder(job.issue) ? { instruction: ORDER_INSTRUCTION } : {}),
      });
      writeJsonAtomic(paths.evidence(job.issue.key, job.attempt), run);
      const seconds = Math.round(run.durationMs / 1000);
      log.line(
        "Fixer",
        `Tirion ${run.status === "completed" ? "finished" : `stopped: ${run.status}`} after ${formatDuration(run.durationMs)} (exit ${run.exitCode ?? "none"}${run.outcome ? `, ${run.outcome}` : ""}).`,
        "fix-finished",
        { runId: job.runId, status: run.status },
      );
      return { status: run.status, exitCode: run.exitCode, outcome: run.outcome, seconds, note: run.finalText.slice(0, 600), sessionId: run.sessionId, commandLine: run.commandLine };
    }),
  });

  const inspectTool = tool({
    name: "nightshift_inspect",
    description: "Inspector: check the change's scope and run the tests.",
    inputSchema: { job: "object", brief: "object", fix: "object" },
    annotations: { idempotent: true },
    execute: effect("inspect", async ({ job, brief, fix }: { job: Job; brief: BriefOut; fix: FixOut }): Promise<InspectOut> => {
      let accepted: boolean;
      let infra = false;
      let reasons: string[];
      let files: { path: string; added: number; removed: number }[];
      let linesChanged: number;
      let tests: TestRun | null = null;
      let local: LocalCheck | null = null;
      let repairOf: readonly FoundIssue[] = [];
      if (fix.status !== "completed") {
        infra = INFRA.includes(fix.status);
        const changes = await changesSince(job.worktree, job.baseSha);
        files = changes.map(({ path, added, removed }) => ({ path, added, removed }));
        linesChanged = changes.reduce((sum, c) => sum + c.added + c.removed, 0);
        accepted = false;
        const outcomeNote = fix.outcome ? `, ${fix.outcome}` : "";
        reasons = [infra ? `Tirion could not run (${fix.status}${outcomeNote})` : `Tirion did not finish (${fix.status}${outcomeNote})`];
      } else {
        const verdict = await inspect({
          worktree: job.worktree,
          sinceSha: job.baseSha,
          issuePath: job.issue.path,
          config,
          env: crew.env,
          ...(crew.analyzer === undefined ? {} : { analyzer: crew.analyzer }),
          // An order removes no issue: the analyzer only checks that the change brings in none.
          target: isOrder(job.issue) ? null : { rule: job.issue.rule, path: job.issue.path, line: job.issue.line, message: job.issue.message },
        });
        accepted = verdict.accepted;
        reasons = [...verdict.reasons];
        files = verdict.files.map(({ path, added, removed }) => ({ path, added, removed }));
        linesChanged = verdict.linesChanged;
        tests = verdict.tests;
        local = verdict.local;
        repairOf = verdict.repairOf;
      }
      const localNote = local?.ran ? `; SonarSource's analyzer: ${local.note}` : "";
      log.line(
        "Inspector",
        accepted
          ? `Accepted: ${files.map((f) => f.path).join(", ")} (${plural(linesChanged, "line")} changed), tests ${tests?.summary ?? "?"}${localNote}.`
          : `Rejected: ${reasons.join("; ")}.`,
        accepted ? "accepted" : "rejected",
        { runId: job.runId },
      );
      const facts: PrFacts = {
        kind: "pr",
        simulated: config.simulated,
        issue: { ...job.issue, ruleName: brief.ruleName },
        attempt: job.attempt,
        repairOf: job.repairOf,
        ...(job.repairOf.length ? { repairFoundBy: job.startSha === job.baseSha ? "SonarSource's analyzer on this machine" : "SonarQube" } : {}),
        tirion: { status: fix.status, outcome: fix.outcome, seconds: fix.seconds, note: fix.note.slice(0, 300) },
        change: { files, lines: linesChanged },
        inspection: {
          accepted,
          reasons,
          testCommand: config.checks.test.join(" "),
          testsBefore: crew.baseTests.passed ? "passed" : "failing",
          testsAfter: testsWord(tests),
          ...(local?.ran ? { analyzer: `${local.analyzer}: ${local.note}` } : {}),
        },
      };
      return { accepted, infra, reasons, files, linesChanged, tests, local, repairOf, message: factsMessage(facts) };
    }),
  });

  const commitTool = tool({
    name: "nightshift_commit",
    description: "Courier: commit an accepted change once.",
    inputSchema: { job: "object", inspect: "object" },
    annotations: { idempotent: true },
    execute: effect("commit", async ({ job, inspect: verdict }: { job: Job; inspect: InspectOut }): Promise<CommitOut> => {
      if (!verdict.accepted) return { committed: false, sha: null };
      const order = isOrder(job.issue);
      const result = await commitOnce(
        job.worktree,
        order
          ? `${prTitle(job.issue)}\n\nNight Order ${orderNumber(job.issue)} at ${spot(job.issue)}, written ${job.issue.createdAt}: ${job.issue.message}`
          : `${prTitle(job.issue)}\n\nSonarQube issue ${job.issue.key} (${job.issue.rule}) at ${spot(job.issue)}.`,
        {
          ...(order ? { "Night-Shift-Order": String(orderNumber(job.issue)) } : { "Night-Shift-Issue": job.issue.key, "Night-Shift-Rule": job.issue.rule }),
          "Night-Shift-Night": job.night,
          "Night-Shift-Run": job.runId,
          "Fixed-By": "Tirion (Night Shift Fixer)",
          "Checked-By": "Night Shift Inspector (scope and tests)",
        },
        { name: config.repo.authorName, email: config.repo.authorEmail },
      );
      log.line("Courier", result.created ? `Committed ${result.sha.slice(0, 7)} on ${job.branch}.` : `Commit ${result.sha.slice(0, 7)} was made before the restart; using it.`, "committed", {
        runId: job.runId,
      });
      return { committed: true, sha: result.sha };
    }),
  });

  const publishTool = tool({
    name: "nightshift_publish",
    description: "Courier: push the branch and open or update a draft pull request.",
    inputSchema: { job: "object", commit: "object", inspect: "object", explanation: "string" },
    annotations: { idempotent: true },
    execute: effect("publish", async ({ job, commit, explanation }: { job: Job; commit: CommitOut; inspect: InspectOut; explanation: string }): Promise<PublishOut> => {
      if (!commit.committed || !commit.sha) return { published: false, pr: null, error: null };
      if (config.publish.mode === "local" || !crew.github) {
        log.line("Courier", `Kept the fix on local branch ${job.branch} (publish mode local).`, "published", { runId: job.runId });
        return { published: true, pr: { branch: job.branch, local: true, number: null, url: null, nodeId: null, headSha: commit.sha }, error: null };
      }
      try {
        await pushBranch(job.worktree, config.repo.remote, job.branch, crew.gitEnv);
        const existing = await crew.github.findByHead(job.branch);
        if (existing?.state === "closed") {
          return { published: false, pr: null, error: `PR #${existing.number} for ${job.branch} was closed by a person; the crew does not reopen it` };
        }
        const draftReceipt = renderPrBody(receiptInput(job, { explanation, commitSha: commit.sha }), relative(config.repo.path, paths.receipt(job.issue.key, job.attempt)));
        let pr: PullRequestInfo;
        if (existing) {
          await crew.github.updateBody(existing.number, draftReceipt);
          pr = existing;
          log.line("Courier", `Pushed ${commit.sha.slice(0, 7)} to PR #${pr.number}.`, "published", { runId: job.runId, pr: pr.number });
        } else {
          pr = await crew.github.create({ title: prTitle(job.issue), body: draftReceipt, head: job.branch, base: config.repo.baseBranch, draft: config.publish.draft });
          await crew.github.addLabels(pr.number, config.publish.labels).catch((error: unknown) => log.line("Courier", `Could not label PR #${pr.number}: ${errorMessage(error)}`, "warning"));
          log.line("Courier", `Opened ${config.publish.draft ? "draft " : ""}PR #${pr.number} for ${label(job.issue)}.`, "published", { runId: job.runId, pr: pr.number });
        }
        return { published: true, pr: toPrRef(pr, job.branch, commit.sha), error: null };
      } catch (error) {
        if (isNetworkError(error)) {
          crew.lineman?.down(errorMessage(error));
          log.line("Courier", `The line is down, so ${commit.sha.slice(0, 7)} stays on ${job.branch} here; it goes out when the line is back.`, "held", { runId: job.runId });
          return { published: false, pr: null, error: errorMessage(error), held: true };
        }
        log.line("Courier", `Could not publish ${job.branch}: ${errorMessage(error)}`, "publish-failed", { runId: job.runId });
        return { published: false, pr: null, error: errorMessage(error) };
      }
    }),
  });

  const gateTool = tool({
    name: "nightshift_gate",
    description: "Inspector: wait for SonarQube's quality gate on the published change.",
    inputSchema: { job: "object", publish: "object" },
    annotations: { idempotent: true, readOnly: true },
    execute: effect("gate", async ({ job, publish }: { job: Job; publish: PublishOut }): Promise<GateOut> => {
      const checkedAt = () => new Date().toISOString();
      if (!publish.published || !publish.pr) return { state: "NONE", detail: "Nothing was published, so there is nothing for SonarQube to judge.", conditions: [], checkedAt: checkedAt(), newIssues: [] };
      const pr = publish.pr;
      if (pr.local && !config.simulated) {
        return { state: "PENDING", detail: "Publish mode local: SonarQube never analyzes a local branch. Push it and open a PR for a verdict.", conditions: [], checkedAt: checkedAt(), newIssues: [] };
      }
      const target: AnalysisTarget = pr.local ? { kind: "branch", name: pr.branch } : { kind: "pullRequest", id: String(pr.number) };
      const what = pr.local ? `branch ${pr.branch}` : `PR #${pr.number}`;
      log.line("Inspector", `Waiting for SonarQube's quality gate on ${what} (up to ${config.publish.gateTimeoutMinutes} min).`, "gate-wait", { runId: job.runId });
      const deadline = Date.now() + config.publish.gateTimeoutMinutes * 60_000;
      let result: GateResult;
      for (;;) {
        try {
          result = await crew.sonar.gate(target, pr.headSha);
        } catch (error) {
          if (isNetworkError(error)) {
            crew.lineman?.down(errorMessage(error));
            log.line("Inspector", `SonarQube cannot be reached for ${what}'s gate; the crew asks again when the line is back.`, "gate-offline", { runId: job.runId });
            return { state: "PENDING", detail: `SonarQube could not be reached: ${errorMessage(error)}`, conditions: [], checkedAt: checkedAt(), newIssues: [], offline: true };
          }
          result = { state: "PENDING", analyzedSha: null, analyzedAt: null, conditions: [], detail: `SonarQube could not be asked: ${errorMessage(error)}` };
        }
        if (result.state !== "PENDING" || Date.now() >= deadline) break;
        await sleep(config.publish.gatePollSeconds * 1_000);
      }
      let newIssues: FoundIssue[] = [];
      if (result.state === "ERROR") {
        newIssues = (await crew.sonar.openIssues(target, { newCodeOnly: true }).catch(() => [])).map((i) => ({ rule: i.rule, path: i.path, line: i.line, message: i.message }));
      }
      log.line(
        "Inspector",
        result.state === "PENDING" ? `SonarQube has not judged ${what} yet: ${result.detail}` : `SonarQube's quality gate on ${what}: ${result.state}. ${result.detail}`,
        `gate-${result.state.toLowerCase()}`,
        { runId: job.runId, newIssues: newIssues.length },
      );
      return { state: result.state, detail: result.detail, conditions: result.conditions, checkedAt: checkedAt(), newIssues };
    }),
  });

  /** Where a person reads about the issue: SonarQube's page, the rule's page for one found here, nothing for an order. */
  const issueUrl = (issue: SonarIssue): string => {
    if (isOrder(issue)) return "";
    return issue.key.startsWith("local-") ? rspecUrl(issue.rule) : crew.sonar.issueUrl(issue.key);
  };

  const receiptInput = (
    job: Job,
    parts: Partial<{ brief: BriefOut; fix: FixOut; inspect: InspectOut; explanation: string; commitSha: string | null; pr: PrRef | null; gate: GateOut; verdict: Verdict; summary: string; diff: string }>,
  ): ReceiptInput => {
    const ruleName = parts.brief?.ruleName ?? readJson<{ ruleName: string }>(`${paths.brief(job.issue.key, job.attempt)}.json`)?.ruleName ?? job.issue.rule;
    const evidence = readJson<{ status: string; exitCode: number | null; outcome: string | null; durationMs: number; sessionId: string | null; finalText: string; commandLine: string[] }>(
      paths.evidence(job.issue.key, job.attempt),
    );
    const fixIn = parts.fix ?? {
      status: (evidence?.status ?? "completed") as TirionStatus,
      exitCode: evidence?.exitCode ?? null,
      outcome: evidence?.outcome ?? null,
      seconds: Math.round((evidence?.durationMs ?? 0) / 1000),
      note: evidence?.finalText ?? "",
      sessionId: evidence?.sessionId ?? null,
      commandLine: evidence?.commandLine ?? [],
    };
    const answer = paths.answer(job.issue.key, job.attempt);
    const fix = {
      ...fixIn,
      commandLine: fixIn.commandLine.map((arg, i) => receiptArg(arg, i, job.worktree, answer)),
    };
    return {
      night: job.night,
      simulated: config.simulated,
      issue: job.issue,
      issueUrl: issueUrl(job.issue),
      ruleName,
      attempt: job.attempt,
      repairOf: job.repairOf,
      branch: job.branch,
      baseSha: job.baseSha,
      tirion: fix,
      inspection: {
        accepted: parts.inspect?.accepted ?? true,
        reasons: parts.inspect?.reasons ?? [],
        files: parts.inspect?.files ?? [],
        linesChanged: parts.inspect?.linesChanged ?? 0,
        testsBefore: crew.baseTests,
        testsAfter: parts.inspect?.tests ?? null,
        limits: {
          files: config.guard.maxChangedFiles,
          lines: config.guard.maxChangedLines,
          testFile: matchesAny(job.issue.path, config.guard.testPaths) ? job.issue.path : null,
        },
        local: parts.inspect?.local?.ran ? { analyzer: parts.inspect.local.analyzer, note: parts.inspect.local.note, added: parts.inspect.local.added } : null,
      },
      explanation: parts.explanation ?? "",
      scribeModel: crew.scribe.label,
      commitSha: parts.commitSha ?? null,
      pr: parts.pr ?? null,
      gate: parts.gate ?? null,
      newIssues: parts.gate?.newIssues ?? [],
      verdict: parts.verdict ?? "awaiting-gate",
      summary: parts.summary ?? "",
      diff: parts.diff ?? "",
    };
  };

  const recordTool = tool({
    name: "nightshift_record",
    description: "Dispatcher: write the receipt, update trust, and settle the pull request.",
    inputSchema: { job: "object", brief: "object", fix: "object", inspect: "object", explanation: "string", commit: "object", publish: "object", gate: "object" },
    annotations: { idempotent: true },
    execute: effect(
      "record",
      async (args: { job: Job; brief: BriefOut; fix: FixOut; inspect: InspectOut; explanation: string; commit: CommitOut; publish: PublishOut; gate: GateOut }): Promise<AttemptOutcome> => {
        const { job, inspect: verdictIn, publish, gate } = args;
        const verdict = verdictOf(verdictIn, publish, gate);
        const summary = summaryOf(verdict, verdictIn, publish, gate);
        const diff = existsSync(job.worktree) ? await diffSince(job.worktree, job.baseSha).catch(() => "") : "";
        const receipt = receiptInput(job, { ...args, commitSha: args.commit.sha, pr: publish.pr, verdict, summary, diff });
        const receiptFile = paths.receipt(job.issue.key, job.attempt);
        mkdirSync(dirname(receiptFile), { recursive: true });
        writeFileSync(receiptFile, renderReceipt(receipt));
        const receiptPath = relative(config.repo.path, receiptFile);

        if (crew.github && publish.pr && !publish.pr.local && publish.pr.number !== null) {
          const number = publish.pr.number;
          try {
            await crew.github.updateBody(number, renderPrBody(receipt, receiptPath));
            if (verdict === "shipped") {
              const current = await crew.github.get(number);
              if (current.draft && current.nodeId) {
                await crew.github.markReady(current.nodeId);
                log.line("Courier", `PR #${number} passed the gate; marked it ready for review.`, "ready");
              }
              if (config.publish.autoMerge && current.nodeId) {
                await crew.github.enableAutoMerge(current.nodeId);
                log.line("Courier", `Turned on auto-merge for PR #${number}; GitHub merges it only when every required check passes.`, "auto-merge");
              }
            }
          } catch (error) {
            log.line("Courier", `Could not update PR #${number}: ${errorMessage(error)}`, "warning");
          }
        }

        const judged = trustVerdict(verdict);
        if (judged) {
          await crew.trust.record({ rule: job.issue.rule, verdict: judged, issueKey: job.issue.key, night: job.night, attempt: job.attempt, source: "attempt", reason: summary });
        }
        const outcome: AttemptOutcome = {
          issueKey: job.issue.key,
          attempt: job.attempt,
          runId: job.runId,
          verdict,
          summary,
          reasons: verdictIn.reasons,
          files: verdictIn.files,
          tirion: { status: args.fix.status, outcome: args.fix.outcome, seconds: args.fix.seconds },
          tests: { before: crew.baseTests.summary, after: verdictIn.tests?.summary ?? "not run" },
          commitSha: args.commit.sha,
          pr: publish.pr,
          gate: publish.published && !gate.offline ? { state: gate.state, detail: gate.detail, conditions: gate.conditions, checkedAt: gate.checkedAt } : null,
          // SonarQube's new issues after a failed gate; the analyzer's, when they alone turned the change down.
          newIssues: gate.newIssues.length ? gate.newIssues : (verdictIn.repairOf ?? []),
          receipt: receiptPath,
          explanation: args.explanation,
          finishedAt: new Date().toISOString(),
        };
        writeJsonAtomic(paths.result(job.issue.key, job.attempt), outcome);
        log.line("Dispatcher", `${label(job.issue)}: ${verdict}. ${summary}`, `verdict-${verdict}`, { runId: job.runId, verdict });
        return outcome;
      },
    ),
  });

  const tools = new ToolRegistry();
  for (const t of [briefTool, fixTool, inspectTool, commitTool, publishTool, gateTool, recordTool]) tools.register(t);
  const runtime = new OmegaRuntime({ tools, providers: new ProviderRegistry().register(scribeProvider) });
  const scribe = { id: "scribe", name: "Scribe", instructions: SCRIBE_INSTRUCTIONS, model: scribeProvider.id, tools: [] };
  const { workflow } = defineWorkflow({
    id: "night-shift-fix-issue",
    name: "Night Shift: fix one SonarQube issue",
    steps: [
      inputStep(),
      toolStep("brief", "nightshift_brief", { arguments: { job: "{{input}}" } }),
      toolStep("fix", "nightshift_fix", { arguments: { job: "{{input}}", brief: "{{nodes.brief.content}}" } }),
      toolStep("inspect", "nightshift_inspect", { arguments: { job: "{{input}}", brief: "{{nodes.brief.content}}", fix: "{{nodes.fix.content}}" } }),
      agentStep("explain", scribe, { input: "{{nodes.inspect.content.message}}" }),
      toolStep("commit", "nightshift_commit", { arguments: { job: "{{input}}", inspect: "{{nodes.inspect.content}}" } }),
      toolStep("publish", "nightshift_publish", {
        arguments: { job: "{{input}}", commit: "{{nodes.commit.content}}", inspect: "{{nodes.inspect.content}}", explanation: "{{nodes.explain.content}}" },
      }),
      toolStep("gate", "nightshift_gate", { arguments: { job: "{{input}}", publish: "{{nodes.publish.content}}" } }),
      toolStep("record", "nightshift_record", {
        arguments: {
          job: "{{input}}",
          brief: "{{nodes.brief.content}}",
          fix: "{{nodes.fix.content}}",
          inspect: "{{nodes.inspect.content}}",
          explanation: "{{nodes.explain.content}}",
          commit: "{{nodes.commit.content}}",
          publish: "{{nodes.publish.content}}",
          gate: "{{nodes.gate.content}}",
        },
      }),
      outputStep("final", { inputFrom: "nodes.record.content" }),
    ],
  });
  return { workflow, runtime, scribe, handled, ledger };
}

export interface AttemptRun {
  readonly outcome: AttemptOutcome;
  /** `fresh`, `resumed` from a checkpoint, or `done` when a result was already on disk. */
  readonly how: "fresh" | "resumed" | "done";
  readonly replayed: readonly WorkStep[];
}

interface CheckpointLike {
  readonly phase: string;
  readonly completedNodeIds?: readonly string[];
  readonly state?: { readonly input?: unknown };
}

/**
 * Runs one attempt through Omega, or picks it up where the last crew left it: a result on disk means it is done, a
 * checkpoint means resume, and Omega's journal replays any tool call that finished but was not checkpointed.
 */
export async function runAttempt(crew: Crew, job: Job): Promise<AttemptRun> {
  const { paths, log } = crew;
  const resultFile = paths.result(job.issue.key, job.attempt);
  const done = readJson<AttemptOutcome>(resultFile);
  if (done) return { outcome: done, how: "done", replayed: [] };

  const { workflow, runtime, scribe, handled, ledger } = buildFixWorkflow(crew, job);
  const replayed: WorkStep[] = [];
  const checkpointFile = paths.checkpoint(job.issue.key, job.attempt);
  const onEvent = async (event: { kind: string; nodeId?: string; checkpoint?: unknown; error?: string }) => {
    if (event.kind === "workflow.checkpointed" && event.checkpoint) writeJsonAtomic(checkpointFile, event.checkpoint);
    const step = event.nodeId as WorkStep | undefined;
    if (!step || !(WORK_STEPS as readonly string[]).includes(step)) return;
    if (event.kind === "workflow.step.failed") log.line(ACTOR[step], `Step ${step} failed: ${event.error ?? "unknown error"}`, "step-failed", { runId: job.runId });
    if (event.kind !== "workflow.step.finished") return;
    if (!handled.has(step)) {
      // Omega's journal held this step's result from before the restart and handed it back: the work did not run again.
      replayed.push(step);
      ledger(step, "replay", { by: "journal" });
      log.line(ACTOR[step], `Step ${WORK_STEPS.indexOf(step) + 1}/8 (${step}) had finished before the restart; Omega's journal replayed its result instead of running it again.`, "replayed", {
        runId: job.runId,
        step,
        by: "journal",
      });
      return;
    }
    if (step === "explain" && handled.get(step) === "ran") log.line("Scribe", `Wrote the explanation (${crew.scribe.label}).`, "explained", { runId: job.runId });
    await crew.hooks?.at?.("journaled", step, job);
  };
  const journal = { store: new FileOmegaDurableTaskJournalStore(paths.journal), runId: job.runId };
  const runner = new AgentWorkflowRunner({ runtime, agents: [scribe as never], journal, onEvent: onEvent as never });
  const checkpoint = readJson<CheckpointLike>(checkpointFile);

  let how: AttemptRun["how"] = "fresh";
  let result;
  if (checkpoint && checkpoint.phase !== "finished" && checkpoint.phase !== "failed") {
    const completed = (checkpoint.completedNodeIds ?? []).filter((id): id is WorkStep => (WORK_STEPS as readonly string[]).includes(id));
    const next = WORK_STEPS.find((s) => !completed.includes(s)) ?? "record";
    log.line(
      "Watchman",
      `Picking ${label(job.issue)} (attempt ${job.attempt}) up again at step ${WORK_STEPS.indexOf(next) + 1}/8 (${next}); ${completed.length ? `already done: ${completed.join(", ")}` : "nothing was checkpointed yet"}.`,
      "resumed",
      { runId: job.runId, completed, next },
    );
    how = "resumed";
    try {
      result = await runner.resume(workflow, { input: job as never }, { checkpoint: checkpoint as never });
    } catch (error) {
      log.line("Watchman", `Omega refused to resume from the checkpoint (${errorMessage(error)}); starting the attempt over. The journal still keeps finished tool calls from running twice.`, "resume-refused");
      result = await runner.run(workflow, { input: job as never });
    }
  } else {
    result = await runner.run(workflow, { input: job as never });
  }
  const outcome = readJson<AttemptOutcome>(resultFile);
  if (result.status !== "succeeded" || !outcome) {
    throw new Error(`The fix workflow for ${job.issue.key} ended ${result.status}${result.statusReason ? `: ${result.statusReason}` : ""}.`);
  }
  return { outcome, how, replayed };
}
