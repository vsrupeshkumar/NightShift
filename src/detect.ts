/**
 * What Night Shift can tell about a repository by looking at it: its GitHub name and default branch from git, its
 * SonarQube project from sonar-project.properties, and how to install and test it from its manifest and lockfile.
 * The config file only has to say what this gets wrong; `night-shift init` writes these findings down.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface Detected {
  readonly github: string | null;
  readonly baseBranch: string | null;
  readonly sonar: { readonly url: string | null; readonly organization: string | null; readonly projectKey: string | null };
  readonly setup: readonly string[] | null;
  readonly test: readonly string[] | null;
  /** Where each finding came from, one line each, for `init` and `doctor`. */
  readonly notes: readonly string[];
}

export const NOTHING: Detected = { github: null, baseBranch: null, sonar: { url: null, organization: null, projectKey: null }, setup: null, test: null, notes: [] };

/** Read-only git lookups, run like git.ts does: no shell, no credential prompt, no optional locks, a short timeout. */
function git(repo: string, args: readonly string[]): string | null {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
  try {
    return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env, stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 }).trim() || null;
  } catch {
    return null;
  }
}

/** owner/name from a GitHub remote, in any of its URL forms; null for anything else. */
export function githubName(url: string | null): string | null {
  if (!url) return null;
  const match = /github\.com[:/]+([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return match ? `${match[1]}/${match[2]}` : null;
}

/** The key=value lines of a .properties file; continuation lines and escapes are not used by sonar-project files. */
export function properties(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("!")) continue;
    const at = line.search(/[=:]/);
    if (at > 0) out[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return out;
}

function baseBranch(repo: string, remote: string): { branch: string | null; how: string } {
  const head = git(repo, ["symbolic-ref", "--short", `refs/remotes/${remote}/HEAD`]);
  if (head?.startsWith(`${remote}/`)) return { branch: head.slice(remote.length + 1), how: `${remote}'s default branch` };
  for (const name of ["main", "master"]) {
    if (git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`])) return { branch: name, how: "the local branch of that name" };
  }
  return { branch: null, how: "" };
}

type Commands = { setup: string[] | null; test: string[] | null; how: string };

function nodeCommands(repo: string): Commands | null {
  const manifest = join(repo, "package.json");
  if (!existsSync(manifest)) return null;
  let scripts: Record<string, unknown> = {};
  try {
    scripts = (JSON.parse(readFileSync(manifest, "utf8")) as { scripts?: Record<string, unknown> }).scripts ?? {};
  } catch {
    return null;
  }
  const lockfiles: [string, string[]][] = [
    ["pnpm-lock.yaml", ["pnpm", "install", "--frozen-lockfile"]],
    ["yarn.lock", ["yarn", "install", "--frozen-lockfile"]],
    ["bun.lock", ["bun", "install", "--frozen-lockfile"]],
    ["bun.lockb", ["bun", "install", "--frozen-lockfile"]],
    ["package-lock.json", ["npm", "ci"]],
  ];
  const found = lockfiles.find(([file]) => existsSync(join(repo, file)));
  const manager = found?.[1][0] ?? "npm";
  const script = typeof scripts.test === "string" ? scripts.test : "";
  // npm's placeholder test script fails on purpose; a night cannot judge a fix with it.
  const test = script && !/no test specified/.test(script) ? [manager, "test"] : null;
  return { setup: found ? found[1] : null, test, how: found ? `package.json and ${found[0]}` : "package.json" };
}

function otherCommands(repo: string): Commands | null {
  const has = (file: string) => existsSync(join(repo, file));
  if (has("go.mod")) return { setup: null, test: ["go", "test", "./..."], how: "go.mod" };
  if (has("Cargo.toml")) return { setup: null, test: ["cargo", "test"], how: "Cargo.toml" };
  if (has("pyproject.toml") || has("requirements.txt") || has("setup.py")) {
    const setup = has("requirements.txt") ? ["python", "-m", "pip", "install", "-r", "requirements.txt"] : null;
    return { setup, test: ["python", "-m", "pytest"], how: has("pyproject.toml") ? "pyproject.toml" : "the Python project files" };
  }
  if (has("pom.xml")) return { setup: null, test: ["mvn", "-q", "test"], how: "pom.xml" };
  return null;
}

/** Everything that can be read from the repository at `repo`; a missing folder or a folder outside git gives nothing. */
export function detectRepo(repo: string, remote = "origin"): Detected {
  if (!existsSync(repo)) return NOTHING;
  const notes: string[] = [];
  const url = git(repo, ["remote", "get-url", remote]);
  const github = githubName(url);
  if (github) notes.push(`GitHub repository ${github}, from the ${remote} remote`);
  const branch = baseBranch(repo, remote);
  if (branch.branch) notes.push(`base branch ${branch.branch}, from ${branch.how}`);

  let sonar: Detected["sonar"] = { url: null, organization: null, projectKey: null };
  const props = join(repo, "sonar-project.properties");
  if (existsSync(props)) {
    const p = properties(readFileSync(props, "utf8"));
    sonar = { url: p["sonar.host.url"] || null, organization: p["sonar.organization"] || null, projectKey: p["sonar.projectKey"] || null };
    if (sonar.projectKey) notes.push(`SonarQube project ${sonar.projectKey}, from sonar-project.properties`);
  } else if (github) {
    // SonarQube Cloud's own GitHub import names projects owner_name in the owner's organization.
    const [owner = "", name = ""] = github.split("/");
    sonar = { url: null, organization: owner.toLowerCase(), projectKey: `${owner}_${name}` };
    notes.push(`SonarQube project ${sonar.projectKey} in organization ${sonar.organization}, as SonarQube Cloud names an imported GitHub repository`);
  }

  const commands = nodeCommands(repo) ?? otherCommands(repo);
  if (commands?.test) notes.push(`tests: ${commands.test.join(" ")}, from ${commands.how}`);
  if (commands?.setup) notes.push(`setup: ${commands.setup.join(" ")}, from ${commands.how}`);
  return { github, baseBranch: branch.branch, sonar, setup: commands?.setup ?? null, test: commands?.test ?? null, notes };
}
