import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { detectRepo, NOTHING as NOTHING_DETECTED, type Detected } from "./detect.ts";

export type IssueType = "CODE_SMELL" | "BUG" | "VULNERABILITY";
export type Severity = "INFO" | "MINOR" | "MAJOR" | "CRITICAL" | "BLOCKER";
export type PublishMode = "github" | "local";

export interface NightShiftConfig {
  readonly repo: {
    readonly path: string;
    readonly baseBranch: string;
    readonly remote: string;
    /** `owner/name` on GitHub; required for publish mode `github`. */
    readonly github: string | null;
    /** GitHub's REST API. Change it only for GitHub Enterprise Server, e.g. `https://github.example.com/api/v3`. */
    readonly githubApiUrl: string;
    readonly authorName: string;
    readonly authorEmail: string;
  };
  readonly sonar: {
    readonly url: string;
    readonly organization: string | null;
    readonly projectKey: string;
    /** The branch whose issues are worked; null means the project's main branch. */
    readonly branch: string | null;
  };
  readonly night: {
    readonly end: string;
    readonly patrolMinutes: number;
    /** Keep patrolling open PRs until the end time. Off, the crew reports as soon as its work and one patrol are done. */
    readonly patrolUntilEnd: boolean;
  };
  readonly budget: {
    readonly riskPoints: number;
    readonly maxFixes: number;
    /** Tirion attempts per issue, counting each SonarQube-requested repair. */
    readonly maxAttempts: number;
    readonly maxPerFile: number;
  };
  readonly rules: {
    readonly types: readonly IssueType[];
    readonly severities: readonly Severity[];
    /** Rule keys the crew may work. Empty allows every rule that is not denied. */
    readonly allow: readonly string[];
    readonly deny: readonly string[];
    readonly include: readonly string[];
    readonly exclude: readonly string[];
    /** A rule with at least this many judged attempts and a trust below `benchBelow` is benched. */
    readonly benchAfter: number;
    readonly benchBelow: number;
  };
  readonly guard: {
    readonly maxChangedLines: number;
    readonly maxChangedFiles: number;
    readonly allowOtherFiles: boolean;
    readonly protectedPaths: readonly string[];
    /** A change to a file matching these is a change to the tests, which a fix outside the tests may not make. */
    readonly testPaths: readonly string[];
  };
  readonly tirion: {
    readonly command: string;
    readonly args: readonly string[];
    readonly access: string;
    readonly timeoutSeconds: number;
    /** Environment variables passed through to Tirion. Nothing else from the crew's environment reaches it. */
    readonly passEnv: readonly string[];
    /** Wire Tirion's Vortex SonarQube checks to the same project from SONAR_TOKEN when its own variables are unset. */
    readonly vortex: boolean;
  };
  readonly checks: {
    readonly setup: readonly string[] | null;
    readonly test: readonly string[];
    readonly timeoutSeconds: number;
  };
  readonly publish: {
    readonly mode: PublishMode;
    readonly draft: boolean;
    readonly autoMerge: boolean;
    readonly labels: readonly string[];
    readonly gateTimeoutMinutes: number;
    readonly gatePollSeconds: number;
  };
  /** `offline` for the deterministic writer, or `<vendor>:<model>` for Omega's provider of that model. */
  readonly model: string;
  readonly report: { readonly slackWebhookEnv: string; readonly discordWebhookEnv: string };
  readonly drill: {
    readonly maxDrills: number;
    readonly minMinutes: number;
    readonly maxMinutes: number;
    readonly restartDelaySeconds: number;
    readonly seed: number | null;
  };
  readonly offline: {
    /** Run SonarSource's rules on this machine against every fix before it can leave the machine. */
    readonly analyzer: boolean;
    /**
     * Where the night's issues come from. "sonarqube": SonarQube, or when it cannot be reached, its last snapshot here
     * (checked against the code by the analyzer), or the analyzer alone. "local": the analyzer alone, no SonarQube.
     */
    readonly issues: "sonarqube" | "local";
    /** Added to Tirion's arguments while the line is down, such as a local model: ["--build-provider-profile", "ollama"]. */
    readonly tirionArgs: readonly string[];
    /** How long the Lineman waits for SonarQube or GitHub to answer when it checks whether the line is back. */
    readonly probeSeconds: number;
  };
  readonly stateDir: string;
  readonly runsDir: string;
  /** Marks a keyless demo: the SonarQube and Tirion behind this config are stand-ins. */
  readonly simulated: boolean;
}

export interface Secrets {
  readonly sonarToken: string | null;
  readonly githubToken: string | null;
}

const ISSUE_TYPES: readonly IssueType[] = ["CODE_SMELL", "BUG", "VULNERABILITY"];
const SEVERITIES: readonly Severity[] = ["INFO", "MINOR", "MAJOR", "CRITICAL", "BLOCKER"];

export const DEFAULT_PASS_ENV: readonly string[] = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY",
  "MISTRAL_API_KEY",
  "GROQ_API_KEY",
  "XAI_API_KEY",
  "DEEPSEEK_API_KEY",
  "OLLAMA_HOST",
  "TIRION_HOME",
  "TIRION_SETTINGS_PATH",
  "TIRION_VORTEX_TOKEN",
  "TIRION_VORTEX_CLOUD",
  "TIRION_VORTEX_ORGANIZATION",
  "TIRION_VORTEX_PROJECT",
  "TIRION_VORTEX_SERVER_URL",
];

export function defaultConfig(): NightShiftConfig {
  return {
    repo: {
      path: ".",
      baseBranch: "main",
      remote: "origin",
      github: null,
      githubApiUrl: "https://api.github.com",
      authorName: "Night Shift",
      authorEmail: "night-shift@users.noreply.github.com",
    },
    sonar: { url: "https://sonarcloud.io", organization: null, projectKey: "", branch: null },
    night: { end: "06:30", patrolMinutes: 20, patrolUntilEnd: true },
    budget: { riskPoints: 20, maxFixes: 8, maxAttempts: 2, maxPerFile: 1 },
    rules: {
      types: ["CODE_SMELL", "BUG"],
      severities: ["INFO", "MINOR", "MAJOR", "CRITICAL"],
      allow: [],
      deny: [],
      include: ["**"],
      exclude: ["**/node_modules/**", "**/dist/**", "**/build/**", "**/vendor/**", "**/*.min.js"],
      benchAfter: 3,
      benchBelow: 0.35,
    },
    guard: {
      maxChangedLines: 40,
      maxChangedFiles: 1,
      allowOtherFiles: false,
      protectedPaths: [
        ".github/**",
        "**/package-lock.json",
        "**/yarn.lock",
        "**/pnpm-lock.yaml",
        "sonar-project.properties",
        "nightshift.config.json",
        ".nightshift/**",
      ],
      testPaths: ["**/test/**", "**/tests/**", "**/__tests__/**", "**/*.test.*", "**/*.spec.*", "**/*_test.*", "**/test_*.*"],
    },
    tirion: { command: "tirion", args: [], access: "workspace", timeoutSeconds: 900, passEnv: DEFAULT_PASS_ENV, vortex: true },
    checks: { setup: null, test: ["npm", "test"], timeoutSeconds: 900 },
    publish: { mode: "local", draft: true, autoMerge: false, labels: ["night-shift"], gateTimeoutMinutes: 30, gatePollSeconds: 30 },
    model: "offline",
    report: { slackWebhookEnv: "SLACK_WEBHOOK_URL", discordWebhookEnv: "DISCORD_WEBHOOK_URL" },
    drill: { maxDrills: 3, minMinutes: 25, maxMinutes: 75, restartDelaySeconds: 20, seed: null },
    offline: { analyzer: true, issues: "sonarqube", tirionArgs: [], probeSeconds: 5 },
    stateDir: ".nightshift",
    runsDir: "runs",
    simulated: false,
  };
}

export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

/** Each section of the file overrides the same section of the defaults, key by key. */
function mergeSections(base: NightShiftConfig, file: Json): NightShiftConfig {
  const merged: Json = { ...base };
  for (const [key, value] of Object.entries(file)) {
    if (!(key in base)) throw new ConfigError(`Unknown setting "${key}" in the config file.`);
    const current = (base as unknown as Json)[key];
    if (isObject(current)) {
      if (!isObject(value)) throw new ConfigError(`"${key}" must be an object.`);
      for (const inner of Object.keys(value)) {
        if (!(inner in current)) throw new ConfigError(`Unknown setting "${key}.${inner}" in the config file.`);
      }
      merged[key] = { ...current, ...value };
    } else {
      merged[key] = value;
    }
  }
  return merged as unknown as NightShiftConfig;
}

export interface LoadOptions {
  readonly configPath?: string;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Fill what the file leaves out from the repository itself (default: yes, unless NIGHTSHIFT_DETECT=0). */
  readonly detect?: boolean;
}

/** What the repository says about itself, under the file: detection only replaces defaults. */
function withDetected(config: NightShiftConfig, found: Detected): NightShiftConfig {
  return {
    ...config,
    repo: { ...config.repo, github: found.github ?? config.repo.github, baseBranch: found.baseBranch ?? config.repo.baseBranch },
    sonar: {
      ...config.sonar,
      url: found.sonar.url ?? config.sonar.url,
      organization: found.sonar.organization ?? config.sonar.organization,
      projectKey: found.sonar.projectKey ?? config.sonar.projectKey,
    },
    checks: { ...config.checks, setup: found.setup ?? config.checks.setup, test: found.test ?? config.checks.test },
  };
}

/** The repository folder and remote a config file (or the environment) points at, before anything is merged. */
function targetOf(file: Json, env: NodeJS.ProcessEnv, base: string): { path: string; remote: string } {
  const repo = isObject(file.repo) ? file.repo : {};
  const path = env.NIGHTSHIFT_REPO_PATH?.trim() || (typeof repo.path === "string" ? repo.path : ".");
  return { path: absolute(base, path), remote: typeof repo.remote === "string" ? repo.remote : "origin" };
}

export function loadConfig(options: LoadOptions = {}): { config: NightShiftConfig; secrets: Secrets; source: string; detected: Detected } {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const path = resolve(cwd, options.configPath ?? env.NIGHTSHIFT_CONFIG ?? "nightshift.config.json");
  let file: Json = {};
  let source = "defaults";
  if (existsSync(path)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, "utf8"));
    } catch (error) {
      throw new ConfigError(`${path} is not valid JSON: ${(error as Error).message}`);
    }
    if (!isObject(parsed)) throw new ConfigError(`${path} must hold a JSON object.`);
    file = parsed;
    source = path;
  } else if (options.configPath) {
    throw new ConfigError(`No config file at ${path}.`);
  }
  const base = existsSync(path) ? dirname(path) : cwd;
  const detect = options.detect ?? env.NIGHTSHIFT_DETECT?.trim() !== "0";
  const target = targetOf(file, env, base);
  const detected = detect ? detectRepo(target.path, target.remote) : NOTHING_DETECTED;
  let config = mergeSections(withDetected(defaultConfig(), detected), file);
  config = applyEnv(config, env);
  config = {
    ...config,
    repo: { ...config.repo, path: absolute(base, config.repo.path) },
    stateDir: absolute(base, config.stateDir),
    runsDir: absolute(base, config.runsDir),
  };
  validate(config);
  return { config, secrets: readSecrets(env), source, detected };
}

function absolute(base: string, path: string): string {
  return isAbsolute(path) ? path : resolve(base, path);
}

function applyEnv(config: NightShiftConfig, env: NodeJS.ProcessEnv): NightShiftConfig {
  const pick = (name: string): string | undefined => {
    const value = env[name]?.trim();
    return value ? value : undefined;
  };
  const github = pick("NIGHTSHIFT_GITHUB_REPO") ?? config.repo.github;
  return {
    ...config,
    model: pick("NIGHTSHIFT_MODEL") ?? config.model,
    repo: { ...config.repo, path: pick("NIGHTSHIFT_REPO_PATH") ?? config.repo.path, github },
    sonar: {
      ...config.sonar,
      url: pick("SONAR_HOST_URL") ?? config.sonar.url,
      organization: pick("SONAR_ORGANIZATION") ?? config.sonar.organization,
      projectKey: pick("SONAR_PROJECT_KEY") ?? config.sonar.projectKey,
    },
  };
}

export function readSecrets(env: NodeJS.ProcessEnv): Secrets {
  const value = (name: string): string | null => env[name]?.trim() || null;
  return { sonarToken: value("SONAR_TOKEN"), githubToken: value("GITHUB_TOKEN") ?? value("GH_TOKEN") };
}

function validate(config: NightShiftConfig): void {
  const problems: string[] = [];
  const positive = (label: string, value: number) => {
    if (!Number.isFinite(value) || value <= 0) problems.push(`${label} must be a positive number (got ${value}).`);
  };
  if (!config.sonar.projectKey && config.offline.issues !== "local") problems.push("sonar.projectKey is required (or set SONAR_PROJECT_KEY), unless offline.issues is \"local\".");
  if (config.offline.issues !== "sonarqube" && config.offline.issues !== "local") {
    problems.push(`offline.issues must be "sonarqube" or "local" (got "${String(config.offline.issues)}").`);
  }
  if (!Array.isArray(config.offline.tirionArgs) || config.offline.tirionArgs.some((a) => typeof a !== "string")) problems.push("offline.tirionArgs must be a list of strings.");
  if (!/^https?:\/\//.test(config.sonar.url)) problems.push(`sonar.url must be an http(s) URL (got "${config.sonar.url}").`);
  if (config.repo.github !== null && !/^[\w.-]+\/[\w.-]+$/.test(config.repo.github)) {
    problems.push(`repo.github must look like owner/name (got "${config.repo.github}").`);
  }
  if (!/^https?:\/\//.test(config.repo.githubApiUrl)) problems.push(`repo.githubApiUrl must be an http(s) URL (got "${config.repo.githubApiUrl}").`);
  if (config.publish.mode !== "github" && config.publish.mode !== "local") {
    problems.push(`publish.mode must be "github" or "local" (got "${String(config.publish.mode)}").`);
  }
  if (config.publish.mode === "github" && config.repo.github === null) {
    problems.push('publish.mode "github" needs repo.github ("owner/name").');
  }
  for (const type of config.rules.types) if (!ISSUE_TYPES.includes(type)) problems.push(`Unknown issue type "${type}".`);
  for (const sev of config.rules.severities) if (!SEVERITIES.includes(sev)) problems.push(`Unknown severity "${sev}".`);
  positive("budget.riskPoints", config.budget.riskPoints);
  positive("budget.maxFixes", config.budget.maxFixes);
  positive("budget.maxAttempts", config.budget.maxAttempts);
  positive("budget.maxPerFile", config.budget.maxPerFile);
  positive("night.patrolMinutes", config.night.patrolMinutes);
  positive("guard.maxChangedLines", config.guard.maxChangedLines);
  positive("guard.maxChangedFiles", config.guard.maxChangedFiles);
  positive("tirion.timeoutSeconds", config.tirion.timeoutSeconds);
  positive("checks.timeoutSeconds", config.checks.timeoutSeconds);
  positive("publish.gateTimeoutMinutes", config.publish.gateTimeoutMinutes);
  positive("publish.gatePollSeconds", config.publish.gatePollSeconds);
  positive("offline.probeSeconds", config.offline.probeSeconds);
  if (config.rules.benchBelow <= 0 || config.rules.benchBelow >= 1) problems.push("rules.benchBelow must be between 0 and 1.");
  if (config.drill.minMinutes > config.drill.maxMinutes) problems.push("drill.minMinutes must not exceed drill.maxMinutes.");
  if (!Number.isInteger(config.drill.maxDrills) || config.drill.maxDrills < 0) problems.push("drill.maxDrills must be a whole number, 0 or more.");
  if (config.checks.test.length === 0) problems.push("checks.test must name a command, such as [\"npm\", \"test\"].");
  if (!/^\d{1,2}:\d{2}$|^\+/.test(config.night.end)) problems.push(`night.end must be HH:MM or +duration (got "${config.night.end}").`);
  if (!/^(offline|[\w.-]+:.+)$/.test(config.model)) problems.push(`model must be "offline" or "<vendor>:<model>" (got "${config.model}").`);
  if (problems.length > 0) throw new ConfigError(`Night Shift cannot start with this config:\n- ${problems.join("\n- ")}`);
}

/** The Vortex variables Tirion reads in a headless run, derived from the crew's own SonarQube settings. */
export function vortexEnv(config: NightShiftConfig, secrets: Secrets, env: NodeJS.ProcessEnv): Record<string, string> {
  if (!config.tirion.vortex || config.simulated || env.TIRION_VORTEX_TOKEN || !secrets.sonarToken) return {};
  const out: Record<string, string> = { TIRION_VORTEX_TOKEN: secrets.sonarToken, TIRION_VORTEX_PROJECT: config.sonar.projectKey };
  const host = new URL(config.sonar.url).hostname;
  if (host === "sonarcloud.io" || host.endsWith(".sonarcloud.io")) {
    out.TIRION_VORTEX_CLOUD = "eu";
    if (config.sonar.organization) out.TIRION_VORTEX_ORGANIZATION = config.sonar.organization;
  } else if (host === "sonarqube.us" || host.endsWith(".sonarqube.us")) {
    out.TIRION_VORTEX_CLOUD = "us";
    if (config.sonar.organization) out.TIRION_VORTEX_ORGANIZATION = config.sonar.organization;
  } else {
    out.TIRION_VORTEX_SERVER_URL = config.sonar.url;
  }
  return out;
}
