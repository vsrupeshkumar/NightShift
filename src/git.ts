import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { execArgv, type ExecResult } from "./util.ts";

export class GitError extends Error {
  override readonly name = "GitError";
  readonly result: ExecResult;
  constructor(message: string, result: ExecResult) {
    super(message);
    this.result = result;
  }
}

export interface GitOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly allowFail?: boolean;
  readonly timeoutMs?: number;
  /** Characters of output kept; raise it to read whole files with `git show`. */
  readonly keepChars?: number;
}

/** Runs git with no shell and no terminal prompt: overnight, a credential question must fail, not wait. */
export async function git(cwd: string, args: readonly string[], options: GitOptions = {}): Promise<ExecResult> {
  const env = { ...process.env, ...options.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
  const result = await execArgv("git", ["-c", "core.autocrlf=false", "-c", "core.eol=lf", ...args], { cwd, env, timeoutMs: options.timeoutMs ?? 300_000, keepChars: options.keepChars });
  if (result.code !== 0 && !options.allowFail) {
    const detail = (result.stderr || result.stdout).trim().split("\n").slice(-3).join(" / ");
    throw new GitError(`git ${args[0] ?? ""} failed (${result.code ?? result.signal}): ${detail}`, result);
  }
  return result;
}

const out = (result: ExecResult): string => result.stdout.trim();

export async function revParse(cwd: string, ref: string): Promise<string | null> {
  const result = await git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { allowFail: true });
  return result.code === 0 ? out(result) : null;
}

export async function hasRemote(repo: string, remote: string): Promise<boolean> {
  const result = await git(repo, ["remote"], { allowFail: true });
  return out(result).split("\n").includes(remote);
}

/** Environment that hands a GitHub token to git for one command, without putting it in an argument a `ps` could show. */
export function gitAuthEnv(token: string | null, remoteUrl: string | null): Record<string, string> {
  if (!token || !remoteUrl || !/^https:\/\/github\.com\//.test(remoteUrl)) return {};
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
  };
}

export async function remoteUrl(repo: string, remote: string): Promise<string | null> {
  const result = await git(repo, ["remote", "get-url", remote], { allowFail: true });
  return result.code === 0 ? out(result) : null;
}

/**
 * The commit the night starts from: the remote's base branch after a fetch, or the local branch without a remote. When
 * the fetch cannot reach the remote, the last fetched copy of the remote branch stands in, and `offline` says why.
 */
export async function resolveBase(
  repo: string,
  remote: string,
  branch: string,
  env: Record<string, string>,
): Promise<{ ref: string; sha: string; offline?: string }> {
  if (await hasRemote(repo, remote)) {
    const ref = `${remote}/${branch}`;
    const fetched = await git(repo, ["fetch", "--quiet", remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`], { env, timeoutMs: 600_000, allowFail: true });
    if (fetched.code !== 0) {
      const detail = (fetched.stderr || fetched.stdout).trim().split("\n").slice(-2).join(" / ");
      const last = await revParse(repo, ref);
      if (last) return { ref, sha: last, offline: `git fetch failed (${detail}); using the last fetched ${ref}` };
      const local = await revParse(repo, branch);
      if (local) return { ref: branch, sha: local, offline: `git fetch failed (${detail}); using the local ${branch}` };
      throw new GitError(`git fetch failed (${fetched.code ?? fetched.signal}): ${detail}`, fetched);
    }
    const sha = await revParse(repo, ref);
    if (sha) return { ref, sha };
  }
  const sha = await revParse(repo, branch);
  if (!sha) throw new Error(`The base branch "${branch}" does not exist in ${repo}.`);
  return { ref: branch, sha };
}

/**
 * Puts a worktree at `dir` on `branch`, reset to `startSha` with untracked files removed (ignored files such as
 * node_modules stay). Running it twice gives the same tree, which is what makes the Fixer's step safe to repeat.
 */
export async function prepareWorktree(repo: string, dir: string, branch: string, startSha: string): Promise<void> {
  if (existsSync(`${dir}/.git`)) {
    await git(dir, ["checkout", "--quiet", "--force", "-B", branch, startSha]);
    await git(dir, ["reset", "--quiet", "--hard", startSha]);
    await git(dir, ["clean", "--quiet", "-fd"]);
    return;
  }
  mkdirSync(dirname(dir), { recursive: true });
  await git(repo, ["worktree", "prune"], { allowFail: true });
  await git(repo, ["worktree", "add", "--quiet", "--force", "-B", branch, dir, startSha]);
}

export interface FileChange {
  readonly path: string;
  readonly added: number;
  readonly removed: number;
  readonly binary: boolean;
}

/** Every change in the worktree since `sinceSha`, untracked files included. Stages them, which is idempotent. */
export async function changesSince(dir: string, sinceSha: string): Promise<FileChange[]> {
  await git(dir, ["add", "--all"]);
  const result = await git(dir, ["diff", "--cached", "--numstat", "--no-renames", "-z", sinceSha]);
  const changes: FileChange[] = [];
  for (const record of result.stdout.split("\0")) {
    const match = /^(-|\d+)\t(-|\d+)\t(.+)$/s.exec(record.trim());
    if (!match) continue;
    const [, added, removed, path] = match as unknown as [string, string, string, string];
    const binary = added === "-" || removed === "-";
    changes.push({ path, added: binary ? 0 : Number(added), removed: binary ? 0 : Number(removed), binary });
  }
  return changes;
}

export async function diffSince(dir: string, sinceSha: string, maxChars = 20_000): Promise<string> {
  await git(dir, ["add", "--all"]);
  const result = await git(dir, ["diff", "--cached", "--no-color", "--no-renames", sinceSha]);
  return result.stdout.length > maxChars ? `${result.stdout.slice(0, maxChars)}\n… (diff cut at ${maxChars} characters)` : result.stdout;
}

export interface CommitResult {
  readonly sha: string;
  readonly created: boolean;
}

/**
 * Commits the staged worktree with `trailers` in the message. When HEAD already carries the same `Night-Shift-Run`
 * trailer, the commit was made before a restart and is reused rather than made twice.
 */
export async function commitOnce(
  dir: string,
  message: string,
  trailers: Record<string, string>,
  author: { name: string; email: string },
): Promise<CommitResult> {
  const runId = trailers["Night-Shift-Run"];
  const head = await git(dir, ["log", "-1", "--format=%B"], { allowFail: true });
  if (runId && head.code === 0 && head.stdout.includes(`Night-Shift-Run: ${runId}`)) {
    return { sha: out(await git(dir, ["rev-parse", "HEAD"])), created: false };
  }
  await git(dir, ["add", "--all"]);
  const body = `${message.trim()}\n\n${Object.entries(trailers)
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n")}\n`;
  await git(dir, ["-c", `user.name=${author.name}`, "-c", `user.email=${author.email}`, "commit", "--quiet", "--no-verify", "-m", body]);
  return { sha: out(await git(dir, ["rev-parse", "HEAD"])), created: true };
}

/** Pushes the worktree's HEAD to `branch`. Never forces: a remote branch with other commits stops the push. */
export async function pushBranch(dir: string, remote: string, branch: string, env: Record<string, string>): Promise<void> {
  await git(dir, ["push", "--quiet", "--porcelain", remote, `HEAD:refs/heads/${branch}`], { env, timeoutMs: 600_000 });
}

/** Pushes one commit to `branch` from the main checkout: how a fix held while the line was down goes out. Never forces. */
export async function pushCommit(repo: string, remote: string, branch: string, sha: string, env: Record<string, string>): Promise<void> {
  await git(repo, ["push", "--quiet", "--porcelain", remote, `${sha}:refs/heads/${branch}`], { env, timeoutMs: 600_000 });
}

/** A git-safe branch name for one issue on one night. */
export function branchName(night: string, rule: string, issueKey: string): string {
  const ruleShort = (rule.split(":").pop() ?? rule).replace(/[^A-Za-z0-9_-]/g, "");
  const keyShort = issueKey.replace(/[^A-Za-z0-9]/g, "").slice(-6) || "issue";
  return `night-shift/${night}/${ruleShort}-${keyShort}`;
}

/** A file-system-safe name for an issue key. */
export function safeName(key: string): string {
  return key.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
}
