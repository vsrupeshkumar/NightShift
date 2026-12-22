#!/usr/bin/env node
/**
 * Night Shift's command line. Omega's anonymous usage telemetry stays off unless OMEGA_TELEMETRY is set, and that has to
 * be decided before anything loads Omega, so every module that does is imported lazily below.
 */
import { randomInt } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { ConfigError, loadConfig, type NightShiftConfig, type Secrets } from "./config.ts";
import type { NightState } from "./state.ts";
import { cancelOrder, issueLabel, isOrder, leaveOrder, orderIssue, orderStatus, readOrders } from "./orders.ts";
import type { SonarIssue } from "./sonar.ts";
import { clockTime, formatDuration, isAlive, plural, readJsonLines, spot } from "./util.ts";

const CLI = fileURLToPath(import.meta.url);

/** True when this file is the program being run, not a module that a test imported. */
const invokedDirectly = (() => {
  try {
    return Boolean(process.argv[1]) && realpathSync.native(process.argv[1]!) === realpathSync.native(CLI);
  } catch {
    return false;
  }
})();

// Secrets can sit in a .env file where the crew is started (see .env.example); values already in the environment win.
if (invokedDirectly && existsSync(".env")) process.loadEnvFile(".env");
process.env.OMEGA_TELEMETRY ??= "0";
const EXIT_USAGE = 2;

const HELP = `Night Shift: a crew of AI agents that works through your SonarQube issues, and the tasks you leave it, overnight.
Omega runs the crew, Tirion makes each fix, SonarQube's quality gate decides, and a person merges.

Usage: night-shift <command> [options]

Commands
  init       Set Night Shift up for a repository: read its GitHub name, branch, SonarQube project and test
             command, write nightshift.config.json and a .env of keys, and list what is left to do by hand.
  start      Start tonight's shift. A supervisor restarts the crew if it dies, and resumes where it stopped.
  status     Show the current night: phase, items, crew processes, drills and the last log lines.
  order      Leave the crew a Night Order: a task in plain words for one file, done first at the next night and
             checked like any fix. night-shift order "Add a test for refunds" --file test/report.test.js
  orders     Show the Night Orders: waiting, taken on (and how each went), or cancelled.
  plan       Dry run: show which orders and issues the crew would take tonight, and why it would leave the rest.
  report     Rebuild a night's morning report from its saved state (never delivers it).
  sync       After a night the line went down: send out the fixes the crew held, ask SonarQube's gate, patrol once,
             rebuild the report, and post the summary again where posting failed.
  demo       Run a whole night in about a minute with no keys: a SonarQube simulator and a scripted Tirion
             stand-in work on the example project in examples/patient.
  doctor     Check tools, tokens and access before a real night.
  guard      Watch, verify and selectively replay agent edits (night-shift guard --help)
  vault      Protect and restore encrypted Git workspaces (night-shift vault --help)
  recovery   Open StillGone or verify a workspace recovery (night-shift recovery --help)
  serve      Open the control room: a page on this machine that follows the night as the crew works it and takes
             Night Orders. It needs no network, and only this machine can reach it.

Options
  --repo <path>     The repository to set up (init; default: this folder)
  --force           Replace nightshift.config.json and .env if they are there (init)
  --config <file>   Config file (default: nightshift.config.json, or $NIGHTSHIFT_CONFIG)
  --until <time>    When the night ends: 06:30, or +6h30m from now (start)
  --preflight       Check readiness once before starting a new supervisor or foreground crew (start)
  --json            Print a machine-readable readiness report (doctor)
  --drill           Pull the plug on the crew at random times and bring it back (start)
  --seed <n>        Seed for the drill times, to replay a night's drills (start, demo)
  --no-supervisor   Run the crew in this process, with no restarts (start)
  --night <id>      Which night (status, report, sync)
  --pull-the-plug   Pull the plug on the crew four times mid-night, at chosen moments, and let it recover (demo)
  --serve           Open the control room for the demo night, and keep it open after the night until Ctrl+C (demo)
  --port <n>        The control room's port on 127.0.0.1 (serve, demo --serve; default 4747, 0 for any free port)
  --file <path>     The one file a Night Order may change, relative to the repository (order)
  --line <n>        The line the order is about, to show Tirion the code around it (order)
  --cancel <id>     Take back a Night Order the crew has not taken on yet (order)
  --cut-the-cable   Cut the line to SonarQube after the first fix: the crew keeps working on this machine, holds
                    what it cannot send, and releases it when the line is back (demo)
  --park-at <point> Drill aid for a crew process: stop once at <point>:<step> (work, saved or journaled; brief to
                    record), such as journaled:commit, so the supervisor pulls the plug at that exact instant
  --quiet           Do not echo the night's log to the terminal
  -h, --help        Show this help

Exit codes: 0 done, 1 failed, 2 usage or config error, 3 another crew is already on shift.`;

type Values = {
  config?: string;
  until?: string;
  drill?: boolean;
  seed?: string;
  json?: boolean;
  preflight?: boolean;
  worker?: boolean;
  night?: string;
  quiet?: boolean;
  "no-supervisor"?: boolean;
  "pull-the-plug"?: boolean;
  "cut-the-cable"?: boolean;
  "park-at"?: string;
  file?: string;
  line?: string;
  cancel?: string;
  serve?: boolean;
  port?: string;
  repo?: string;
  force?: boolean;
  help?: boolean;
};

function parse(argv: readonly string[]): { command: string | undefined; values: Values; extra: string[] } {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      config: { type: "string", short: "c" },
      until: { type: "string" },
      drill: { type: "boolean" },
      seed: { type: "string" },
      json: { type: "boolean" },
      preflight: { type: "boolean" },
      worker: { type: "boolean" },
      night: { type: "string" },
      quiet: { type: "boolean", short: "q" },
      "no-supervisor": { type: "boolean" },
      "pull-the-plug": { type: "boolean" },
      "cut-the-cable": { type: "boolean" },
      "park-at": { type: "string" },
      file: { type: "string" },
      line: { type: "string" },
      cancel: { type: "string" },
      serve: { type: "boolean" },
      port: { type: "string" },
      repo: { type: "string" },
      force: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, ...extra] = positionals;
  return { command, values: values as Values, extra };
}

function load(values: Values): { config: NightShiftConfig; secrets: Secrets; source: string } {
  return loadConfig({ configPath: values.config });
}

function parseSeed(raw: string | undefined, fallback: number | null): number {
  if (raw === undefined) return fallback ?? randomInt(2 ** 31);
  const seed = Number(raw);
  if (!Number.isInteger(seed)) throw new UsageError(`--seed must be a whole number (got "${raw}").`);
  return seed;
}

class UsageError extends Error {
  override readonly name = "UsageError";
}

/** One crew process. A stop signal is written into the night's record, so the morning report can tell it from a crash. */
async function worker(config: NightShiftConfig, secrets: Secrets, values: Values): Promise<number> {
  const [{ runNight }, state, { NightLog }, { parseParkSpec }] = await Promise.all([import("./night.ts"), import("./state.ts"), import("./log.ts"), import("./park.ts")]);
  let park;
  try {
    park = values["park-at"] === undefined ? undefined : parseParkSpec(values["park-at"]);
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  const stop = (signal: NodeJS.Signals) => {
    try {
      const id = values.night ?? state.currentNightId(config);
      if (id) {
        const paths = state.nightPaths(config, id);
        const night = state.loadNight(paths.state);
        const me = night?.processes.find((p) => p.pid === process.pid && p.endedAt === null);
        if (night && me) {
          me.endedAt = new Date().toISOString();
          me.how = `stopped by ${signal}`;
          state.saveNight(paths.state, night);
          new NightLog({ humanFile: paths.humanLog, eventsFile: paths.events, echo: !values.quiet }).line(
            "Watchman",
            `Asked to stop (${signal}). Everything finished is saved; \`night-shift start\` resumes from here.`,
            "stopped",
            { signal },
          );
        }
      }
    } finally {
      process.exit(signal === "SIGINT" ? 130 : 143);
    }
  };
  process.once("SIGINT", () => stop("SIGINT"));
  process.once("SIGTERM", () => stop("SIGTERM"));
  const result = await runNight({ config, secrets, env: process.env, until: values.until, night: values.night, echo: !values.quiet, park });
  console.log(result.message);
  return result.exitCode;
}

async function start(values: Values): Promise<number> {
  const setup = load(values);
  const { config, secrets } = setup;
  if (values.preflight && await reportReadiness(setup, false)) {
    console.error("Shift not started. Run night-shift doctor after fixing the failed checks.");
    return 1;
  }
  if (values.worker || values["no-supervisor"]) return worker(config, secrets, values);
  const { supervise } = await import("./supervisor.ts");
  const seed = parseSeed(values.seed, config.drill.seed);
  if (values.drill) {
    console.log(
      `Drills on: up to ${config.drill.maxDrills} pulls of the plug, each ${config.drill.minMinutes}-${config.drill.maxMinutes} min after the crew (re)starts. Seed ${seed}.`,
    );
  }
  const passthrough = [...(values.config ? ["--config", values.config] : []), ...(values.until ? ["--until", values.until] : []), ...(values.quiet ? ["--quiet"] : [])];
  return supervise({
    config,
    env: process.env,
    drill: Boolean(values.drill),
    seed,
    echo: !values.quiet,
    workerArgv: (night) => [CLI, "start", "--worker", ...passthrough, ...(night ? ["--night", night] : [])],
  });
}

type StateModule = typeof import("./state.ts");

/** A night's paths and saved state, or null after saying it has none. */
function savedNight(state: StateModule, config: NightShiftConfig, id: string): { paths: ReturnType<StateModule["nightPaths"]>; night: NightState } | null {
  const paths = state.nightPaths(config, id);
  const night = state.loadNight(paths.state);
  if (!night) {
    console.log(`Night ${id} has no saved state at ${paths.state}.`);
    return null;
  }
  return { paths, night };
}

async function status(values: Values): Promise<number> {
  const { config } = load(values);
  const state = await import("./state.ts");
  const id = values.night ?? state.currentNightId(config);
  if (!id) {
    console.log("No night on record yet. Start one with `night-shift start`, or watch one with `night-shift demo`.");
    return 0;
  }
  const saved = savedNight(state, config, id);
  if (!saved) return 1;
  const { paths, night } = saved;
  const left = Date.parse(night.endAt) - Date.now();
  const last = night.processes.at(-1);
  const restarts = Math.max(0, night.processes.length - 1);
  const drills = state.readDrills(paths.drills);
  console.log(`Night ${night.id}${night.simulated ? " (SIMULATED)" : ""}: phase ${night.phase}`);
  let progress = left > 0 ? ` (${formatDuration(left)} left)` : " (past its end)";
  if (night.phase === "done") progress = `, finished ${night.finishedAt ? clockTime(new Date(night.finishedAt)) : "?"}`;
  console.log(`  On shift ${clockTime(new Date(night.startedAt))} to ${clockTime(new Date(night.endAt))}${progress}.`);
  if (last) {
    const alive = last.endedAt === null && isAlive(last.pid);
    console.log(`  Crew processes: ${night.processes.length} (${restarts} restart${restarts === 1 ? "" : "s"}); last pid ${last.pid}, ${alive ? "running" : (last.how ?? "not running")}.`);
  }
  if (drills.length) console.log(`  Drills: ${drills.length}; ${drills.map((d) => `#${d.n} during "${d.during.slice(0, 60)}"${d.downMs !== null ? `, down ${formatDuration(d.downMs)}` : ", not back yet"}`).join("; ")}.`);
  if (night.items.length) {
    console.log(`  Items:`);
    for (const item of night.items) {
      let where = "";
      if (item.pr) where = item.pr.local ? `branch ${item.pr.branch}` : `PR #${item.pr.number}`;
      console.log(
        `    ${item.status.padEnd(14)} ${issueLabel(item.issue).padEnd(40)} ${`attempts ${item.attempts.length}`.padEnd(11)} ${where}`,
      );
    }
  }
  const events = readJsonLines<{ at: string; actor: string; message: string }>(paths.events).slice(-8);
  if (events.length) {
    console.log("  Last log lines:");
    for (const e of events) console.log(`    ${clockTime(new Date(e.at))}  ${e.actor.padEnd(10)} ${e.message.slice(0, 160)}`);
  }
  if (night.phase === "done") console.log(`  Morning report: ${paths.reportMd}`);
  return 0;
}

/** How the dry run names what it would take or leave: an order by its number, an issue by its rule. */
const planLabel = (issue: SonarIssue): string => (isOrder(issue) ? issueLabel(issue) : `${issue.rule} in ${spot(issue)}`);

async function planCommand(values: Values): Promise<number> {
  const { config, secrets } = load(values);
  const [{ SonarClient }, { TrustLedger }, { plan }, git, state] = await Promise.all([
    import("./sonar.ts"),
    import("./trust.ts"),
    import("./planner.ts"),
    import("./git.ts"),
    import("./state.ts"),
  ]);
  const sonar = new SonarClient({ url: config.sonar.url, projectKey: config.sonar.projectKey, organization: config.sonar.organization, token: secrets.sonarToken });
  const auth = git.gitAuthEnv(secrets.githubToken, await git.remoteUrl(config.repo.path, config.repo.remote));
  const base = await git.resolveBase(config.repo.path, config.repo.remote, config.repo.baseBranch, auth);
  const issues = await sonar.openIssues({ kind: "main" });
  const trust = await new TrustLedger(state.statePaths(config).trust).snapshot(config.rules.benchAfter, config.rules.benchBelow);
  const files = new Set((await git.git(config.repo.path, ["ls-tree", "-r", "--name-only", base.sha])).stdout.split("\n"));
  const orders = readOrders(config.stateDir).filter((o) => o.status === "waiting").map(orderIssue);
  const result = plan({ issues, orders, config, trust, fileExists: (path) => files.has(path) });
  const ordersNote = orders.length ? ` and ${plural(orders.length, "Night Order")} waiting` : "";
  console.log(`Dry run against ${base.ref} (${base.sha.slice(0, 7)}): ${issues.length} open issues in ${config.sonar.projectKey}${ordersNote}. Nothing is changed.`);
  console.log(`\nTonight the crew would take ${result.picked.length}, for ${result.budget.used} of ${result.budget.total} risk points:`);
  for (const [i, p] of result.picked.entries()) {
    const detail = isOrder(p.issue) ? `risk ${p.risk}` : `[${p.issue.severity}] risk ${p.risk}, trust ${p.trust.toFixed(2)}`;
    console.log(`  ${String(i + 1).padStart(2)}. ${planLabel(p.issue)} ${detail}`);
    console.log(`      ${p.issue.message}`);
  }
  if (result.skipped.length) {
    console.log(`\nIt would leave ${result.skipped.length}:`);
    for (const s of result.skipped) console.log(`  - ${planLabel(s.issue)}: ${s.reason}`);
  }
  const benched = [...trust.values()].filter((t) => t.benched);
  if (benched.length) console.log(`\nBenched rules: ${benched.map((t) => `${t.rule} (trust ${t.mean.toFixed(2)} after ${t.judged})`).join(", ")}.`);
  return 0;
}

async function reportCommand(values: Values): Promise<number> {
  const { config } = load(values);
  const [state, { writeReport }, { TrustLedger }, { scribeModel }] = await Promise.all([import("./state.ts"), import("./report.ts"), import("./trust.ts"), import("./model.ts")]);
  const id = values.night ?? state.currentNightId(config);
  if (!id) {
    console.log("No night on record yet.");
    return 1;
  }
  const saved = savedNight(state, config, id);
  if (!saved) return 1;
  const { paths, night } = saved;
  const scribe = scribeModel(config.model, process.env, (reason) => console.error(`Scribe: ${reason}`));
  const written = await writeReport({ night, config, paths, trust: new TrustLedger(state.statePaths(config).trust), scribe, env: process.env, deliver: false });
  console.log(`${night.phase === "done" ? "Rebuilt" : `Wrote an interim report (the night is still in phase ${night.phase}):`} ${written.markdownPath} and ${written.htmlPath}`);
  return 0;
}

async function syncCommand(values: Values): Promise<number> {
  const { config, secrets } = load(values);
  const { syncNight } = await import("./sync.ts");
  const result = await syncNight({ config, secrets, env: process.env, night: values.night, echo: !values.quiet });
  console.log(result.message);
  return result.exitCode;
}

/** `night-shift order "<text>" --file <path>`, or `night-shift order --cancel <id>`. */
async function orderCommand(values: Values, words: readonly string[]): Promise<number> {
  const { config } = load(values);
  if (values.cancel !== undefined) {
    if (words.length || values.file) throw new UsageError("--cancel takes only the order's number: night-shift order --cancel 3");
    const id = Number(values.cancel);
    if (!Number.isInteger(id) || id < 1) throw new UsageError(`--cancel needs an order's number (got "${values.cancel}").`);
    const result = cancelOrder(config.stateDir, id);
    if (!result.ok) {
      console.error(result.error);
      return 1;
    }
    console.log(`Cancelled order ${id}: "${result.order.text}".`);
    return 0;
  }
  if (!values.file) throw new UsageError('An order names the one file it may change: night-shift order "<what to do>" --file <path> [--line <n>]');
  const line = values.line === undefined ? null : Number(values.line);
  if (line !== null && (!Number.isInteger(line) || line < 1)) throw new UsageError(`--line must be a whole number from 1 (got "${values.line}").`);
  const result = leaveOrder(config, { text: words.join(" "), file: values.file, line });
  if (!result.ok) throw new UsageError(result.error);
  const { order } = result;
  console.log(`Order ${order.id} is in: ${spot(order)}: "${order.text}"`);
  console.log("The crew takes it first at the next night (night-shift start), checks it like any fix, and opens a draft PR for you to review.");
  console.log(`See every order with \`night-shift orders\`; take this one back with \`night-shift order --cancel ${order.id}\`.`);
  return 0;
}

async function ordersCommand(values: Values): Promise<number> {
  const { config } = load(values);
  const state = await import("./state.ts");
  const orders = readOrders(config.stateDir);
  if (!orders.length) {
    console.log('No Night Orders yet. Leave one with: night-shift order "<what to do>" --file <path>');
    return 0;
  }
  const nightOf = state.nightReader(config);
  for (const order of orders) {
    console.log(`  ${String(order.id).padStart(3)}. ${orderStatus(order, nightOf).padEnd(34)} ${spot(order)}`);
    console.log(`       "${order.text}"`);
  }
  return 0;
}

async function initCommand(values: Values): Promise<number> {
  const { init, initText } = await import("./init.ts");
  try {
    console.log(initText(init({ cwd: process.cwd(), repo: values.repo, force: Boolean(values.force), env: process.env })));
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  return 0;
}

async function doctorCommand(values: Values): Promise<number> {
  return reportReadiness(load(values), Boolean(values.json));
}

async function reportReadiness({ config, secrets, source }: ReturnType<typeof load>, json: boolean): Promise<number> {
  const { doctor } = await import("./doctor.ts");
  const checks = await doctor(config, secrets, process.env);
  const failed = checks.filter((c) => c.level === "fail").length;
  const warnings = checks.filter((c) => c.level === "warn").length;
  const mode = config.simulated ? "demo" : "live";
  if (json) {
    console.log(JSON.stringify({ mode, source, publish: config.publish.mode, ready: failed === 0, failed, warnings, checks }));
    return failed ? 1 : 0;
  }
  console.log(`Config: ${source} (${mode}, ${config.publish.mode})`);
  const mark = { ok: "✓", warn: "!", fail: "✗" } as const;
  for (const check of checks) console.log(`${mark[check.level]} ${check.name.padEnd(30)} ${check.detail}`);
  if (failed === 0) console.log(config.simulated ? "\nDemo checks passed. Live services were not tested." : "\nLive setup checks passed.");
  else if (failed === 1) console.log("\n1 check failed; fix it before a real night.");
  else console.log(`\n${failed} checks failed; fix them before a real night.`);
  return failed ? 1 : 0;
}

async function demoCommand(values: Values): Promise<number> {
  const port = parsePort(values.port);
  if (port !== undefined && !values.serve) throw new UsageError("--port is for the control room: night-shift demo --serve --port <n>");
  const { runDemo } = await import("./demo/demo.ts");
  return runDemo({
    pullThePlug: Boolean(values["pull-the-plug"]),
    cutTheCable: Boolean(values["cut-the-cable"]),
    quiet: Boolean(values.quiet),
    seed: parseSeed(values.seed, 7),
    serve: values.serve ? { port } : undefined,
  });
}

/** The control room's port, or undefined for its default. */
function parsePort(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const port = Number(raw);
  if (!/^\d+$/.test(raw) || port > 65_535) throw new UsageError(`--port must be a whole number from 0 to 65535 (got "${raw}"); 0 picks any free port.`);
  return port;
}

/** `night-shift serve`: the control room, open until Ctrl+C. */
async function serveCommand(values: Values): Promise<number> {
  const { config } = load(values);
  const port = parsePort(values.port);
  const { startControlRoom, stopSignal } = await import("./serve.ts");
  const room = await startControlRoom({ config, port });
  console.log(`Night Shift control room for ${config.sonar.projectKey}: ${room.url}`);
  console.log("Open the link in a browser on this machine: it carries the page's key, and nothing else can reach the page. Ctrl+C closes it.");
  await stopSignal();
  await room.close();
  console.log("Control room closed.");
  return 0;
}

export async function main(argv: readonly string[]): Promise<number> {
  if (argv[0] === "guard" || argv[0] === "recovery" || argv[0] === "vault") {
    try {
      if (argv[0] === "guard") {
        const { guard } = await import("./guard/cli.ts");
        return await guard(argv.slice(1));
      }
      if (argv[0] === "vault") {
        const { vault } = await import("./vault/cli.ts");
        return await vault(argv.slice(1));
      }
      const { recovery } = await import("./recovery/cli.ts");
      return await recovery(argv.slice(1));
    } catch (error) {
      console.error(error instanceof Error ? error.message : "Recovery stopped.");
      return 1;
    }
  }
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(argv);
  } catch (error) {
    console.error(`${(error as Error).message}\n\n${HELP}`);
    return EXIT_USAGE;
  }
  const { command, values, extra } = parsed;
  if (values.help || command === "help" || command === undefined) {
    console.log(HELP);
    return command === undefined && !values.help ? EXIT_USAGE : 0;
  }
  if ((values.json && command !== "doctor") || (values.preflight && command !== "start")) {
    console.error("Use --json with doctor and --preflight with start.");
    return EXIT_USAGE;
  }
  // Only an order takes words of its own: the task, as a person would say it.
  if (extra.length && command !== "order") {
    console.error(`Unexpected argument${extra.length === 1 ? "" : "s"}: ${extra.join(" ")}\n\n${HELP}`);
    return EXIT_USAGE;
  }
  const commands: Record<string, (values: Values) => Promise<number>> = {
    init: initCommand,
    start,
    status,
    plan: planCommand,
    report: reportCommand,
    sync: syncCommand,
    doctor: doctorCommand,
    demo: demoCommand,
    order: (v) => orderCommand(v, extra),
    orders: ordersCommand,
    serve: serveCommand,
  };
  const run = commands[command];
  if (!run) {
    console.error(`Unknown command "${command}".\n\n${HELP}`);
    return EXIT_USAGE;
  }
  try {
    return await run(values);
  } catch (error) {
    if (error instanceof ConfigError || error instanceof UsageError) {
      console.error(error.message);
      return EXIT_USAGE;
    }
    // The message is for people; the stack trace only helps someone debugging Night Shift itself.
    const detail = process.env.NIGHTSHIFT_DEBUG ? ((error as Error).stack ?? String(error)) : errorText(error);
    console.error(`night-shift ${command} failed: ${detail}`);
    return 1;
  }
}

function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return process.env.NIGHTSHIFT_DEBUG ? error.message : `${error.message} (set NIGHTSHIFT_DEBUG=1 for the stack trace)`;
}

if (invokedDirectly) {
  const code = await main(process.argv.slice(2));
  process.exitCode = code;
  // Anything still holding the event loop open (a keep-alive socket, a stray timer) must not keep a finished run alive.
  setTimeout(() => process.exit(code), 1_000).unref();
}
