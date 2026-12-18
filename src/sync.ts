import type { NightShiftConfig, Secrets } from "./config.ts";
import { scribeModel } from "./model.ts";
import { connect, EXIT_FAILED, EXIT_LOCKED, EXIT_OK, openNightLog, patrolOnce } from "./night.ts";
import { releaseHeld } from "./release.ts";
import { writeReport } from "./report.ts";
import type { SonarApi } from "./sonar.ts";
import { acquireLock, currentNightId, loadNight, nightPaths, saveNight, statePaths, type NightPaths, type NightState } from "./state.ts";
import { localStamp, plural } from "./util.ts";
import { label } from "./workflow.ts";

export interface SyncOptions {
  readonly config: NightShiftConfig;
  readonly secrets: Secrets;
  readonly env: NodeJS.ProcessEnv;
  /** Which night. Default: the current one. */
  readonly night?: string;
  readonly echo?: boolean;
  /** For tests: a SonarQube other than the configured URL. */
  readonly sonar?: SonarApi;
}

export interface SyncResult {
  readonly exitCode: number;
  readonly night: string | null;
  readonly message: string;
}

const failed = (result: string): boolean => result.startsWith("failed:");

type Delivered = NightState["delivered"];
interface Retry {
  readonly slack: boolean;
  readonly discord: boolean;
}

/** Post the summary again only where posting failed or never happened: a channel that got it is not sent it twice. */
function retryOf(previous: Delivered): Retry {
  if (!previous) return { slack: true, discord: true };
  return { slack: failed(previous.slack), discord: failed(previous.discord) };
}

function mergeDelivered(previous: Delivered, retry: Retry, result: { slack: string; discord: string }): { slack: string; discord: string } {
  if (!previous) return result;
  return { slack: retry.slack ? result.slack : previous.slack, discord: retry.discord ? result.discord : previous.discord };
}

function summary(id: string, changes: readonly string[], still: number, report: string): string {
  const parts = [changes.length ? `Synced night ${id}: ${changes.join("; ")}.` : `Night ${id}: nothing changed.`];
  if (still === 1) parts.push("1 fix is still held: the line is still down.");
  else if (still > 1) parts.push(`${still} fixes are still held: the line is still down.`);
  parts.push(`Report: ${report}`);
  return parts.join(" ");
}

/** The night to sync, or why there is none. */
function findNight(config: NightShiftConfig, night: string | undefined): { id: string; paths: NightPaths; state: NightState } | SyncResult {
  const id = night ?? currentNightId(config);
  if (!id) return { exitCode: EXIT_FAILED, night: null, message: "No night on record yet." };
  const paths = nightPaths(config, id);
  const state = loadNight(paths.state);
  if (!state) return { exitCode: EXIT_FAILED, night: id, message: `Night ${id} has no saved state at ${paths.state}.` };
  if (state.phase !== "done") {
    return { exitCode: EXIT_FAILED, night: id, message: `Night ${id} is still in phase "${state.phase}": \`night-shift start\` resumes it, and the crew sends out what it held by itself.` };
  }
  return { id, paths, state };
}

/**
 * The morning after a night when the line went down: sends out what the crew held (push, pull request, SonarQube's gate,
 * waiting for its verdict), patrols once for what people did with the PRs, rebuilds the morning report, and posts the
 * summary again where posting had failed. It fixes nothing: on a finished night a held fix whose gate fails is left for a
 * person, as any failed gate is.
 */
export async function syncNight(options: SyncOptions): Promise<SyncResult> {
  const { config, env } = options;
  const lock = acquireLock(statePaths(config).lock);
  if (!lock.ok) {
    return { exitCode: EXIT_LOCKED, night: currentNightId(config), message: `A crew (pid ${lock.heldBy}) is on shift; it sends out what it held by itself.` };
  }
  try {
    const found = findNight(config, options.night);
    if ("exitCode" in found) return found;
    const { id, paths, state: night } = found;
    const log = openNightLog(paths, env, options.secrets, options.echo ?? false);
    const save = () => saveNight(paths.state, night);
    log.banner(`Sync ${localStamp(new Date())} (pid ${process.pid}), night ${night.id}`);
    const services = await connect({ config, secrets: options.secrets, sonar: options.sonar, night, paths, log, save });
    const before = new Map(night.items.map((i) => [i.key, i.status]));
    const held = night.items.filter((i) => i.status === "held").length;
    log.line("Watchman", `Sync: ${held ? `${plural(held, "held fix", "held fixes")} to send out` : "nothing held"}; then one patrol and a fresh report.`, "sync");
    const deps = { config, sonar: services.sonar, github: services.github, trust: services.trust, log, save, lineman: services.lineman, gitEnv: services.gitEnv };
    await releaseHeld(night, { ...deps, wait: true });
    if (services.lineman.up) await patrolOnce(night, deps);
    else log.line("Watchman", "The line is still down, so nothing went out. Run `night-shift sync` again once it is back.", "sync");

    const previous = night.delivered;
    const retry = retryOf(previous);
    const deliver = retry.slack || retry.discord ? retry : false;
    const scribe = scribeModel(config.model, env, (reason) => log.line("Scribe", reason, "scribe-fallback"));
    const report = await writeReport({ night, config, paths, trust: services.trust, scribe, env, deliver });
    if (report.delivered) night.delivered = mergeDelivered(previous, retry, report.delivered);
    const changes = night.items.filter((i) => before.get(i.key) !== i.status).map((i) => `${label(i.issue)}: ${before.get(i.key)} → ${i.status}`);
    const still = night.items.filter((i) => i.status === "held").length;
    log.line("Watchman", `Sync done: ${changes.length ? changes.join("; ") : "no change"}. ${still} still held. Report rebuilt.`, "sync-done", {
      changes,
      held: still,
      delivered: deliver === false ? null : night.delivered,
    });
    save();
    return { exitCode: still ? EXIT_FAILED : EXIT_OK, night: id, message: summary(id, changes, still, paths.reportMd) };
  } finally {
    lock.release();
  }
}
