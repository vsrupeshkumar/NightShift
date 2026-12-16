import type { NightShiftConfig } from "./config.ts";
import type { FileChange } from "./git.ts";
import { changesSince } from "./git.ts";
import { NEVER_PASS } from "./tirion.ts";
import { execArgv, formatDuration, matchesAny } from "./util.ts";

export interface TestRun {
  readonly command: string;
  readonly code: number | null;
  readonly passed: boolean;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly summary: string;
  readonly tail: string;
}

export interface Inspection {
  readonly accepted: boolean;
  readonly reasons: readonly string[];
  readonly files: readonly FileChange[];
  readonly linesChanged: number;
  readonly tests: TestRun | null;
}

const SECRET_NAME = /TOKEN|SECRET|PASSWORD|API_KEY|WEBHOOK/i;

/** The environment for code the crew did not write itself: the host's, minus every secret-looking variable. */
export function scrubbedEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (NEVER_PASS.includes(name) || SECRET_NAME.test(name)) continue;
    out[name] = value;
  }
  out.CI = "true";
  return out;
}

/** Pulls a count of passed and failed tests out of common runners' output, when it is there. */
export function summarizeTests(output: string, code: number | null): string {
  const nodePassed = /[ℹ#] pass (\d+)/.exec(output);
  const nodeFailed = /[ℹ#] fail (\d+)/.exec(output);
  if (nodePassed && nodeFailed) return `${nodePassed[1]} passed, ${nodeFailed[1]} failed`;
  const jest = /Tests:\s+(?:(\d+) failed, )?(?:\d+ skipped, )?(\d+) passed/.exec(output);
  if (jest) return `${jest[2]} passed, ${jest[1] ?? 0} failed`;
  const pytest = /= (?:(\d+) failed, )?(\d+) passed/.exec(output);
  if (pytest) return `${pytest[2]} passed, ${pytest[1] ?? 0} failed`;
  return code === 0 ? "exit 0" : `exit ${code ?? "signal"}`;
}

export async function runCommand(dir: string, argv: readonly string[], timeoutSeconds: number, env: NodeJS.ProcessEnv = process.env): Promise<TestRun> {
  const [command, ...args] = argv;
  const label = argv.join(" ");
  if (!command) throw new Error("No command to run.");
  try {
    const result = await execArgv(command, args, { cwd: dir, env: scrubbedEnv(env), timeoutMs: timeoutSeconds * 1_000, keepChars: 40_000 });
    const output = `${result.stdout}\n${result.stderr}`;
    return {
      command: label,
      code: result.code,
      passed: result.code === 0 && !result.timedOut,
      timedOut: result.timedOut,
      durationMs: result.durationMs,
      summary: result.timedOut ? `timed out after ${formatDuration(result.durationMs)}` : summarizeTests(output, result.code),
      tail: output.trim().split("\n").slice(-25).join("\n").slice(-3_000),
    };
  } catch (error) {
    return { command: label, code: null, passed: false, timedOut: false, durationMs: 0, summary: `could not start: ${(error as Error).message}`, tail: "" };
  }
}

/** Reasons the change is outside what a fix for this issue may touch. Empty when it is in scope. */
export function scopeProblems(changes: readonly FileChange[], issuePath: string, guard: NightShiftConfig["guard"]): string[] {
  const problems: string[] = [];
  if (changes.length === 0) return ["Tirion changed nothing"];
  const lines = changes.reduce((sum, c) => sum + c.added + c.removed, 0);
  const issueIsTest = matchesAny(issuePath, guard.testPaths);
  const protectedHits = changes.filter((c) => matchesAny(c.path, guard.protectedPaths)).map((c) => c.path);
  const testHits = issueIsTest ? [] : changes.filter((c) => matchesAny(c.path, guard.testPaths)).map((c) => c.path);
  const others = guard.allowOtherFiles ? [] : changes.filter((c) => c.path !== issuePath).map((c) => c.path);
  const binary = changes.filter((c) => c.binary).map((c) => c.path);
  if (protectedHits.length) problems.push(`it touched protected paths (${protectedHits.join(", ")})`);
  if (testHits.length) problems.push(`it edited tests (${testHits.join(", ")}); a fix may not change the tests that judge it`);
  if (others.length) problems.push(`it changed files beyond ${issuePath} (${others.join(", ")})`);
  if (binary.length) problems.push(`it changed binary files (${binary.join(", ")})`);
  if (changes.length > guard.maxChangedFiles) problems.push(`it changed ${changes.length} files; the limit is ${guard.maxChangedFiles}`);
  if (lines > guard.maxChangedLines) problems.push(`it changed ${lines} lines; the limit is ${guard.maxChangedLines}`);
  return problems;
}

/**
 * The Inspector's verdict on a change in a worktree: first the scope guard (cheap, deterministic), then the project's
 * tests, which must pass as they did on the base branch. Any reason rejects the change.
 */
export async function inspect(input: {
  worktree: string;
  sinceSha: string;
  issuePath: string;
  config: Pick<NightShiftConfig, "guard" | "checks">;
  env?: NodeJS.ProcessEnv;
}): Promise<Inspection> {
  const files = await changesSince(input.worktree, input.sinceSha);
  const linesChanged = files.reduce((sum, c) => sum + c.added + c.removed, 0);
  const reasons = scopeProblems(files, input.issuePath, input.config.guard);
  if (reasons.length > 0) return { accepted: false, reasons, files, linesChanged, tests: null };
  const tests = await runCommand(input.worktree, input.config.checks.test, input.config.checks.timeoutSeconds, input.env);
  if (!tests.passed) {
    reasons.push(tests.timedOut ? `the tests timed out (${tests.summary})` : `the tests went from green to red (${tests.summary})`);
  }
  return { accepted: reasons.length === 0, reasons, files, linesChanged, tests };
}
