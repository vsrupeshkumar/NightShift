import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { NightShiftConfig } from "./config.ts";
import { NightLog, type LogEvent } from "./log.ts";
import { EXIT_LOCKED } from "./night.ts";
import { readParked } from "./park.ts";
import { currentNightId, loadNight, nightPaths, type DrillEntry } from "./state.ts";
import { formatDuration, readJsonLines, seededRandom, sleep } from "./util.ts";

export interface SuperviseOptions {
  readonly config: NightShiftConfig;
  /**
   * The command line for one crew process, such as `[cli.ts, "start", "--worker"]`. Once the supervisor knows which night
   * its crew started, it passes that night's id, so a restart resumes that night and never starts another.
   */
  readonly workerArgv: (night: string | null) => readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly drill: boolean;
  readonly seed: number;
  readonly echo: boolean;
  /** Unplanned exits tolerated within 30 minutes before the supervisor gives up. */
  readonly maxCrashes?: number;
  /**
   * Instead of random times, drill n follows `drills[n - 1]`. The demo and the tests use this to pull the plug at chosen
   * moments, such as while Tirion is mid-fix, or the instant after Omega's journal recorded a commit.
   */
  readonly drills?: readonly DrillPlan[];
}

/** How one drill picks its moment. */
export interface DrillPlan {
  /** Pull the plug as soon as this returns true (checked four times a second). */
  readonly when?: (config: NightShiftConfig) => boolean;
  /**
   * Or start the crew with `--park-at <point>:<step>`: it stops itself once at that exact point, such as
   * `journaled:commit`, and the plug is pulled while it waits there.
   */
  readonly parkAt?: string;
}

function nightLog(config: NightShiftConfig, echo: boolean): { log: NightLog; drills: string } | null {
  const id = currentNightId(config);
  if (!id) return null;
  const paths = nightPaths(config, id);
  return { log: new NightLog({ humanFile: paths.humanLog, eventsFile: paths.events, echo }), drills: paths.drills };
}

/** What the crew was doing, from the last thing it logged. */
function lastActivity(config: NightShiftConfig): string {
  const id = currentNightId(config);
  if (!id) return "starting up";
  const events = readJsonLines<LogEvent>(nightPaths(config, id).events).filter((e) => e.actor !== "Supervisor");
  const last = events.at(-1);
  return last ? `${last.actor}: ${last.message}`.slice(0, 220) : "starting up";
}

function appendDrill(file: string, entry: DrillEntry): void {
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(entry)}\n`);
}

/** The night this supervisor's crew started, once it exists: the current night, if it began after the supervisor did. */
function ourNight(config: NightShiftConfig, since: number): string | null {
  const id = currentNightId(config);
  if (!id) return null;
  const state = loadNight(nightPaths(config, id).state);
  return state && Date.parse(state.startedAt) >= since - 1_000 ? id : null;
}

/** Whether this crew process has parked itself at its drill point and is waiting for the plug to be pulled. */
function parkedNow(config: NightShiftConfig, pid: number | undefined): boolean {
  const id = currentNightId(config);
  return id !== null && pid !== undefined && readParked(nightPaths(config, id).parked)?.pid === pid;
}

/** Kills the crew and everything it started (Tirion, the tests): the closest thing to pulling the power cord. */
function pullPlug(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

/**
 * Runs the crew as a child process and restarts it when it dies, until the night is done. With drills on, it pulls the
 * plug (SIGKILL to the crew's whole process group) at seeded random times, logs each drill, and brings the crew back.
 */
export async function supervise(options: SuperviseOptions): Promise<number> {
  const { config } = options;
  const random = seededRandom(options.seed);
  const crashes: number[] = [];
  const startedAt = Date.now();
  let night: string | null = null;
  let drillsDone = 0;
  const maxDrills = options.drills ? Math.min(options.drills.length, config.drill.maxDrills) : config.drill.maxDrills;
  let stopping: NodeJS.Signals | null = null;
  let child: ChildProcess | null = null;
  const forward = (signal: NodeJS.Signals) => {
    stopping = signal;
    if (child?.pid !== undefined) {
      try {
        process.kill(-child.pid, signal);
      } catch {
        child.kill(signal);
      }
    }
  };
  const onInt = () => forward("SIGINT");
  const onTerm = () => forward("SIGTERM");
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  try {
    for (;;) {
      const plan = options.drill && drillsDone < maxDrills ? options.drills?.[drillsDone] : undefined;
      const argv = [...options.workerArgv(night), ...(plan?.parkAt ? ["--park-at", plan.parkAt] : [])];
      child = spawn(process.execPath, argv, { env: options.env, stdio: ["ignore", "inherit", "inherit"], detached: true });
      const running = child;
      let drill: DrillEntry | null = null;
      let timer: NodeJS.Timeout | undefined;
      const fire = () => {
        if (drill || running.exitCode !== null || running.signalCode !== null) return;
        const target = nightLog(config, options.echo);
        drill = { n: drillsDone + 1, at: new Date().toISOString(), pid: running.pid ?? -1, signal: "SIGKILL", during: lastActivity(config), restartedAt: null, downMs: null };
        pullPlug(running);
        if (target) {
          appendDrill(target.drills, drill);
          target.log.line("Supervisor", `🔌 Drill ${drill.n}: pulled the plug on the crew (pid ${drill.pid}, SIGKILL to its process group) while it was at "${drill.during}".`, "drill", {
            n: drill.n,
            pid: drill.pid,
          });
        }
      };
      if (options.drill && drillsDone < maxDrills) {
        const when = plan?.parkAt ? () => parkedNow(config, running.pid) : plan?.when;
        if (when) {
          timer = setInterval(() => {
            let ready = false;
            try {
              ready = when(config);
            } catch {
              ready = false;
            }
            if (ready) fire();
          }, 250);
        } else {
          const minutes = config.drill.minMinutes + random() * (config.drill.maxMinutes - config.drill.minMinutes);
          timer = setTimeout(fire, minutes * 60_000);
        }
      }
      const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => running.once("exit", (code, signal) => resolve({ code, signal })));
      if (timer) clearInterval(timer);
      child = null;
      night ??= ourNight(config, startedAt);
      if (stopping) return stopping === "SIGINT" ? 130 : 143;
      const drilled = drill as DrillEntry | null;
      if (drilled) {
        drillsDone++;
        await sleep(config.drill.restartDelaySeconds * 1_000);
        const target = nightLog(config, options.echo);
        const back = { ...drilled, restartedAt: new Date().toISOString(), downMs: Date.now() - Date.parse(drilled.at) };
        if (target) {
          appendDrill(target.drills, back);
          target.log.line("Supervisor", `Bringing the crew back after drill ${back.n} (down ${formatDuration(back.downMs)}).`, "drill-restart", { n: back.n });
        }
        continue;
      }
      if (exit.code === 0) return 0;
      if (exit.code === EXIT_LOCKED) return EXIT_LOCKED;
      const now = Date.now();
      crashes.push(now);
      const recent = crashes.filter((t) => now - t < 30 * 60_000).length;
      const target = nightLog(config, options.echo);
      if (recent > (options.maxCrashes ?? 5)) {
        target?.log.line("Supervisor", `The crew exited unexpectedly ${recent} times in 30 minutes; giving up so it does not loop all night.`, "supervisor-gave-up");
        return 1;
      }
      target?.log.line("Supervisor", `The crew exited unexpectedly (${exit.signal ?? `code ${exit.code}`}); restarting it in ${config.drill.restartDelaySeconds}s.`, "crash-restart");
      await sleep(config.drill.restartDelaySeconds * 1_000);
    }
  } finally {
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
  }
}
