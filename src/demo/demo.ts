import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, type NightShiftConfig } from "../config.ts";
import { git } from "../git.ts";
import { currentNightId, effectStats, loadNight, nightPaths, readDrills, readEffects, statePaths, type EffectEntry } from "../state.ts";
import { supervise, type DrillPlan } from "../supervisor.ts";
import { TrustLedger } from "../trust.ts";
import type { LogEvent } from "../log.ts";
import { addOrder, issueLabel } from "../orders.ts";
import { startControlRoom, stopSignal, type ControlRoom } from "../serve.ts";
import { formatDuration, plural, readJsonLines } from "../util.ts";
import { ruleKey, startSonarSimulator, type Simulator, type SimulatorOptions } from "./sonar-simulator.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const EXAMPLE = resolve(HERE, "..", "..", "examples", "patient");
const FIXTURE = join(HERE, "patient-issues.json");
const STANDIN = join(HERE, "tirion-standin.ts");
const CLI = resolve(HERE, "..", "cli.ts");

/** Variables that could point the demo at real services, or override its config. None of them reach the demo crew. */
const DROP = /^(SONAR_|NIGHTSHIFT_|TIRION_|GITHUB_TOKEN$|GH_TOKEN$|SLACK_WEBHOOK_URL$|DISCORD_WEBHOOK_URL$)/;

export interface DemoOptions {
  readonly pullThePlug: boolean;
  /** Cut the line to SonarQube once the first fix is recorded, and restore it a little after a fix is held. */
  readonly cutTheCable?: boolean;
  readonly quiet: boolean;
  readonly seed: number;
  /** Where demo nights go. Default: .nightshift/demo under the current directory, never the repo's own runs/. */
  readonly baseDir?: string;
  /** How long the Tirion stand-in takes per fix. */
  readonly fixDelayMs?: number;
  /** How long the SonarQube simulator takes to analyze a branch. */
  readonly analysisDelayMs?: number;
  /** Leave the crew the demo's Night Order before the night starts. Default: yes. */
  readonly order?: boolean;
  /**
   * Open the control room for the demo night (port default 4747), and keep it open after the night until Ctrl+C, or
   * until `until` settles.
   */
  readonly serve?: { readonly port?: number; readonly until?: Promise<unknown> };
}

/** The demo's Night Order, as someone on the team left it before bed. */
export const DEMO_ORDER = {
  text: "Add a test that summarize() counts a refund without listing it when includeRefunds is not set, so the report.js refactor has a safety net.",
  path: "test/report.test.js",
} as const;

export interface PreparedDemo {
  readonly root: string;
  readonly repo: string;
  readonly configPath: string;
  readonly config: NightShiftConfig;
  readonly env: NodeJS.ProcessEnv;
  readonly simulator: Simulator;
}

/** The demo's environment: the caller's, minus anything that names a real service, a token or a config override. */
export function demoEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) if (!DROP.test(name)) out[name] = value;
  out.OMEGA_TELEMETRY = env.OMEGA_TELEMETRY ?? "0";
  return out;
}

/**
 * Builds a throwaway world for one demo night: a git repo made from examples/patient, a SonarQube simulator serving its
 * issues, a config that points the crew at both, and a trust ledger whose history benches one rule.
 */
export async function prepareDemo(
  options: Omit<DemoOptions, "pullThePlug" | "quiet" | "serve">,
  simulator: Pick<SimulatorOptions, "pullRequests"> = {},
): Promise<PreparedDemo> {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  const root = resolve(options.baseDir ?? join(".nightshift", "demo"), stamp);
  const repo = join(root, "repo");
  mkdirSync(root, { recursive: true });
  cpSync(EXAMPLE, repo, { recursive: true });
  const identity = ["-c", "user.name=Demo Team", "-c", "user.email=demo@example.invalid"];
  await git(repo, ["init", "-q", "-b", "main"]);
  await git(repo, ["add", "-A"]);
  await git(repo, [...identity, "commit", "-q", "-m", "The patient: a small shop module with open SonarQube issues"]);

  const sonar = await startSonarSimulator({
    ...simulator,
    repo,
    projectKey: "patient",
    baseBranch: "main",
    issuesFile: FIXTURE,
    analysisDelayMs: options.analysisDelayMs ?? 2_500,
  });
  const configPath = join(root, "nightshift.config.json");
  const file = {
    repo: { path: "repo", baseBranch: "main", remote: "origin", github: null, authorName: "Night Shift (demo)", authorEmail: "night-shift@users.noreply.github.com" },
    sonar: { url: sonar.url, organization: null, projectKey: "patient", branch: null },
    night: { end: "+30m", patrolMinutes: 1, patrolUntilEnd: false },
    budget: { riskPoints: 20, maxFixes: 8, maxAttempts: 2, maxPerFile: 1 },
    tirion: { command: process.execPath, args: [STANDIN, "--delay-ms", String(options.fixDelayMs ?? 1_500)], access: "workspace", timeoutSeconds: 120, passEnv: [], vortex: false },
    checks: { setup: null, test: [process.execPath, "--test"], timeoutSeconds: 120 },
    publish: { mode: "local", draft: true, autoMerge: false, labels: ["night-shift"], gateTimeoutMinutes: 2, gatePollSeconds: 1 },
    model: "offline",
    drill: { maxDrills: DEMO_DRILLS.length, minMinutes: 1, maxMinutes: 2, restartDelaySeconds: 2, seed: options.seed },
    stateDir: ".nightshift",
    runsDir: "runs",
    simulated: true,
  };
  writeFileSync(configPath, `${JSON.stringify(file, null, 2)}\n`);
  const env = demoEnv(process.env);
  const { config } = loadConfig({ configPath, env });

  // Three earlier nights went badly for S3776 (cognitive complexity): the ledger benches the rule tonight.
  const ledger = new TrustLedger(statePaths(config).trust);
  for (const [n, night] of ["2026-12-08", "2026-12-10", "2026-12-12"].entries()) {
    await ledger.record({
      rule: ruleKey("S3776"),
      verdict: "failure",
      issueKey: `AZnsHistory0${n + 1}`,
      night,
      attempt: 1,
      source: "history",
      reason: n === 1 ? "a person closed the PR: the split changed behaviour" : "tests failed after the refactor",
      at: `${night}T02:${10 + n}:00.000Z`,
    });
  }
  // Someone on the team left the crew an order before bed. The rule for report.js's complexity is benched because its
  // refactors kept breaking behaviour; a test that pins down how refunds are reported is what that refactor needs first.
  if (options.order ?? true) {
    const added = addOrder(config.stateDir, DEMO_ORDER);
    if (!added.ok) throw new Error(`The demo could not leave its Night Order: ${added.error}`);
  }
  return { root, repo, configPath, config, env, simulator: sonar };
}

/** Steps whose latest effect line is a start: they were running when the plug was pulled, or are running now. */
function inFlight(entries: readonly EffectEntry[], step: string): string[] {
  const last = new Map<string, EffectEntry["phase"]>();
  for (const entry of entries) if (entry.step === step) last.set(entry.runId, entry.phase);
  return [...last].filter(([, phase]) => phase === "start").map(([runId]) => runId);
}

const finished = (entries: readonly EffectEntry[], step: string): number => entries.filter((e) => e.step === step && e.phase === "finish").length;

function effectsNow(config: NightShiftConfig): EffectEntry[] {
  const id = currentNightId(config);
  return id ? readEffects(nightPaths(config, id).effects) : [];
}

/**
 * The demo's four pulls of the plug, one for each way a step can be caught:
 * 1. mid-fix, while Tirion is working: the fix is cut off, and runs again after the restart;
 * 2. the instant after Omega's journal recorded a commit, before the checkpoint: the journal hands the commit back;
 * 3. mid-gate, while SonarQube is still analysing: the crew picks the attempt up again at the gate;
 * 4. the instant after a publish saved its result, before Omega's journal recorded it: the saved result is handed back.
 */
export const DEMO_DRILLS: readonly DrillPlan[] = [
  {
    when: (config) => {
      const effects = effectsNow(config);
      return finished(effects, "record") >= 1 && inFlight(effects, "fix").length > 0;
    },
  },
  { parkAt: "journaled:commit" },
  {
    when: (config) => {
      const effects = effectsNow(config);
      return finished(effects, "record") >= 2 && inFlight(effects, "gate").length > 0;
    },
  },
  { parkAt: "saved:publish" },
];

/** What the cable drill did, for the summary. */
export interface CableRecord {
  cutAt: number | null;
  restoredAt: number | null;
  /** The item whose fix was held while the cable was cut, if one was. */
  held: string | null;
}

/**
 * The cable drill. The crew runs in its own process, so cutting the simulator's line from here looks to it exactly like
 * the network going away: connections are dropped, and nothing in the crew is told. Once the first fix is recorded the
 * line is cut; the next fix is made, checked and committed on this machine and held at the gate. Two seconds after the
 * crew holds it (or once a second fix is recorded, whichever comes first), the line comes back.
 */
export function cableDrill(config: NightShiftConfig, simulator: Pick<Simulator, "cut" | "restore">, say: (text: string) => void): { stop(): void; record: CableRecord } {
  const record: CableRecord = { cutAt: null, restoredAt: null, held: null };
  let restoreAt: number | null = null;
  const tick = () => {
    const effects = effectsNow(config);
    if (record.cutAt === null) {
      if (finished(effects, "record") < 1) return;
      simulator.cut();
      record.cutAt = Date.now();
      say("\n[cable] CUT: SonarQube can no longer be reached (every connection is dropped). The crew is not told.\n");
      return;
    }
    if (record.restoredAt !== null) return;
    if (restoreAt === null) {
      const id = currentNightId(config);
      const held = id ? loadNight(nightPaths(config, id).state)?.items.find((i) => i.status === "held") : undefined;
      if (held) {
        record.held = held.key;
        restoreAt = Date.now() + 2_000;
      } else if (finished(effects, "record") >= 2) restoreAt = Date.now();
    }
    if (restoreAt !== null && Date.now() >= restoreAt) {
      simulator.restore();
      record.restoredAt = Date.now();
      say(`\n[cable] RESTORED after ${formatDuration(record.restoredAt - record.cutAt)}. The crew finds out on its own.\n`);
    }
  };
  const timer = setInterval(() => {
    try {
      tick();
    } catch {
      // A file caught mid-write: look again on the next tick.
    }
  }, 250);
  return { stop: () => clearInterval(timer), record };
}

type Say = (text: string) => void;
type Night = NonNullable<ReturnType<typeof loadNight>>;

function introduce(options: DemoOptions, repo: string, say: Say): void {
  say(`Night Shift demo (SIMULATED): a SonarQube simulator and a scripted Tirion stand-in, no keys, nothing leaves this machine.`);
  say(`Working copy: ${repo}`);
  if (options.pullThePlug) {
    say(
      "Pull-the-plug is on: the crew is killed four times (SIGKILL to its whole process group) and restarted each time:\n" +
        "mid-fix, right after Omega's journal recorded a commit, mid-gate, and right after a publish saved its result.\n",
    );
  } else say("");
  if (options.cutTheCable) {
    say(
      "Cut-the-cable is on: once the first fix is recorded, SonarQube's line is cut. The crew keeps working on this machine\n" +
        "(SonarSource's rules here, the rule cache) and holds the fix it cannot send; the line comes back and the fix goes out.\n",
    );
  }
}

function sayItems(night: Night, say: Say): void {
  for (const item of night.items) {
    say(`  ${item.status.padEnd(13)} ${issueLabel(item.issue).padEnd(32)} ${plural(item.attempts.length, "attempt")}: ${item.note}`);
  }
  if (night.plan) say(`  Left for people: ${night.plan.skipped.map((s) => `${s.rule.split(":").pop()} in ${s.path} (${s.code})`).join(", ") || "nothing"}.`);
}

function sayLedger(stats: ReturnType<typeof effectStats>, say: Say): void {
  const short = (runId: string) => runId.split("/").slice(1).join(" ");
  const listed = (rows: readonly { runId: string; step: string }[]) => (rows.length ? ` (${rows.map((r) => `${r.step} of ${short(r.runId)}`).join("; ")})` : "");
  const byJournal = stats.replays.filter((r) => r.by === "journal");
  const bySaved = stats.replays.filter((r) => r.by === "step-result");
  say(`    finished steps repeated: ${stats.finishedRepeated.length}`);
  say(`    cut off mid-way and run again: ${stats.inFlightReruns.length}${listed(stats.inFlightReruns)}`);
  say(`    handed back by Omega's journal instead of running again: ${byJournal.length}${listed(byJournal)}`);
  say(`    handed back from a step's saved result instead of running again: ${bySaved.length}${listed(bySaved)}`);
}

/** The cable drill as the drill saw it, then as the crew recorded it. */
function sayCable(record: CableRecord, night: Night, eventsFile: string, started: number, say: Say): void {
  const events = readJsonLines<LogEvent>(eventsFile);
  const held = new Set(events.filter((e) => e.kind === "verdict-held").map((e) => String(e.data?.runId ?? e.at)));
  const released = events.filter((e) => e.kind === "released" && e.data?.status !== undefined).length;
  const outages = night.outages ?? [];
  const { cutAt, restoredAt } = record;
  if (cutAt === null) say("  Cable: never cut (the crew finished no fix before the night ended).");
  else {
    const back = restoredAt === null ? "never restored" : `restored ${formatDuration(restoredAt - cutAt)} later`;
    say(`  Cable: cut ${formatDuration(cutAt - started)} in, ${back}.`);
  }
  const reasons = outages.map((o) => (o.reason.length > 100 ? `${o.reason.slice(0, 99)}…` : o.reason)).join("; ") || "none";
  say(`  The crew's view: ${plural(outages.length, "outage")} on record (${reasons}); fixes held: ${held.size}; released: ${released}.`);
}

export async function runDemo(options: DemoOptions): Promise<number> {
  const started = Date.now();
  const demo = await prepareDemo(options);
  const { config, simulator } = demo;
  const say: Say = (text) => console.log(text);
  introduce(options, demo.repo, say);
  const cable = options.cutTheCable ? cableDrill(config, simulator, say) : null;
  let room: ControlRoom | null = null;
  let code: number;
  try {
    if (options.serve) {
      room = await startControlRoom({ config, port: options.serve.port });
      say(`Control room: ${room.url}\nOpen it in a browser on this machine to watch the night; it stays open after the night until Ctrl+C.\n`);
    }
    code = await supervise({
      config,
      env: demo.env,
      drill: options.pullThePlug,
      seed: options.seed,
      echo: !options.quiet,
      workerArgv: (night) => [CLI, "start", "--worker", "--config", demo.configPath, ...(options.quiet ? ["--quiet"] : []), ...(night ? ["--night", night] : [])],
      drills: options.pullThePlug ? DEMO_DRILLS : undefined,
    });
  } catch (error) {
    // Nobody will press Ctrl+C for a night that never ran: close the room, or it would hold the process open.
    await room?.close();
    throw error;
  } finally {
    cable?.stop();
    await simulator.close();
  }
  const result = summarize({ options, demo, cable, code, started, say });
  if (room) {
    say(`\nThe control room is still open at ${room.url} (Ctrl+C closes it).`);
    await (options.serve?.until ?? stopSignal());
    await room.close();
  }
  return result;
}

/** What the demo night came to, from the crew's own records; returns the demo's exit code. */
function summarize(run: { options: DemoOptions; demo: PreparedDemo; cable: { record: CableRecord } | null; code: number; started: number; say: Say }): number {
  const { options, demo, cable, code, started, say } = run;
  const { config } = demo;
  const id = currentNightId(config);
  const paths = id ? nightPaths(config, id) : null;
  const night = paths ? loadNight(paths.state) : undefined;
  if (!paths || !night) {
    console.error(`The demo crew did not leave a night on record (exit ${code}).`);
    return 1;
  }
  const stats = effectStats(readEffects(paths.effects));
  const drills = readDrills(paths.drills);
  say("");
  say(`Demo night ${night.id} finished in ${formatDuration(Date.now() - started)} with phase "${night.phase}" (exit ${code}).`);
  sayItems(night, say);
  say(`  Crew processes: ${night.processes.length}; plugs pulled: ${drills.length}. From the effects ledger (${paths.effects}):`);
  sayLedger(stats, say);
  if (cable) sayCable(cable.record, night, paths.events, started, say);
  say(`  Morning report: ${paths.reportMd}`);
  say(`                  ${paths.reportHtml}`);
  say(`  Night log:      ${paths.humanLog}`);
  say(`  The fixes:      git -C ${demo.repo} log --oneline --branches='night-shift/*'`);
  if (stats.finishedRepeated.length > 0) {
    console.error(`\nCLAIM FAILED: ${stats.finishedRepeated.length} finished step(s) ran again: ${stats.finishedRepeated.map((r) => `${r.runId} ${r.step} x${r.times}`).join(", ")}`);
    return 1;
  }
  if (options.pullThePlug && drills.length < DEMO_DRILLS.length) {
    console.error(`\nThe demo meant to pull the plug ${DEMO_DRILLS.length} times but did so ${drills.length} time(s); the crew finished first.`);
  }
  return code === 0 && night.phase === "done" ? 0 : 1;
}
