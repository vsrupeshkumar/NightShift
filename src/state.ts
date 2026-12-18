import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import type { NightShiftConfig } from "./config.ts";
import { safeName } from "./git.ts";
import type { TestRun } from "./inspector.ts";
import type { GateCondition, GateState, SonarIssue } from "./sonar.ts";
import { isAlive, readJson, readJsonLines, writeJsonAtomic } from "./util.ts";

export type Phase = "planning" | "working" | "patrol" | "reporting" | "done";

export type ItemStatus =
  | "queued"
  | "working"
  | "awaiting-gate"
  /** Fixed, checked and committed, but the network was down: it goes out when the line is back. */
  | "held"
  | "shipped"
  | "rejected"
  | "gate-failed"
  | "error"
  | "not-started"
  | "merged"
  | "confirmed"
  | "closed";

export interface PrRef {
  readonly branch: string;
  readonly local: boolean;
  readonly number: number | null;
  readonly url: string | null;
  readonly nodeId: string | null;
  readonly headSha: string;
}

export interface GateSummary {
  readonly state: GateState;
  readonly detail: string;
  readonly conditions: readonly GateCondition[];
  readonly checkedAt: string;
}

export interface FoundIssue {
  readonly rule: string;
  readonly path: string;
  readonly line: number | null;
  readonly message: string;
}

export type Verdict = "shipped" | "awaiting-gate" | "held" | "rejected" | "gate-failed" | "error";

/** A stretch of the night when SonarQube or GitHub could not be reached. */
export interface Outage {
  readonly from: string;
  to: string | null;
  readonly reason: string;
}

/** What one attempt at one issue came to. The `record` step writes it, so it survives a kill right after. */
export interface AttemptOutcome {
  readonly issueKey: string;
  readonly attempt: number;
  readonly runId: string;
  readonly verdict: Verdict;
  readonly summary: string;
  readonly reasons: readonly string[];
  readonly files: readonly { path: string; added: number; removed: number }[];
  readonly tirion: { readonly status: string; readonly outcome: string | null; readonly seconds: number };
  readonly tests: { readonly before: string; readonly after: string };
  readonly commitSha: string | null;
  readonly pr: PrRef | null;
  readonly gate: GateSummary | null;
  readonly newIssues: readonly FoundIssue[];
  readonly receipt: string;
  readonly explanation: string;
  readonly finishedAt: string;
}

export interface AttemptRecord {
  readonly n: number;
  readonly runId: string;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly outcome: AttemptOutcome | null;
  /** How many times this attempt was picked up again after the crew went down. */
  readonly resumes: number;
}

export interface NightItem {
  readonly key: string;
  readonly issue: SonarIssue;
  readonly risk: number;
  readonly trust: number;
  readonly branch: string;
  status: ItemStatus;
  attempts: AttemptRecord[];
  pr: PrRef | null;
  gate: GateSummary | null;
  note: string;
  updatedAt: string;
}

export interface SkippedRecord {
  readonly key: string;
  readonly rule: string;
  readonly path: string;
  readonly line: number | null;
  readonly severity: string;
  readonly code: string;
  readonly reason: string;
}

export interface ProcessRecord {
  readonly pid: number;
  readonly startedAt: string;
  endedAt: string | null;
  how: string | null;
}

export interface NightState {
  readonly version: 1;
  readonly id: string;
  readonly startedAt: string;
  readonly endAt: string;
  phase: Phase;
  readonly simulated: boolean;
  readonly settings: {
    readonly projectKey: string;
    readonly sonarUrl: string;
    readonly baseBranch: string;
    readonly publishMode: string;
    readonly github: string | null;
    readonly model: string;
    readonly tirion: string;
    readonly riskPoints: number;
    readonly maxFixes: number;
    readonly maxAttempts: number;
    readonly testCommand: string;
  };
  base: { readonly ref: string; readonly sha: string; readonly tests: TestRun } | null;
  plan: {
    readonly considered: number;
    /** Night Orders considered. Absent in nights recorded before the crew took orders. */
    readonly orders?: number;
    readonly budget: { total: number; used: number };
    readonly skipped: readonly SkippedRecord[];
    /** Where the issues came from: SonarQube, its last snapshot on this machine, SonarSource's analyzer here, or nowhere (orders only). */
    readonly source?: IssueSource;
    readonly sourceNote?: string;
  } | null;
  items: NightItem[];
  processes: ProcessRecord[];
  notes: string[];
  patrols: number;
  lastPatrolAt: string | null;
  delivered: { slack: string; discord: string } | null;
  finishedAt: string | null;
  /** When the line was down tonight. Absent in nights recorded before the crew watched the line. */
  outages?: Outage[];
}

export type IssueSource = "sonarqube" | "snapshot" | "analyzer" | "orders";

export function nightPaths(config: Pick<NightShiftConfig, "stateDir" | "runsDir">, nightId: string) {
  const nightDir = join(config.stateDir, "nights", nightId);
  const runDir = join(config.runsDir, nightId);
  const attemptFile = (folder: string, ext: string) => (key: string, n: number) => join(nightDir, folder, `${safeName(key)}-a${n}${ext}`);
  return {
    nightDir,
    runDir,
    state: join(nightDir, "state.json"),
    journal: join(nightDir, "journal.json"),
    checkpoint: attemptFile("checkpoints", ".json"),
    result: attemptFile("results", ".json"),
    brief: attemptFile("briefs", ".md"),
    answer: attemptFile("answers", ".txt"),
    evidence: attemptFile("evidence", ".json"),
    /** One finished step's saved result: a step that already finished hands this back instead of running again. */
    step: (key: string, n: number, step: string) => join(nightDir, "steps", `${safeName(key)}-a${n}`, `${safeName(step)}.json`),
    /** Written by a crew process that parked itself at a drill point, so the supervisor knows to pull the plug now. */
    parked: join(nightDir, "parked.json"),
    worktree: (key: string) => join(config.stateDir, "worktrees", nightId, safeName(key)),
    baseWorktree: join(config.stateDir, "worktrees", nightId, "_base"),
    humanLog: join(runDir, "night-shift.log"),
    events: join(runDir, "events.jsonl"),
    effects: join(runDir, "effects.jsonl"),
    drills: join(runDir, "drills.jsonl"),
    receipt: (key: string, n: number) => join(runDir, "receipts", `${safeName(key)}-a${n}.md`),
    reportMd: join(runDir, "morning-report.md"),
    reportHtml: join(runDir, "morning-report.html"),
  };
}

export type NightPaths = ReturnType<typeof nightPaths>;

export const statePaths = (config: Pick<NightShiftConfig, "stateDir">) => ({
  current: join(config.stateDir, "current-night"),
  lock: join(config.stateDir, "crew.lock"),
  trust: join(config.stateDir, "trust-memory.json"),
});

export function loadNight(path: string): NightState | undefined {
  return readJson<NightState>(path);
}

/** Reads nights by id, each at most once: orders taken on by the same night share one read. */
export function nightReader(config: Pick<NightShiftConfig, "stateDir" | "runsDir">): (id: string) => NightState | undefined {
  const nights = new Map<string, NightState | undefined>();
  return (id) => {
    if (!nights.has(id)) nights.set(id, loadNight(nightPaths(config, id).state));
    return nights.get(id);
  };
}

export function saveNight(path: string, state: NightState): void {
  writeJsonAtomic(path, state);
}

export function currentNightId(config: Pick<NightShiftConfig, "stateDir">): string | null {
  const file = statePaths(config).current;
  if (!existsSync(file)) return null;
  const id = readFileSync(file, "utf8").trim();
  return id || null;
}

export function setCurrentNight(config: Pick<NightShiftConfig, "stateDir">, id: string): void {
  const file = statePaths(config).current;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, `${id}\n`);
  renameSync(`${file}.tmp`, file);
}

export type LockResult = { readonly ok: true; readonly tookOverFrom: number | null; release(): void } | { readonly ok: false; readonly heldBy: number };

/** One crew at a time. A lock left by a process that is gone, as after a SIGKILL, is taken over. */
export function acquireLock(path: string): LockResult {
  mkdirSync(dirname(path), { recursive: true });
  let tookOverFrom: number | null = null;
  for (let tries = 0; tries < 3; tries++) {
    try {
      const fd = openSync(path, "wx");
      writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
      closeSync(fd);
      return {
        ok: true,
        tookOverFrom,
        release: () => {
          const held = readJson<{ pid: number }>(path);
          if (held?.pid === process.pid) rmSync(path, { force: true });
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let holder: number | null = null;
      try {
        holder = readJson<{ pid: number }>(path)?.pid ?? null;
      } catch {
        holder = null;
      }
      if (holder !== null && holder !== process.pid && isAlive(holder)) return { ok: false, heldBy: holder };
      tookOverFrom = holder;
      rmSync(path, { force: true });
    }
  }
  return { ok: false, heldBy: -1 };
}

/**
 * One line of the effects ledger. `start`: the step's work began in this process. `finish`: its result was saved, so it
 * counts as done. `replay`: the step had already finished, and its saved result was handed back instead of running again.
 */
export type EffectPhase = "start" | "finish" | "replay";

export interface EffectEntry {
  readonly at: string;
  readonly pid: number;
  readonly runId: string;
  readonly step: string;
  readonly phase: EffectPhase;
  readonly ms?: number;
  /** For a replay: whose record handed the result back, Omega's journal or the step's own saved result. */
  readonly by?: ReplaySource;
}

export type ReplaySource = "journal" | "step-result";

/** Appends one line to the effects ledger: the evidence for "no finished step was repeated". */
export function recordEffect(file: string, entry: EffectEntry): void {
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(entry)}\n`);
}

export interface EffectStats {
  /** Times a step's work began. */
  readonly executions: number;
  /** Times a step's work finished and its result was saved. */
  readonly finished: number;
  /** Steps whose work began again after they had finished. Crash-safe work keeps this at zero. */
  readonly finishedRepeated: readonly { runId: string; step: string; times: number }[];
  /** Steps cut off mid-way by a kill and run again after the restart: honest, expected, and counted. */
  readonly inFlightReruns: readonly { runId: string; step: string }[];
  /** Finished steps whose saved result was handed back after a restart instead of running them again. */
  readonly replays: readonly { runId: string; step: string; by: ReplaySource }[];
}

/**
 * Reads the ledger in order, step by step. Work that starts while an earlier start of the same step never finished was
 * cut off: a rerun. Work that starts after the step finished (or was replayed) is a finished step repeated.
 */
export function effectStats(entries: readonly EffectEntry[]): EffectStats {
  const steps = new Map<string, { runId: string; step: string; open: boolean; done: boolean; repeats: number }>();
  const inFlightReruns: { runId: string; step: string }[] = [];
  const replays: { runId: string; step: string; by: ReplaySource }[] = [];
  let executions = 0;
  let finished = 0;
  for (const entry of entries) {
    const key = `${entry.runId}\u0000${entry.step}`;
    const row = steps.get(key) ?? { runId: entry.runId, step: entry.step, open: false, done: false, repeats: 0 };
    steps.set(key, row);
    if (entry.phase === "start") {
      executions++;
      if (row.done) row.repeats++;
      else if (row.open) inFlightReruns.push({ runId: row.runId, step: row.step });
      row.open = true;
    } else if (entry.phase === "finish") {
      finished++;
      row.open = false;
      row.done = true;
    } else {
      replays.push({ runId: row.runId, step: row.step, by: entry.by ?? "journal" });
      row.open = false;
      row.done = true;
    }
  }
  const finishedRepeated = [...steps.values()].filter((row) => row.repeats > 0).map((row) => ({ runId: row.runId, step: row.step, times: row.repeats + 1 }));
  return { executions, finished, finishedRepeated, inFlightReruns, replays };
}

export const readEffects = (file: string): EffectEntry[] => readJsonLines<EffectEntry>(file);

export interface DrillEntry {
  readonly n: number;
  readonly at: string;
  readonly pid: number;
  readonly signal: string;
  /** What the crew was doing when the plug was pulled, from the last event it logged. */
  readonly during: string;
  readonly restartedAt: string | null;
  readonly downMs: number | null;
}

/** The drills ledger: one line when a plug is pulled, another when the crew is back. The latest line per drill wins. */
export function readDrills(file: string): DrillEntry[] {
  const byNumber = new Map<number, DrillEntry>();
  for (const entry of readJsonLines<DrillEntry>(file)) byNumber.set(entry.n, entry);
  return [...byNumber.values()].sort((a, b) => a.n - b.n);
}
