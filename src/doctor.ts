import { vortexEnv, type NightShiftConfig, type Secrets } from "./config.ts";
import { deliveryTargets } from "./deliver.ts";
import { git, revParse } from "./git.ts";
import { SonarClient } from "./sonar.ts";
import { execArgv, trimTrailingSlashes } from "./util.ts";
import { KEYS } from "./init.ts";

/** The page that issues a key, from init's list. */
function keyPage(name: string): string {
  return KEYS.find((k) => k.name === name)?.where ?? "its provider";
}

export type CheckLevel = "ok" | "warn" | "fail";

export interface Check {
  readonly level: CheckLevel;
  readonly name: string;
  readonly detail: string;
}

const VENDOR_KEYS: Record<string, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  claude: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  google: "GEMINI_API_KEY",
  gemini: "GEMINI_API_KEY",
  groq: "GROQ_API_KEY",
  mistral: "MISTRAL_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  xai: "XAI_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
};

/**
 * Reads `tirion auth status --json` (Tirion 0.4): Tirion needs at least one provider with a usable credential before it
 * can fix anything, and a headless run without one fails with "no provider is configured".
 */
export function tirionModelCheck(json: string | null): { level: CheckLevel; detail: string } {
  let statuses: { provider: string; status: string; source: string | null }[] | null = null;
  try {
    const rows = (JSON.parse(json ?? "") as { data?: { statuses?: unknown } }).data?.statuses;
    if (Array.isArray(rows)) {
      statuses = rows.map((row: Record<string, unknown>) => ({
        provider: String(row.provider ?? "?"),
        status: String(row.status ?? ""),
        source: typeof row.effective_source === "string" ? row.effective_source : null,
      }));
    }
  } catch {
    statuses = null;
  }
  if (statuses === null) return { level: "warn", detail: "could not read `tirion auth status --json`; run `tirion doctor` to check its provider" };
  const ready = statuses.filter((s) => s.source !== null || !["not_configured", "disabled"].includes(s.status));
  if (ready.length === 0) {
    return {
      level: "fail",
      detail: "no provider is set up, so Tirion cannot fix anything. Run `tirion` once in the repository to pick a provider and model, or store a key with `tirion auth set <provider>`.",
    };
  }
  return { level: "ok", detail: ready.map((s) => `${s.provider} (${s.source ?? s.status})`).join(", ") };
}

/** Checks everything a real night needs, naming secrets but never printing their values. */
export async function doctor(config: NightShiftConfig, secrets: Secrets, env: NodeJS.ProcessEnv): Promise<Check[]> {
  const checks: Check[] = [];
  const add = (level: CheckLevel, name: string, detail: string) => checks.push({ level, name, detail });

  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  add(major > 22 || (major === 22 && minor >= 18) ? "ok" : "fail", "Node.js", `${process.versions.node} (Omega needs 22.18 or later)`);

  const gitVersion = await execArgv("git", ["--version"], { cwd: config.repo.path }).catch(() => null);
  add(gitVersion?.code === 0 ? "ok" : "fail", "git", gitVersion?.stdout.trim() || "git is not on PATH");
  const inside = await git(config.repo.path, ["rev-parse", "--is-inside-work-tree"], { allowFail: true });
  const isRepo = inside.code === 0 && inside.stdout.trim() === "true";
  add(isRepo ? "ok" : "fail", "Repository", isRepo ? config.repo.path : `${config.repo.path} is not a git repository`);
  if (isRepo) {
    const local = await revParse(config.repo.path, config.repo.baseBranch);
    const remote = await revParse(config.repo.path, `${config.repo.remote}/${config.repo.baseBranch}`);
    add(local || remote ? "ok" : "fail", "Base branch", local || remote ? `${config.repo.baseBranch} found` : `no branch ${config.repo.baseBranch}`);
  }

  const tirionEnv = { ...env, ...vortexEnv(config, secrets, env) };
  const version = await execArgv(config.tirion.command, [...config.tirion.args, "--version"], { cwd: config.repo.path, timeoutMs: 30_000, env: tirionEnv }).catch(() => null);
  add(
    version?.code === 0 ? "ok" : "fail",
    "Tirion",
    version?.code === 0 ? (version.stdout.trim().split("\n")[0] ?? "found") : `"${config.tirion.command}" did not run. Install it from tirioncode.com and check tirion.command.`,
  );
  if (version?.code === 0 && !config.simulated) {
    const vortex = await execArgv(config.tirion.command, [...config.tirion.args, "vortex", "status"], { cwd: config.repo.path, timeoutMs: 30_000, env: tirionEnv }).catch(() => null);
    add(
      vortex?.code === 0 ? "ok" : "warn",
      "Tirion's SonarQube (Vortex)",
      vortex?.code === 0 ? "ready: Tirion can check its own work against SonarQube" : "not ready; Tirion cannot run SonarQube checks itself (the crew still gates every PR on SonarQube)",
    );
    const auth = await execArgv(config.tirion.command, [...config.tirion.args, "auth", "status", "--json"], { cwd: config.repo.path, timeoutMs: 30_000, env: tirionEnv }).catch(() => null);
    const model = tirionModelCheck(auth?.code === 0 ? auth.stdout : null);
    add(model.level, "Tirion's model", model.detail);
  }

  const missingSonarToken = config.simulated ? "warn" : "fail";
  add(secrets.sonarToken ? "ok" : missingSonarToken, "SONAR_TOKEN", secrets.sonarToken ? "set (value not shown)" : `not set; get one at ${keyPage("SONAR_TOKEN")}`);
  if (!config.simulated && !secrets.sonarToken) {
    add("warn", "SonarQube project", `Skipped "${config.sonar.projectKey}". Set SONAR_TOKEN and rerun doctor to verify access.`);
  } else {
    const sonar = new SonarClient({ url: config.sonar.url, projectKey: config.sonar.projectKey, organization: config.sonar.organization, token: secrets.sonarToken, retries: 0 });
    const access = await sonar.checkAccess();
    add(access.ok ? "ok" : "fail", "SonarQube project", `${config.sonar.projectKey} — ${access.detail}`);
  }

  if (config.publish.mode === "github") {
    add(config.repo.github ? "ok" : "fail", "repo.github", config.repo.github ?? "not set");
    add(secrets.githubToken ? "ok" : "fail", "GITHUB_TOKEN", secrets.githubToken ? "set (value not shown)" : `not set; the Courier cannot open pull requests. Get one at ${keyPage("GITHUB_TOKEN")}`);
    if (config.repo.github && secrets.githubToken) {
      try {
        const response = await fetch(`${trimTrailingSlashes(config.repo.githubApiUrl)}/repos/${config.repo.github}`, {
          headers: { authorization: `Bearer ${secrets.githubToken}`, accept: "application/vnd.github+json", "user-agent": "night-shift" },
          signal: AbortSignal.timeout(20_000),
        });
        const body = (await response.json()) as { permissions?: { push?: boolean } };
        const canPush = response.ok && Boolean(body.permissions?.push);
        let detail = `GitHub answered ${response.status}`;
        if (response.ok) detail = canPush ? "push access confirmed, PR creation unverified" : "the token cannot push to this repository";
        add(canPush ? "ok" : "fail", "GitHub access", detail);
      } catch (error) {
        add("fail", "GitHub access", (error as Error).message);
      }
    }
  } else {
    add("warn", "Publish mode", "local: fixes stay on local branches and SonarQube cannot judge them. Set publish.mode to github for PRs.");
  }

  if (config.model !== "offline") {
    const vendor = config.model.split(":")[0] ?? "";
    const key = VENDOR_KEYS[vendor];
    let detail = config.model;
    if (key) detail = env[key] ? `${config.model}: ${key} set` : `${config.model}: ${key} not set; Scribe will use the offline writer`;
    add(key && env[key] ? "ok" : "warn", "Scribe's model", detail);
  } else add("ok", "Scribe's model", "offline writer (deterministic, no key)");

  const targets = deliveryTargets(env, config.report.slackWebhookEnv, config.report.discordWebhookEnv);
  add(targets.slack || targets.discord ? "ok" : "warn", "Morning delivery", targets.slack || targets.discord ? [targets.slack && "Slack", targets.discord && "Discord"].filter(Boolean).join(" and ") : "no webhook set; the report stays in runs/");
  return checks;
}
