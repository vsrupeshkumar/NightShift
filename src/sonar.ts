import type { IssueType, Severity } from "./config.ts";
import { numberUnitPairs, sleep, trimTrailingSlashes } from "./util.ts";

export interface SonarIssue {
  readonly key: string;
  readonly rule: string;
  readonly severity: Severity;
  readonly type: IssueType;
  /** Repository-relative path of the file the issue is in. */
  readonly path: string;
  readonly line: number | null;
  readonly message: string;
  readonly effortMinutes: number;
  readonly tags: readonly string[];
  readonly createdAt: string;
}

export type AnalysisTarget =
  | { readonly kind: "main" }
  | { readonly kind: "branch"; readonly name: string }
  | { readonly kind: "pullRequest"; readonly id: string };

export type GateState = "OK" | "ERROR" | "PENDING" | "NONE";

export interface GateCondition {
  readonly metric: string;
  readonly status: string;
  readonly actual: string | null;
  readonly threshold: string | null;
  readonly comparator: string | null;
}

export interface GateResult {
  readonly state: GateState;
  readonly analyzedSha: string | null;
  readonly analyzedAt: string | null;
  readonly conditions: readonly GateCondition[];
  readonly detail: string;
}

export interface RuleInfo {
  readonly key: string;
  readonly name: string;
  readonly description: string;
}

export interface IssueState {
  readonly status: string;
  readonly resolution: string | null;
}

export interface IssueFilter {
  readonly types?: readonly string[];
  readonly severities?: readonly string[];
  /**
   * Only issues in the new code of a branch, which on a branch is what the change introduced. A pull request's issues
   * are new code by definition, so this only narrows branch queries.
   */
  readonly newCodeOnly?: boolean;
}

/** What the crew needs from SonarQube. The real client and the demo's simulator both speak this through HTTP. */
export interface SonarApi {
  openIssues(target: AnalysisTarget, filter?: IssueFilter): Promise<SonarIssue[]>;
  gate(target: AnalysisTarget, expectSha?: string | null): Promise<GateResult>;
  rule(key: string): Promise<RuleInfo | null>;
  issueStates(keys: readonly string[]): Promise<Map<string, IssueState>>;
  checkAccess(): Promise<{ readonly ok: boolean; readonly detail: string }>;
  /** A link a person can open for an issue. */
  issueUrl(key: string): string;
}

export class SonarError extends Error {
  override readonly name = "SonarError";
  readonly status: number | null;
  constructor(message: string, status: number | null) {
    super(message);
    this.status = status;
  }
}

export interface SonarClientOptions {
  readonly url: string;
  readonly projectKey: string;
  readonly organization: string | null;
  readonly token: string | null;
  readonly timeoutMs?: number;
  readonly retries?: number;
  readonly retryBaseMs?: number;
}

const SEVERITIES = new Set(["INFO", "MINOR", "MAJOR", "CRITICAL", "BLOCKER"]);
const TYPES = new Set(["CODE_SMELL", "BUG", "VULNERABILITY"]);
const MAX_RESULTS = 10_000;
const PAGE_SIZE = 500;

const EFFORT_MINUTES: Record<string, number> = { d: 480, h: 60, min: 1 };

/** SonarQube effort strings: `5min`, `1h`, `1h30min`, `2d` (a SonarQube day is 8 hours). Anything else counts as 0. */
export function parseEffort(effort: string | undefined | null): number {
  let minutes = 0;
  for (const [n, unit] of numberUnitPairs(effort ?? "") ?? []) {
    if (Object.hasOwn(EFFORT_MINUTES, unit)) minutes += n * (EFFORT_MINUTES[unit] ?? 0);
  }
  return minutes;
}

export function stripHtml(html: string): string {
  return html
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/(p|div|li|h\d|pre)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^<>]+>/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

type Json = Record<string, unknown>;
const str = (value: unknown): string | null => (typeof value === "string" ? value : null);

/** SonarQube's gate status in the crew's three words; WARN (older servers) counts as a pass. */
function gateState(raw: string): GateState {
  if (raw === "OK" || raw === "WARN") return "OK";
  return raw === "ERROR" ? "ERROR" : "NONE";
}

function gateDetail(state: GateState, failing: readonly string[]): string {
  if (state === "OK") return "Quality gate passed.";
  if (state === "ERROR") return `Quality gate failed: ${failing.join(", ") || "see SonarQube"}.`;
  return "The project has no quality gate result (status NONE).";
}

export class SonarClient implements SonarApi {
  private readonly options: Required<Omit<SonarClientOptions, "organization" | "token">> & Pick<SonarClientOptions, "organization" | "token">;

  constructor(options: SonarClientOptions) {
    this.options = { timeoutMs: 30_000, retries: 3, retryBaseMs: 1_000, ...options, url: trimTrailingSlashes(options.url) };
  }

  issueUrl(key: string): string {
    return `${this.options.url}/project/issues?id=${encodeURIComponent(this.options.projectKey)}&issues=${encodeURIComponent(key)}&open=${encodeURIComponent(key)}`;
  }

  private async get(path: string, params: Record<string, string | undefined>, allow404 = false): Promise<Json | null> {
    const query = new URLSearchParams();
    for (const [name, value] of Object.entries(params)) if (value !== undefined) query.set(name, value);
    const url = `${this.options.url}${path}?${query.toString()}`;
    const headers: Record<string, string> = { accept: "application/json" };
    if (this.options.token) headers.authorization = `Bearer ${this.options.token}`;
    let lastError: SonarError | null = null;
    for (let attempt = 0; attempt <= this.options.retries; attempt++) {
      if (attempt > 0) await sleep(this.options.retryBaseMs * 2 ** (attempt - 1));
      let response: Response;
      try {
        response = await fetch(url, { headers, signal: AbortSignal.timeout(this.options.timeoutMs) });
      } catch (error) {
        lastError = new SonarError(`SonarQube did not answer ${path}: ${(error as Error).message}`, null);
        continue;
      }
      if (response.status === 404 && allow404) return null;
      if (response.ok) return (await response.json()) as Json;
      const body = await response.text().catch(() => "");
      if (/^\s*<(?:!doctype\s+html|html)\b/i.test(body)) {
        lastError = new SonarError(`Received HTML (HTTP ${response.status}) instead of SonarQube JSON on ${path}. Check sonar.url, proxy and network access.`, response.status);
        if (response.status !== 429 && response.status < 500) throw lastError;
        continue;
      }
      let detail = body.slice(0, 300);
      try {
        const parsed = JSON.parse(body) as { errors?: { msg?: string }[] };
        detail = parsed.errors?.map((e) => e.msg).join("; ") || detail;
      } catch {
        // keep the raw text
      }
      lastError = new SonarError(this.explain(response.status, path, detail), response.status);
      if (response.status !== 429 && response.status < 500) throw lastError;
    }
    throw lastError ?? new SonarError(`SonarQube request ${path} failed.`, null);
  }

  private explain(status: number, path: string, detail: string): string {
    if (status === 401) return `SonarQube refused the token (401) on ${path}. Check SONAR_TOKEN.`;
    if (status === 403) return `The SonarQube token may not read ${path} (403): ${detail}`;
    return `SonarQube answered ${status} on ${path}: ${detail}`;
  }

  private targetParams(target: AnalysisTarget): Record<string, string | undefined> {
    if (target.kind === "branch") return { branch: target.name };
    if (target.kind === "pullRequest") return { pullRequest: target.id };
    return {};
  }

  async openIssues(target: AnalysisTarget, filter: IssueFilter = {}): Promise<SonarIssue[]> {
    const issues: SonarIssue[] = [];
    const prefix = `${this.options.projectKey}:`;
    let page = 0;
    while (issues.length < MAX_RESULTS) {
      page += 1;
      const body = await this.get("/api/issues/search", {
        componentKeys: this.options.projectKey,
        organization: this.options.organization ?? undefined,
        resolved: "false",
        types: filter.types?.join(","),
        severities: filter.severities?.join(","),
        inNewCodePeriod: filter.newCodeOnly && target.kind === "branch" ? "true" : undefined,
        ps: String(PAGE_SIZE),
        p: String(page),
        ...this.targetParams(target),
      });
      const raw = Array.isArray(body?.issues) ? (body.issues as Json[]) : [];
      for (const item of raw) {
        const issue = toIssue(item, prefix);
        if (issue) issues.push(issue);
      }
      const total = typeof body?.total === "number" ? body.total : (body?.paging as Json | undefined)?.total;
      if (raw.length < PAGE_SIZE || (typeof total === "number" && page * PAGE_SIZE >= total)) break;
    }
    return issues;
  }

  async gate(target: AnalysisTarget, expectSha: string | null = null): Promise<GateResult> {
    let analyzedSha: string | null = null;
    let analyzedAt: string | null = null;
    if (target.kind !== "main") {
      const listPath = target.kind === "pullRequest" ? "/api/project_pull_requests/list" : "/api/project_branches/list";
      const body = await this.get(listPath, { project: this.options.projectKey }, true);
      const entries = ((target.kind === "pullRequest" ? body?.pullRequests : body?.branches) ?? []) as Json[];
      const name = target.kind === "pullRequest" ? target.id : target.name;
      const entry = entries.find((e) => String(target.kind === "pullRequest" ? e.key : e.name) === name);
      const label = target.kind === "pullRequest" ? `pull request #${name}` : `branch ${name}`;
      if (!entry || !entry.analysisDate) {
        return { state: "PENDING", analyzedSha: null, analyzedAt: null, conditions: [], detail: `SonarQube has not analyzed ${label} yet.` };
      }
      analyzedSha = str((entry.commit as Json | undefined)?.sha);
      analyzedAt = str(entry.analysisDate);
      if (expectSha && analyzedSha && analyzedSha !== expectSha) {
        return {
          state: "PENDING",
          analyzedSha,
          analyzedAt,
          conditions: [],
          detail: `SonarQube's latest analysis of ${label} is of ${analyzedSha.slice(0, 7)}, not ${expectSha.slice(0, 7)} yet.`,
        };
      }
    }
    if (expectSha && !analyzedSha) {
      return { state: "PENDING", analyzedSha, analyzedAt, conditions: [], detail: "SonarQube has not confirmed the analyzed commit yet." };
    }
    const body = await this.get("/api/qualitygates/project_status", { projectKey: this.options.projectKey, ...this.targetParams(target) }, true);
    const status = body?.projectStatus as Json | undefined;
    if (!status) return { state: "PENDING", analyzedSha, analyzedAt, conditions: [], detail: "SonarQube has no quality gate result for it yet." };
    const conditions: GateCondition[] = ((status.conditions ?? []) as Json[]).map((c) => ({
      metric: String(c.metricKey),
      status: String(c.status),
      actual: str(c.actualValue),
      threshold: str(c.errorThreshold),
      comparator: str(c.comparator),
    }));
    const state = gateState(String(status.status));
    const failing = conditions.filter((c) => c.status === "ERROR").map((c) => `${c.metric} ${c.actual ?? "?"} (limit ${c.comparator ?? ""} ${c.threshold ?? "?"})`);
    return { state, analyzedSha, analyzedAt, conditions, detail: gateDetail(state, failing) };
  }

  async rule(key: string): Promise<RuleInfo | null> {
    const body = await this.get("/api/rules/show", { key, organization: this.options.organization ?? undefined }, true);
    const rule = body?.rule as Json | undefined;
    if (!rule) return null;
    const sections = Array.isArray(rule.descriptionSections) ? (rule.descriptionSections as Json[]) : [];
    const html = str(rule.htmlDesc) ?? sections.map((s) => str(s.content) ?? "").join("\n");
    return { key, name: str(rule.name) ?? key, description: stripHtml(html).slice(0, 2_000) };
  }

  async issueStates(keys: readonly string[]): Promise<Map<string, IssueState>> {
    const states = new Map<string, IssueState>();
    for (let i = 0; i < keys.length; i += 100) {
      const chunk = keys.slice(i, i + 100);
      const body = await this.get("/api/issues/search", {
        issues: chunk.join(","),
        componentKeys: this.options.projectKey,
        organization: this.options.organization ?? undefined,
        ps: String(PAGE_SIZE),
      });
      for (const item of (body?.issues ?? []) as Json[]) {
        states.set(String(item.key), { status: String(item.status), resolution: str(item.resolution) });
      }
    }
    return states;
  }

  async checkAccess(): Promise<{ ok: boolean; detail: string }> {
    try {
      const body = await this.get("/api/components/show", { component: this.options.projectKey }, true);
      if (!body) return { ok: false, detail: `SonarQube has no project "${this.options.projectKey}" that this token can see.` };
      const name = str((body.component as Json | undefined)?.name) ?? this.options.projectKey;
      return { ok: true, detail: `SonarQube project "${name}" is readable.` };
    } catch (error) {
      return { ok: false, detail: (error as Error).message };
    }
  }
}

function toIssue(item: Json, prefix: string): SonarIssue | null {
  const component = str(item.component);
  const key = str(item.key);
  const rule = str(item.rule);
  if (!component || !key || !rule) return null;
  const path = component.startsWith(prefix) ? component.slice(prefix.length) : component.slice(component.indexOf(":") + 1);
  const severity = String(item.severity ?? "MAJOR");
  const type = String(item.type ?? "CODE_SMELL");
  return {
    key,
    rule,
    severity: (SEVERITIES.has(severity) ? severity : "MAJOR") as Severity,
    type: (TYPES.has(type) ? type : "CODE_SMELL") as IssueType,
    path,
    line: typeof item.line === "number" ? item.line : null,
    message: str(item.message) ?? rule,
    effortMinutes: parseEffort(str(item.effort) ?? str(item.debt)),
    tags: Array.isArray(item.tags) ? item.tags.map(String) : [],
    createdAt: str(item.creationDate) ?? "",
  };
}
