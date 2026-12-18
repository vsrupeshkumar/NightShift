import { existsSync } from "node:fs";
import { join } from "node:path";
import { sharedAnalyzer, type LocalAnalyzer } from "./analyzer.ts";
import { vortexEnv, type NightShiftConfig, type Secrets } from "./config.ts";
import { gitAuthEnv, prepareWorktree, remoteUrl, resolveBase, branchName, git } from "./git.ts";
import { GitHubClient } from "./github.ts";
import { runCommand } from "./inspector.ts";
import { Lineman } from "./lineman.ts";
import { makeRedactor, NightLog } from "./log.ts";
import { scribeModel } from "./model.ts";
import { parkingHooks, type ParkSpec } from "./park.ts";
import { ResilientSonar } from "./offline.ts";
import { isOrder, orderBranch, orderIssue, ordersForNight, returnUnfinished, settleOrders } from "./orders.ts";
import { plan as makePlan } from "./planner.ts";
import { releaseHeld, type ReleaseDeps } from "./release.ts";
import { writeReport } from "./report.ts";
import { SonarClient, type SonarApi, type SonarIssue } from "./sonar.ts";
import {
  acquireLock,
  currentNightId,
  loadNight,
  nightPaths,
  saveNight,
  setCurrentNight,
  statePaths,
  type IssueSource,
  type ItemStatus,
  type NightItem,
  type NightPaths,
  type NightState,
} from "./state.ts";
import { TrustLedger } from "./trust.ts";
import { errorMessage, formatDuration, localDate, localStamp, plural, resolveEnd, sleep, spot, trimTrailingSlashes } from "./util.ts";
import { label, runAttempt, type Crew, type CrewHooks, type Job } from "./workflow.ts";

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_LOCKED = 3;

const FINAL: readonly ItemStatus[] = ["shipped", "rejected", "gate-failed", "error", "not-started", "merged", "confirmed", "closed", "awaiting-gate", "held"];

export interface NightOptions {
  readonly config: NightShiftConfig;
  readonly secrets: Secrets;
  readonly env: NodeJS.ProcessEnv;
  /** Overrides `night.end` for a new night. */
  readonly until?: string;
  /** Resume exactly this night and never start another: what the supervisor passes on a restart. */
  readonly night?: string;
  readonly echo?: boolean;
  readonly hooks?: CrewHooks;
  /** A drill point: the crew parks itself there once, so the supervisor can pull the plug at that exact instant. */
  readonly park?: ParkSpec;
  /** For tests and the demo: a SonarQube other than the configured URL. */
  readonly sonar?: SonarApi;
}

export interface NightResult {
  readonly exitCode: number;
  readonly night: string | null;
  readonly message: string;
}

function uniqueNightId(config: NightShiftConfig, date: string): string {
  let id = date;
  let n = 1;
  while (existsSync(nightPaths(config, id).state)) {
    n += 1;
    id = `${date}-${n}`;
  }
  return id;
}

function newNight(config: NightShiftConfig, id: string, now: Date, until: string | undefined): NightState {
  return {
    version: 1,
    id,
    startedAt: now.toISOString(),
    endAt: resolveEnd(until ?? config.night.end, now).toISOString(),
    phase: "planning",
    simulated: config.simulated,
    settings: {
      projectKey: config.sonar.projectKey,
      sonarUrl: config.sonar.url,
      baseBranch: config.repo.baseBranch,
      publishMode: config.publish.mode,
      github: config.repo.github,
      model: config.model,
      tirion: [config.tirion.command, ...config.tirion.args].map((a) => a.split("/").pop() ?? a).join(" "),
      riskPoints: config.budget.riskPoints,
      maxFixes: config.budget.maxFixes,
      maxAttempts: config.budget.maxAttempts,
      testCommand: config.checks.test.join(" "),
    },
    base: null,
    plan: null,
    items: [],
    processes: [],
    notes: [],
    patrols: 0,
    lastPatrolAt: null,
    delivered: null,
    finishedAt: null,
  };
}

/**
 * The Watchman's shift. Runs one night through planning, work, patrol and the morning report, saving state after every
 * change. Started again after a crash, it reads the state and carries on from there; nothing that finished runs twice.
 */
export async function runNight(options: NightOptions): Promise<NightResult> {
  const { config } = options;
  const lock = acquireLock(statePaths(config).lock);
  if (!lock.ok) return { exitCode: EXIT_LOCKED, night: currentNightId(config), message: `Another crew (pid ${lock.heldBy}) is on shift; not starting a second one.` };
  try {
    for (let round = 0; round < 2; round++) {
      const result = await shift(options, lock.tookOverFrom, round);
      if (result !== "closed-stale") return result;
    }
    return { exitCode: EXIT_FAILED, night: null, message: "Closed a stale night but could not start a new one." };
  } finally {
    lock.release();
  }
}

/** What the crew talks to: SonarQube (through the Lineman and the offline fallbacks), GitHub, the trust ledger and git. */
export interface Services {
  readonly lineman: Lineman;
  readonly analyzer: LocalAnalyzer | null;
  readonly sonar: ResilientSonar;
  readonly github: GitHubClient | null;
  readonly trust: TrustLedger;
  readonly gitEnv: Record<string, string>;
}

/** A night's log, with every secret this process holds redacted from it. */
export function openNightLog(paths: NightPaths, env: NodeJS.ProcessEnv, secrets: Secrets, echo: boolean): NightLog {
  return new NightLog({ humanFile: paths.humanLog, eventsFile: paths.events, echo, redact: makeRedactor(env, [secrets.sonarToken, secrets.githubToken]) });
}

/** Connects a night to the outside world. Shared by a night's shift and by `night-shift sync` the morning after. */
export async function connect(input: {
  readonly config: NightShiftConfig;
  readonly secrets: Secrets;
  readonly sonar?: SonarApi;
  readonly night: NightState;
  readonly paths: NightPaths;
  readonly log: NightLog;
  readonly save: () => void;
}): Promise<Services> {
  const { config, secrets, night, paths, log, save } = input;
  night.outages ??= [];
  const lineman = new Lineman({
    probes: [
      `${trimTrailingSlashes(config.sonar.url)}/api/server/version`,
      ...(config.publish.mode === "github" ? [trimTrailingSlashes(config.repo.githubApiUrl)] : []),
    ],
    timeoutMs: config.offline.probeSeconds * 1_000,
    outages: night.outages,
    say: (message, kind) => log.line("Lineman", message, kind),
    save,
  });
  const analyzer = await sharedAnalyzer();
  const sonar = new ResilientSonar(
    input.sonar ?? new SonarClient({ url: config.sonar.url, projectKey: config.sonar.projectKey, organization: config.sonar.organization, token: secrets.sonarToken }),
    {
      cacheDir: join(config.stateDir, "sonar-cache"),
      projectKey: config.sonar.projectKey,
      sonarUrl: config.sonar.url,
      issues: config.offline.issues,
      analyzer,
      lineman,
      base: () => (night.base ? { root: paths.baseWorktree, sha: night.base.sha } : null),
      include: config.rules.include,
      exclude: [...config.rules.exclude, ...config.guard.testPaths, ...config.guard.protectedPaths],
      say: (message) => log.line("Dispatcher", message, "issues-offline"),
    },
  );
  const github =
    config.publish.mode === "github" && config.repo.github && secrets.githubToken
      ? new GitHubClient({ repo: config.repo.github, token: secrets.githubToken, apiUrl: config.repo.githubApiUrl })
      : null;
  const trust = new TrustLedger(statePaths(config).trust);
  const remote = await remoteUrl(config.repo.path, config.repo.remote);
  const gitEnv = gitAuthEnv(secrets.githubToken, remote);
  return { lineman, analyzer, sonar, github, trust, gitEnv };
}

async function shift(options: NightOptions, tookOverFrom: number | null, round: number): Promise<NightResult | "closed-stale"> {
  const { config, env } = options;
  const now = new Date();
  let state: NightState | undefined;
  const currentId = options.night ?? currentNightId(config);
  if (currentId) state = loadNight(nightPaths(config, currentId).state);
  if (options.night) {
    if (!state) return { exitCode: EXIT_FAILED, night: options.night, message: `There is no night ${options.night} on record.` };
    if (state.phase === "done") return { exitCode: EXIT_OK, night: state.id, message: `Night ${state.id} is already done. Report: ${nightPaths(config, state.id).reportMd}` };
  }
  const resuming = Boolean(state && state.phase !== "done");
  if (!state || state.phase === "done") {
    state = newNight(config, uniqueNightId(config, localDate(now)), now, options.until);
    setCurrentNight(config, state.id);
  }
  const night: NightState = state;
  const paths = nightPaths(config, night.id);
  const log = openNightLog(paths, env, options.secrets, options.echo ?? false);
  const save = () => saveNight(paths.state, night);

  const previous = night.processes.at(-1);
  if (previous && previous.endedAt === null && previous.how === null) previous.how = "vanished without a goodbye (killed or crashed)";
  night.processes.push({ pid: process.pid, startedAt: now.toISOString(), endedAt: null, how: null });
  save();

  const stale = resuming && Date.parse(night.endAt) <= now.getTime();
  if (resuming) {
    log.banner(`Crew back on shift ${localStamp(now)} (pid ${process.pid}), night ${night.id}, phase ${night.phase}`);
    const lastCrew = previous ? `The last crew (pid ${previous.pid}) ${previous.how ?? "left no goodbye"}` : "No earlier crew on record";
    log.line(
      "Watchman",
      `Back on shift. ${lastCrew}${tookOverFrom ? "; took over its lock" : ""}. Resuming at phase "${night.phase}".`,
      "restarted",
      { previousPid: previous?.pid ?? null, phase: night.phase },
    );
    if (stale) log.line("Watchman", `This night ended at ${localStamp(new Date(night.endAt))}; closing it out with a report before anything new.`, "stale");
  } else {
    log.banner(`Night ${night.id}: crew on shift ${localStamp(now)} (pid ${process.pid})`);
    log.line(
      "Watchman",
      `On shift until ${localStamp(new Date(night.endAt))} (${formatDuration(Date.parse(night.endAt) - now.getTime())}). Project ${config.sonar.projectKey}, base ${config.repo.baseBranch}, publish mode ${config.publish.mode}.${config.simulated ? " SIMULATED: SonarQube and Tirion are stand-ins." : ""}`,
      "started",
    );
  }

  const { lineman, analyzer, sonar, github, trust, gitEnv } = await connect({ config, secrets: options.secrets, sonar: options.sonar, night, paths, log, save });
  if (!analyzer) log.line("Inspector", "SonarSource's analyzer (eslint-plugin-sonarjs) is not installed here; fixes are checked by tests and SonarQube's gate only.", "warning");
  if (config.publish.mode === "github" && !github) {
    night.notes.push("Publish mode is github but GITHUB_TOKEN or repo.github is missing; fixes stayed on local branches.");
    log.line("Courier", "No GitHub token or repo.github: fixes will stay on local branches tonight.", "warning");
  }
  const scribe = scribeModel(config.model, env, (reason) => log.line("Scribe", reason, "scribe-fallback"));

  try {
    if (night.phase === "planning") {
      if (stale) night.phase = "reporting";
      else await planNight(night, { config, sonar, trust, log, save, paths, gitEnv, env, lineman });
      save();
    }
    if (night.phase === "working") {
      const crew: Crew = {
        config,
        secrets: options.secrets,
        env,
        night: night.id,
        paths,
        log,
        sonar,
        github,
        trust,
        scribe,
        baseTests: night.base?.tests ?? { command: config.checks.test.join(" "), code: 0, passed: true, timedOut: false, durationMs: 0, summary: "unknown", tail: "" },
        gitEnv,
        tirionEnv: vortexEnv(config, options.secrets, env),
        ...(config.offline.analyzer ? { analyzer } : {}),
        lineman,
        hooks: options.hooks ?? (options.park ? parkingHooks(options.park, paths.parked, log) : undefined),
      };
      await work(night, crew, save, { config, sonar, github, trust, log, save, lineman, gitEnv });
      night.phase = "patrol";
      save();
    }
    if (night.phase === "patrol") {
      await patrol(night, { config, sonar, github, trust, log, save, lineman, gitEnv });
      night.phase = "reporting";
      save();
    }
    if (night.phase === "reporting") {
      const returned = returnUnfinished(config.stateDir, night.id, night.items);
      if (returned) log.line("Dispatcher", `${plural(returned, "Night Order")} the crew did not carry out ${returned === 1 ? "waits" : "wait"} for the next night.`, "orders-returned");
      log.line("Watchman", "Writing the morning handover.", "reporting");
      const report = await writeReport({ night, config, paths, trust, scribe, env, deliver: night.delivered === null });
      if (report.delivered) night.delivered = report.delivered;
      night.phase = "done";
      night.finishedAt = new Date().toISOString();
      log.line("Watchman", `Handover written: ${report.markdownPath}. Off shift.`, "done", { delivered: report.delivered ?? null });
      save();
    }
  } catch (error) {
    log.line("Watchman", `The crew stopped on an error: ${errorMessage(error)}. State is saved; starting again picks up from here.`, "crashed");
    const me = night.processes.at(-1);
    if (me) {
      me.endedAt = new Date().toISOString();
      me.how = `error: ${errorMessage(error)}`;
    }
    save();
    return { exitCode: EXIT_FAILED, night: night.id, message: errorMessage(error) };
  }
  const me = night.processes.at(-1);
  if (me) {
    me.endedAt = new Date().toISOString();
    me.how = "finished";
  }
  save();
  if (stale && round === 0) return "closed-stale";
  return { exitCode: EXIT_OK, night: night.id, message: `Night ${night.id} is done. Report: ${paths.reportMd}` };
}

interface PlanDeps {
  readonly config: NightShiftConfig;
  readonly sonar: ResilientSonar;
  readonly lineman: Lineman;
  readonly trust: TrustLedger;
  readonly log: NightLog;
  readonly save: () => void;
  readonly paths: ReturnType<typeof nightPaths>;
  readonly gitEnv: Record<string, string>;
  readonly env: NodeJS.ProcessEnv;
}

/** The base the night's fixes start from, checked out on its own, with a test run to compare every fix against. */
async function takeBaseline(night: NightState, deps: PlanDeps): Promise<NonNullable<NightState["base"]>> {
  const { config, log, save, paths } = deps;
  if (night.base) return night.base;
  const base = await resolveBase(config.repo.path, config.repo.remote, config.repo.baseBranch, deps.gitEnv);
  if (base.offline) {
    deps.lineman.down(base.offline);
    night.notes.push(`The crew could not fetch ${config.repo.baseBranch}: ${base.offline}.`);
  }
  await prepareWorktree(config.repo.path, paths.baseWorktree, `night-shift/${night.id}/base`, base.sha);
  if (config.checks.setup) {
    const setup = await runCommand(paths.baseWorktree, config.checks.setup, config.checks.timeoutSeconds, deps.env);
    if (!setup.passed) log.line("Inspector", `Setup on the base branch failed: ${setup.summary}.`, "setup-failed");
  }
  log.line("Inspector", `Running the tests on ${base.ref} (${base.sha.slice(0, 7)}) for a baseline.`, "baseline");
  const tests = await runCommand(paths.baseWorktree, config.checks.test, config.checks.timeoutSeconds, deps.env);
  night.base = { ref: base.ref, sha: base.sha, tests };
  log.line("Inspector", `Baseline: ${tests.passed ? "green" : "RED"}, ${tests.summary} in ${formatDuration(tests.durationMs)}.`, tests.passed ? "baseline-green" : "baseline-red");
  save();
  return night.base;
}

async function planNight(night: NightState, deps: PlanDeps): Promise<void> {
  const { config, sonar, trust, log } = deps;
  const base = await takeBaseline(night, deps);
  if (!base.tests.passed) {
    night.notes.push(`The tests fail on ${base.ref} (${base.tests.summary}). The crew fixes nothing on a red base: a green test run would prove nothing.`);
    log.line("Dispatcher", "The base branch is red, so no fix tonight could be checked. Standing down; the report says why.", "red-base");
    night.phase = "reporting";
    return;
  }
  const orders = ordersForNight(config.stateDir, night.id);
  const found = await openIssues(sonar, orders.length, log);
  const snapshot = await trust.snapshot(config.rules.benchAfter, config.rules.benchBelow);
  const tracked = await git(config.repo.path, ["ls-tree", "-r", "--name-only", base.sha]);
  const files = new Set(tracked.stdout.split("\n"));
  const plan = makePlan({ issues: found.issues, orders: orders.map(orderIssue), config, trust: snapshot, fileExists: (path) => files.has(path) });
  // The ledger hears about the plan before the night's state does: a restart re-plans the orders this night holds.
  const taken = settleOrders(config.stateDir, night.id, plan);
  const picked = plan.picked.filter((p) => !isOrder(p.issue) || taken.has(p.issue.key));
  for (const p of plan.picked.filter((x) => !picked.includes(x))) log.line("Dispatcher", `${label(p.issue)} was cancelled while the crew planned; leaving it.`, "order-cancelled");
  night.plan = {
    considered: plan.considered,
    orders: plan.orders,
    budget: { total: plan.budget.total, used: picked.reduce((sum, p) => sum + p.risk, 0) },
    skipped: plan.skipped.map(({ issue, code, reason }) => ({ key: issue.key, rule: issue.rule, path: issue.path, line: issue.line, severity: issue.severity, code, reason })),
    source: found.source,
    sourceNote: found.note,
  };
  night.items = picked.map(({ issue, risk, trust: mean }) => ({
    key: issue.key,
    issue,
    risk,
    trust: mean,
    branch: isOrder(issue) ? orderBranch(night.id, issue) : branchName(night.id, issue.rule, issue.key),
    status: "queued",
    attempts: [],
    pr: null,
    gate: null,
    note: "",
    updatedAt: new Date().toISOString(),
  }));
  night.phase = "working";
  log.line("Dispatcher", planLine(found, plan, night.plan.budget.used, picked.length), "planned", { picked: picked.map((p) => p.issue.key), skipped: plan.skipped.length });
  for (const [i, p] of picked.entries()) {
    const line = isOrder(p.issue) ? `risk ${p.risk}: ${p.issue.message}` : `[${p.issue.severity}] risk ${p.risk}, trust ${p.trust.toFixed(2)}: ${p.issue.message}`;
    log.line("Dispatcher", `  ${i + 1}. ${label(p.issue)} ${line}`, "plan-item");
  }
  const benched = [...snapshot.values()].filter((t) => t.benched);
  for (const t of benched) log.line("Dispatcher", `  Benched rule ${t.rule}: trust ${t.mean.toFixed(2)} after ${t.judged} judged attempts.`, "benched");
}

interface FoundIssues {
  readonly issues: SonarIssue[];
  readonly source: IssueSource;
  readonly note: string;
}

/**
 * The open issues on the main branch: from SonarQube, its snapshot or SonarSource's analyzer here. When none of them
 * can answer and a person left orders, the night goes ahead on the orders alone.
 */
async function openIssues(sonar: ResilientSonar, orders: number, log: NightLog): Promise<FoundIssues> {
  try {
    const issues = await sonar.openIssues({ kind: "main" });
    return { issues, source: sonar.source, note: sonar.sourceNote };
  } catch (error) {
    if (orders === 0) throw error;
    const note = `No SonarQube issues tonight (${errorMessage(error)}); the crew works on the night's ${plural(orders, "order")} alone.`;
    log.line("Dispatcher", note, "issues-offline");
    return { issues: [], source: "orders", note };
  }
}

/** The Dispatcher's planning line. */
function planLine(found: FoundIssues, plan: { readonly orders: number; readonly skipped: readonly unknown[]; readonly budget: { readonly total: number } }, used: number, picked: number): string {
  const read: string[] = [];
  if (found.source !== "orders") read.push(`${plural(found.issues.length, "open issue")}${FROM[found.source]}`);
  if (plan.orders) read.push(plural(plan.orders, "Night Order"));
  return `${read.join(" and ")}; picked ${picked} for ${used} of ${plan.budget.total} risk points, left ${plan.skipped.length} for reasons in the report.`;
}

/** Where the Dispatcher's issues came from, as its planning line says it. */
const FROM: Record<IssueSource, string> = {
  sonarqube: "",
  snapshot: " (from SonarQube's snapshot on this machine)",
  analyzer: " (from SonarSource's analyzer on this machine)",
  orders: "",
};

function minutesLeft(night: NightState): number {
  return (Date.parse(night.endAt) - Date.now()) / 60_000;
}

/** The note on items the crew left because Tirion could not reach a model; every later attempt would fail the same way. */
export const NO_MODEL_NOTE = "Not started: Tirion could not reach a model earlier tonight. Set up a provider in Tirion (night-shift doctor checks it).";

async function work(night: NightState, crew: Crew, save: () => void, release: ReleaseDeps): Promise<void> {
  // A fix released after an outage can come back queued for a repair, after the loop has passed it: go round again.
  for (let round = 0; round <= crew.config.budget.maxAttempts; round++) {
    if (night.items.some((i) => !FINAL.includes(i.status))) await workRound(night, crew, save, release);
    await awaitHeld(night, crew, release);
    if (!night.items.some((i) => !FINAL.includes(i.status))) return;
  }
}

/**
 * A fix held for the line can come back from SonarQube needing a repair, and only the work loop repairs. So with nothing
 * else left to do, the crew waits here for the line while the night lasts, then sends out what it held.
 */
async function awaitHeld(night: NightState, crew: Crew, release: ReleaseDeps): Promise<void> {
  const { lineman, log } = crew;
  if (!lineman) return;
  for (;;) {
    const held = night.items.filter((i) => i.status === "held").length;
    if (held === 0 || minutesLeft(night) <= 0) return;
    if (!lineman.up) {
      log.line(
        "Watchman",
        `Nothing is left but ${held} fix${held === 1 ? "" : "es"} held for the line; the crew waits for it until the night ends (${localStamp(new Date(night.endAt))}).`,
        "line-wait",
      );
      if (!(await lineman.waitUntilUp(Date.parse(night.endAt)))) return;
    }
    // Released nothing with the line up: it failed for another reason, which the patrol tries again.
    if ((await releaseHeld(night, release)) === 0 && lineman.up) return;
  }
}

async function workRound(night: NightState, crew: Crew, save: () => void, release: ReleaseDeps): Promise<void> {
  const { config, log } = crew;
  let noModel = false;
  for (const item of night.items) {
    if (FINAL.includes(item.status)) continue;
    // Between fixes, whatever the crew held while the line was down goes out, if the line is back.
    await releaseHeld(night, release);
    if (noModel) {
      item.status = "not-started";
      item.note = NO_MODEL_NOTE;
      item.updatedAt = new Date().toISOString();
      save();
      continue;
    }
    for (;;) {
      const last = item.attempts.at(-1);
      const unfinished = last && last.finishedAt === null ? last : null;
      if (!unfinished && minutesLeft(night) <= 0) {
        // An item queued again for a repair keeps the verdict of its last attempt when the night runs out.
        const lastVerdict = last?.outcome?.verdict;
        if (!item.attempts.length) item.status = "not-started";
        else if (item.status === "queued" || item.status === "working") item.status = lastVerdict ?? "error";
        item.note = item.attempts.length ? item.note : "The night ended before the crew got to it.";
        break;
      }
      const n = unfinished ? unfinished.n : (last?.n ?? 0) + 1;
      const previous = last?.outcome ?? null;
      const job: Job = {
        night: night.id,
        runId: `${night.id}/${item.key}/a${n}`,
        attempt: n,
        issue: item.issue,
        branch: item.branch,
        worktree: crew.paths.worktree(item.key),
        baseSha: night.base?.sha ?? "",
        startSha: n > 1 && previous?.commitSha ? previous.commitSha : (night.base?.sha ?? ""),
        repairOf: n > 1 ? (previous?.newIssues ?? []) : [],
        pr: n > 1 ? (previous?.pr ?? item.pr) : null,
      };
      if (unfinished) {
        item.attempts[item.attempts.length - 1] = { ...unfinished, resumes: unfinished.resumes + 1 };
      } else {
        item.attempts.push({ n, runId: job.runId, startedAt: new Date().toISOString(), finishedAt: null, outcome: null, resumes: 0 });
        if (n === 1) log.line("Watchman", `Starting ${label(item.issue)}: ${item.issue.message}`, "item-start", { key: item.key });
      }
      item.status = "working";
      item.updatedAt = new Date().toISOString();
      save();
      const current = item.attempts.at(-1);
      if (current && current.resumes > 3) {
        item.status = "error";
        item.note = "Gave up after the attempt failed to finish four times in a row.";
        item.attempts[item.attempts.length - 1] = { ...current, finishedAt: new Date().toISOString() };
        log.line("Watchman", `${label(item.issue)}: ${item.note}`, "gave-up");
        save();
        break;
      }
      let outcome;
      try {
        ({ outcome } = await runAttempt(crew, job));
      } catch (error) {
        item.status = "error";
        item.note = `The crew hit an error: ${errorMessage(error)}`;
        item.attempts[item.attempts.length - 1] = { ...item.attempts.at(-1)!, finishedAt: new Date().toISOString() };
        log.line("Watchman", `${label(item.issue)}: ${item.note}`, "attempt-error");
        save();
        break;
      }
      item.attempts[item.attempts.length - 1] = { ...item.attempts.at(-1)!, finishedAt: outcome.finishedAt, outcome };
      item.status = outcome.verdict;
      item.pr = outcome.pr ?? item.pr;
      item.gate = outcome.gate;
      item.note = outcome.summary;
      item.updatedAt = new Date().toISOString();
      save();
      if (outcome.tirion.status === "no_model") {
        noModel = true;
        log.line("Watchman", "Tirion could not reach a model, so the crew stops taking fixes tonight instead of failing each one the same way.", "no-model");
        break;
      }
      // SonarQube's gate failing on new issues, or SonarSource's analyzer here turning the change down for them alone,
      // sends Tirion back with the issues in its brief, while attempts and night are left.
      const repairable = outcome.verdict === "gate-failed" || outcome.verdict === "rejected";
      const canRepair = repairable && outcome.newIssues.length > 0 && n < config.budget.maxAttempts && minutesLeft(night) > 0;
      if (!canRepair) break;
      const found = outcome.newIssues.map((i) => `${i.rule.split(":").pop()} at ${spot(i)}`).join(", ");
      const finder = outcome.verdict === "rejected" ? "SonarSource's analyzer on this machine" : "SonarQube";
      log.line(
        "Dispatcher",
        `${finder} found ${outcome.newIssues.length} ${outcome.verdict === "rejected" ? "" : "new "}issue${outcome.newIssues.length === 1 ? "" : "s"} in the fix for ${label(item.issue)} (${found}); sending Tirion back for repair attempt ${n + 1}.`,
        "repair",
      );
    }
  }
}

interface PatrolDeps {
  readonly config: NightShiftConfig;
  readonly sonar: SonarApi;
  readonly github: GitHubClient | null;
  readonly trust: TrustLedger;
  readonly log: NightLog;
  readonly save: () => void;
  readonly lineman?: Lineman | null;
  readonly gitEnv?: Record<string, string>;
}

async function patrol(night: NightState, deps: PatrolDeps): Promise<void> {
  const { config } = deps;
  for (;;) {
    await patrolOnce(night, deps);
    if (!config.night.patrolUntilEnd) return;
    const left = Date.parse(night.endAt) - Date.now();
    if (left <= 0) return;
    await sleep(Math.min(left, config.night.patrolMinutes * 60_000));
  }
}

/** One round: re-check gates still pending, notice what people did with PRs, and confirm merged fixes on main. */
export async function patrolOnce(night: NightState, deps: PatrolDeps): Promise<void> {
  const { sonar, github, trust, log, save, config } = deps;
  const changed: string[] = [];
  const released = await releaseHeld(night, { ...deps, lineman: deps.lineman ?? null, gitEnv: deps.gitEnv ?? {} });
  if (released) changed.push(`released ${released} held fix${released === 1 ? "" : "es"}`);
  for (const item of night.items) {
    const pr = item.pr;
    try {
      if (item.status === "awaiting-gate" && pr && (!pr.local || config.simulated)) {
        const target = pr.local ? ({ kind: "branch", name: pr.branch } as const) : ({ kind: "pullRequest", id: String(pr.number) } as const);
        const gate = await sonar.gate(target, pr.headSha);
        if (gate.state === "OK" || gate.state === "ERROR") {
          item.gate = { state: gate.state, detail: gate.detail, conditions: gate.conditions, checkedAt: new Date().toISOString() };
          item.status = gate.state === "OK" ? "shipped" : "gate-failed";
          const last = item.attempts.at(-1);
          await trust.record({
            rule: item.issue.rule,
            verdict: gate.state === "OK" ? "success" : "failure",
            issueKey: item.key,
            night: night.id,
            attempt: last?.n ?? 1,
            source: "attempt",
            reason: `gate ${gate.state} on patrol`,
          });
          if (gate.state === "OK" && github && pr.number !== null) {
            const current = await github.get(pr.number);
            if (current.draft && current.nodeId) await github.markReady(current.nodeId);
          }
          changed.push(`${label(item.issue)}: SonarQube's gate came back ${gate.state}`);
        }
      }
      if (github && pr && !pr.local && pr.number !== null && (item.status === "shipped" || item.status === "awaiting-gate" || item.status === "gate-failed")) {
        const current = await github.get(pr.number);
        if (current.merged) {
          item.status = "merged";
          changed.push(`PR #${pr.number} was merged${config.publish.autoMerge ? " (auto-merge was on, so GitHub may have merged it once its required checks passed)" : " by a person"}`);
        } else if (current.state === "closed") {
          item.status = "closed";
          await trust.record({ rule: item.issue.rule, verdict: "failure", issueKey: item.key, night: night.id, attempt: item.attempts.at(-1)?.n ?? 1, source: "patrol", reason: "a person closed the PR without merging" });
          const trustNote = isOrder(item.issue) ? "" : `; trust in ${item.issue.rule} goes down`;
          changed.push(`PR #${pr.number} was closed without merging${trustNote}`);
        }
      }
    } catch (error) {
      log.line("Watchman", `Patrol could not check ${label(item.issue)}: ${errorMessage(error)}`, "patrol-error");
    }
  }
  // A merged order is done: there is no SonarQube issue to confirm fixed on main.
  const merged = night.items.filter((i) => i.status === "merged" && !isOrder(i.issue));
  if (merged.length) {
    try {
      const states = await sonar.issueStates(merged.map((i) => i.key));
      for (const item of merged) {
        const s = states.get(item.key);
        if (s && (s.status === "CLOSED" || s.status === "RESOLVED") && (s.resolution === "FIXED" || s.resolution === null)) {
          item.status = "confirmed";
          changed.push(`SonarQube confirms ${item.key} fixed on ${config.repo.baseBranch}`);
        }
      }
    } catch (error) {
      log.line("Watchman", `Patrol could not ask SonarQube about merged fixes: ${errorMessage(error)}`, "patrol-error");
    }
  }
  night.patrols++;
  night.lastPatrolAt = new Date().toISOString();
  const count = (status: ItemStatus) => night.items.filter((i) => i.status === status).length;
  const left = Math.max(0, Date.parse(night.endAt) - Date.now());
  log.line(
    "Watchman",
    `Patrol ${night.patrols}: ${changed.length ? changed.join("; ") : "nothing new"}. ${count("shipped")} ready for review, ${count("awaiting-gate")} waiting for SonarQube, ${count("merged") + count("confirmed")} merged.${left > 0 && config.night.patrolUntilEnd ? ` Next patrol in ${formatDuration(Math.min(left, config.night.patrolMinutes * 60_000))}.` : ""}`,
    "patrol",
    { changed },
  );
  save();
}

export function itemsByStatus(items: readonly NightItem[]): Record<string, NightItem[]> {
  const out: Record<string, NightItem[]> = {};
  for (const item of items) {
    const bucket = out[item.status] ?? [];
    bucket.push(item);
    out[item.status] = bucket;
  }
  return out;
}

export const runDirFor = (config: NightShiftConfig, id: string): string => join(config.runsDir, id);
