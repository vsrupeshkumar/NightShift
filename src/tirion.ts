import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { CommandSubagentRunner, LocalSandbox, createShellSubagentProfile } from "@future-agi/omega-core";

export type TirionStatus =
  | "completed"
  | "stopped_short"
  | "malformed"
  | "not_found"
  | "connection_lost"
  | "cancelled"
  | "timed_out"
  | "spawn_failed"
  /** Tirion ran but never got an answer from a model: no provider set up, or the provider refused the key. */
  | "no_model";

export interface TirionRun {
  readonly status: TirionStatus;
  readonly exitCode: number | null;
  /** How Tirion says the run ended (`outcome.status` in its result JSON, with its `error`), when it printed one. */
  readonly outcome: string | null;
  readonly finalText: string;
  readonly sessionId: string | null;
  readonly usage: Record<string, unknown> | null;
  readonly durationMs: number;
  readonly stderrTail: string;
  /** The program and arguments, for the receipt. Arguments never carry secrets. */
  readonly commandLine: readonly string[];
  readonly attempts: number;
}

export interface TirionRequest {
  readonly command: string;
  readonly baseArgs: readonly string[];
  readonly worktree: string;
  readonly brief: string;
  readonly access: string;
  readonly timeoutSeconds: number;
  readonly answerFile: string;
  /** Host variables Tirion may see (API keys, its own settings); every other variable stays out of its sandbox. */
  readonly passEnv: readonly string[];
  /** Extra variables set for Tirion, such as its SonarQube (Vortex) connection. */
  readonly env: Record<string, string>;
  /** Wait before rerunning after a lost provider connection (exit 75). */
  readonly retryDelayMs?: number;
  /** The one-line instruction that comes with the brief. Default: fix the SonarQube issue. */
  readonly instruction?: string;
}

/** Variables the Fixer never gets, whatever the config says: publishing is the Courier's job. */
export const NEVER_PASS: readonly string[] = ["GITHUB_TOKEN", "GH_TOKEN", "SONAR_TOKEN", "SLACK_WEBHOOK_URL", "DISCORD_WEBHOOK_URL"];

export const FIXER_INSTRUCTION =
  "Fix the one SonarQube issue described below with the smallest safe change. Do not commit, push or open a pull request.";

/** The instruction for a Night Order: a task a person wrote in plain words. */
export const ORDER_INSTRUCTION =
  "Carry out the one Night Order described below with the smallest safe change. Do not commit, push or open a pull request.";

export function tirionArgs(request: Pick<TirionRequest, "baseArgs" | "worktree" | "access" | "timeoutSeconds" | "answerFile" | "instruction">): string[] {
  return [
    ...request.baseArgs,
    "--prompt",
    request.instruction ?? FIXER_INSTRUCTION,
    "--cd",
    request.worktree,
    "--access",
    request.access,
    "--prompt-permission-mode",
    "fail-on-ask",
    "--format",
    "result-json",
    "--timeout",
    String(request.timeoutSeconds),
    "-o",
    request.answerFile,
  ];
}

/** Tirion's documented exit codes: 0 done, 1 stopped short, 2 malformed, 3 unknown name, 75 connection lost, 130/143 signal or timeout. */
export function classifyExit(exitCode: number | null, runnerStatus: string): TirionStatus {
  if (runnerStatus === "timed_out") return "timed_out";
  if (runnerStatus === "cancelled") return "cancelled";
  switch (exitCode) {
    case 0:
      return "completed";
    case 1:
      return "stopped_short";
    case 2:
      return "malformed";
    case 3:
      return "not_found";
    case 75:
      return "connection_lost";
    case 130:
      return "cancelled";
    case 143:
      return "timed_out";
    case 127:
      return "spawn_failed";
    default:
      return exitCode === null || exitCode < 0 ? "spawn_failed" : "stopped_short";
  }
}

/** The last line of stdout that is a JSON object: Tirion's `--format result-json` answer. */
export function parseResultJson(stdout: string): Record<string, unknown> | null {
  const lines = stdout.trim().split("\n").reverse();
  for (const line of lines) {
    const text = line.trim();
    if (!text.startsWith("{")) continue;
    try {
      const value = JSON.parse(text) as unknown;
      if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
    } catch {
      // keep looking
    }
  }
  try {
    const whole = JSON.parse(stdout) as unknown;
    if (whole && typeof whole === "object" && !Array.isArray(whole)) return whole as Record<string, unknown>;
  } catch {
    // not JSON
  }
  return null;
}

/**
 * How a run ended, from Tirion's result JSON. Tirion 0.4 prints `"outcome": {"status": "failed"}` beside a top-level
 * `error`; a bare string outcome is read too.
 */
export function outcomeOf(json: Record<string, unknown> | null): string | null {
  const raw = json?.outcome;
  let status: string | null = null;
  if (typeof raw === "string") status = raw;
  else if (raw && typeof raw === "object" && typeof (raw as Record<string, unknown>).status === "string") status = (raw as Record<string, string>).status ?? null;
  const error = typeof json?.error === "string" ? json.error.trim() : "";
  if (status && error) return `${status}: ${error}`;
  return status ?? (error || null);
}

/**
 * Runs Tirion headless as an Omega subagent: the brief goes in on stdin, the run is bounded by a timeout, and its
 * sandbox starts from an empty environment plus the allowed names. A lost provider connection is retried once.
 */
export async function runTirion(request: TirionRequest, runner = new CommandSubagentRunner({ previewChars: 200_000 })): Promise<TirionRun> {
  const args = tirionArgs(request);
  const passEnv = request.passEnv.filter((name) => !NEVER_PASS.includes(name));
  const timeoutMs = (request.timeoutSeconds + 60) * 1_000;
  const profile = createShellSubagentProfile({
    id: "tirion-fixer",
    name: "Tirion (Fixer)",
    runtime: "code-agent",
    command: request.command,
    args,
    env: { NO_COLOR: "1", ...request.env },
    timeoutMs,
  });
  const sandbox = new LocalSandbox({ mode: "local", root: request.worktree, inheritEnv: false, secretEnv: [...passEnv], timeoutMs });
  // Tirion writes its final answer to this file (-o) but does not create folders; a stale answer from a run that was
  // cut off must not pass for this run's.
  mkdirSync(dirname(request.answerFile), { recursive: true });
  rmSync(request.answerFile, { force: true });
  const started = Date.now();
  let attempts = 0;
  for (;;) {
    attempts++;
    let status: TirionStatus;
    let exitCode: number | null = null;
    let stdout = "";
    let stderr = "";
    try {
      const result = await runner.run({ task: request.brief, profile, sandbox, cwd: request.worktree, timeoutMs, parent: { agentId: "night-shift-fixer" } });
      exitCode = result.exitCode;
      stdout = result.stdout;
      stderr = result.stderr;
      status = classifyExit(result.exitCode, result.status);
      // Omega reports a program that could not start as exit 1 with the spawn error on stderr.
      if (result.stdout === "" && /\bspawn\b.*\b(ENOENT|EACCES)\b/.test(result.stderr)) status = "spawn_failed";
    } catch (error) {
      status = "spawn_failed";
      stderr = (error as Error).message;
    }
    if (status === "connection_lost" && attempts < 2) {
      await new Promise((resolve) => setTimeout(resolve, request.retryDelayMs ?? 30_000));
      continue;
    }
    const json = parseResultJson(stdout);
    // Exit 1 before any model step means no model ever answered: a setup problem, not a verdict on the issue.
    if (status === "stopped_short" && json?.model_steps === 0) status = "no_model";
    const answer = existsSync(request.answerFile) ? readFileSync(request.answerFile, "utf8") : "";
    // When Tirion printed its result JSON, the answer is its final_text or the -o file, never the JSON line itself.
    const fallback = json ? "" : stdout;
    const finalText = (typeof json?.final_text === "string" ? json.final_text : answer || fallback).trim().slice(0, 4_000);
    return {
      status,
      exitCode,
      outcome: outcomeOf(json),
      finalText,
      sessionId: typeof json?.session_id === "string" ? json.session_id : null,
      usage: json?.usage && typeof json.usage === "object" ? (json.usage as Record<string, unknown>) : null,
      durationMs: Date.now() - started,
      stderrTail: stderr.trim().split("\n").slice(-15).join("\n").slice(-2_000),
      commandLine: [request.command, ...args],
      attempts,
    };
  }
}
