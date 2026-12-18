/**
 * `night-shift init`: everything Night Shift can set up by itself for a repository, in one step. It reads the repository
 * (src/detect.ts), writes nightshift.config.json with what it found, writes a .env with every key left empty and where
 * to get it, keeps that .env out of git, and lists what only a person can do. It never overwrites a file without --force
 * and never reads a key's value, only whether one is set.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { detectRepo, type Detected } from "./detect.ts";

export interface KeyInfo {
  readonly name: string;
  readonly need: "required" | "for GitHub PRs" | "one model key" | "optional";
  readonly what: string;
  readonly where: string;
}

/** Every key a real night can use, why, and the page that issues it. */
export const KEYS: readonly KeyInfo[] = [
  {
    name: "SONAR_TOKEN",
    need: "required",
    what: "Reads the project's open issues and its quality gate; Tirion also uses it to check its own work",
    where: "https://sonarcloud.io/account/security (SonarQube Cloud: My Account, Security, Generate Token)",
  },
  {
    name: "GITHUB_TOKEN",
    need: "for GitHub PRs",
    what: "Pushes each fix's branch and opens its draft pull request (fine-grained: this repository only, Contents and Pull requests read and write)",
    where: "https://github.com/settings/personal-access-tokens/new",
  },
  {
    name: "ANTHROPIC_API_KEY",
    need: "one model key",
    what: "The model Tirion fixes with, and the Scribe if NIGHTSHIFT_MODEL names it",
    where: "https://console.anthropic.com/settings/keys",
  },
  { name: "OPENAI_API_KEY", need: "one model key", what: "Same, for an OpenAI model", where: "https://platform.openai.com/api-keys" },
  { name: "GEMINI_API_KEY", need: "one model key", what: "Same, for a Gemini model", where: "https://aistudio.google.com/app/apikey" },
  {
    name: "SLACK_WEBHOOK_URL",
    need: "optional",
    what: "Posts the morning report to a Slack channel",
    where: "https://api.slack.com/messaging/webhooks",
  },
  {
    name: "DISCORD_WEBHOOK_URL",
    need: "optional",
    what: "Posts the morning report to a Discord channel",
    where: "Discord: Server Settings, Integrations, Webhooks, New Webhook",
  },
];

export const MODEL_KEYS = KEYS.filter((k) => k.need === "one model key").map((k) => k.name);

/** Steps no program can do for you. */
export const MANUAL_STEPS: readonly string[] = [
  "Install Tirion (https://tirioncode.com) and give it a model: run `tirion` once and pick the provider whose key you set.",
  "In SonarQube Cloud (https://sonarcloud.io), import the repository so it is analyzed, and note its organization and project key.",
  "Fill in the keys in .env (each line says where to get it), then run `night-shift doctor` until it says \"Ready for a night.\"",
  "Start a night with `night-shift start` (add --until 06:30), and open the control room with `night-shift serve`.",
];

export interface InitOptions {
  /** The folder to write nightshift.config.json and .env in. */
  readonly cwd: string;
  /** The repository the crew will work on (default: cwd). */
  readonly repo?: string;
  readonly force?: boolean;
  readonly env: NodeJS.ProcessEnv;
}

export interface InitResult {
  readonly detected: Detected;
  readonly wrote: readonly string[];
  readonly kept: readonly string[];
  readonly config: Record<string, unknown>;
  readonly keys: readonly { readonly key: KeyInfo; readonly set: boolean }[];
}

/** The config file init writes: only what was found, so the defaults and the repository keep deciding the rest. */
export function configFor(found: Detected, repoPath: string): Record<string, unknown> {
  const repo: Record<string, unknown> = { path: repoPath };
  if (found.baseBranch) repo.baseBranch = found.baseBranch;
  if (found.github) repo.github = found.github;
  const sonar: Record<string, unknown> = {};
  if (found.sonar.url) sonar.url = found.sonar.url;
  if (found.sonar.organization) sonar.organization = found.sonar.organization;
  sonar.projectKey = found.sonar.projectKey ?? "";
  const checks: Record<string, unknown> = {};
  if (found.setup) checks.setup = found.setup;
  if (found.test) checks.test = found.test;
  const config: Record<string, unknown> = { repo, sonar };
  if (Object.keys(checks).length) config.checks = checks;
  config.publish = { mode: found.github ? "github" : "local" };
  return config;
}

function envFile(): string {
  const lines = ["# Night Shift's keys. Fill in what you have; `night-shift doctor` checks them. Never commit this file.", ""];
  let need = "";
  for (const key of KEYS) {
    if (key.need !== need) {
      need = key.need;
      lines.push(`# --- ${need} ---`);
    }
    lines.push(`# ${key.what}.`, `# Get it: ${key.where}`, `${key.name}=`, "");
  }
  lines.push("# The Scribe: \"offline\" (no key) or \"<vendor>:<model-id>\", using the model key above.", "NIGHTSHIFT_MODEL=offline", "");
  return lines.join("\n");
}

/** Keep .env out of git in the folder init wrote it to, if that folder is in a repository. */
function ignoreEnv(cwd: string): boolean {
  const gitignore = join(cwd, ".gitignore");
  const current = existsSync(gitignore) ? readFileSync(gitignore, "utf8") : "";
  if (/^\.env$/m.test(current)) return false;
  appendFileSync(gitignore, `${current && !current.endsWith("\n") ? "\n" : ""}.env\n`);
  return true;
}

export function init(options: InitOptions): InitResult {
  const cwd = resolve(options.cwd);
  const repo = resolve(cwd, options.repo ?? ".");
  if (!existsSync(repo)) throw new Error(`No folder at ${repo}.`);
  const detected = detectRepo(repo);
  const wrote: string[] = [];
  const kept: string[] = [];
  const repoPath = relative(cwd, repo) || ".";
  const config = configFor(detected, repoPath);

  const configFile = join(cwd, "nightshift.config.json");
  if (existsSync(configFile) && !options.force) kept.push(configFile);
  else {
    writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`);
    wrote.push(configFile);
  }
  const dotenv = join(cwd, ".env");
  if (existsSync(dotenv) && !options.force) kept.push(dotenv);
  else {
    writeFileSync(dotenv, envFile(), { mode: 0o600 });
    wrote.push(dotenv);
  }
  if (existsSync(join(cwd, ".git")) && ignoreEnv(cwd)) wrote.push(join(cwd, ".gitignore"));

  const keys = KEYS.map((key) => ({ key, set: Boolean(options.env[key.name]?.trim()) }));
  return { detected, wrote, kept, config, keys };
}

/** What init prints: what it found, what it wrote, which keys are missing and where to get them, and the manual steps. */
export function initText(result: InitResult): string {
  const out: string[] = [];
  out.push("Found in the repository:");
  out.push(...(result.detected.notes.length ? result.detected.notes.map((n) => `  ✓ ${n}`) : ["  nothing (not a git repository?)"]));
  if (!result.detected.sonar.projectKey) out.push("  ! no SonarQube project: set sonar.projectKey in nightshift.config.json (or SONAR_PROJECT_KEY)");
  if (!result.detected.test) out.push("  ! no test command: set checks.test in nightshift.config.json");
  for (const file of result.wrote) out.push(`Wrote ${file}`);
  for (const file of result.kept) out.push(`Kept ${file} (already there; --force replaces it)`);
  out.push("", "Keys:");
  const anyModel = result.keys.some((k) => k.key.need === "one model key" && k.set);
  for (const { key, set } of result.keys) {
    let mark = set ? "✓" : "✗";
    if (!set && (key.need === "optional" || (key.need === "one model key" && anyModel))) mark = "·";
    out.push(`  ${mark} ${key.name.padEnd(20)} ${key.need.padEnd(15)} ${key.where}`);
  }
  out.push("", "Then, by hand:", ...MANUAL_STEPS.map((step, i) => `  ${i + 1}. ${step}`));
  return out.join("\n");
}
