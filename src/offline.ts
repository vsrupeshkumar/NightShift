import { existsSync } from "node:fs";
import { join } from "node:path";
import { analyzable, findTarget, localIssues, rspecUrl, type FileAnalysis, type LocalAnalyzer } from "./analyzer.ts";
import { git, safeName } from "./git.ts";
import { isNetworkError, type Lineman } from "./lineman.ts";
import type { AnalysisTarget, GateResult, IssueFilter, IssueState, RuleInfo, SonarApi, SonarIssue } from "./sonar.ts";
import type { IssueSource } from "./state.ts";
import { errorMessage, matchesAny, readJson, writeJsonAtomic } from "./util.ts";

/**
 * SonarQube, as the crew sees it when the line may be down. Every answer SonarQube gives is kept on this machine: the
 * open issues on the main branch (the snapshot) and each rule's description. When SonarQube cannot be reached, the
 * crew plans from the snapshot, checked against the code here by SonarSource's analyzer, or from the analyzer alone.
 */

export interface Snapshot {
  readonly savedAt: string;
  readonly projectKey: string;
  readonly sonarUrl: string;
  readonly issues: readonly SonarIssue[];
}

export interface ResilientOptions {
  /** Where the snapshot and the rule cache live: the state folder, which outlives each night. */
  readonly cacheDir: string;
  readonly projectKey: string;
  readonly sonarUrl: string;
  /** "local": always plan from SonarSource's analyzer on this machine; SonarQube is not asked for issues at all. */
  readonly issues: "sonarqube" | "local";
  readonly analyzer: LocalAnalyzer | null;
  readonly lineman: Lineman | null;
  /** The base branch's checkout and the paths the crew may touch, for the analyzer; null before planning made them. */
  readonly base: () => { readonly root: string; readonly sha: string } | null;
  readonly include: readonly string[];
  readonly exclude: readonly string[];
  readonly say?: (message: string) => void;
}

export class ResilientSonar implements SonarApi {
  private readonly inner: SonarApi;
  private readonly options: ResilientOptions;
  private readonly localRules = new Map<string, string>();
  /** Where the last list of open issues on main came from. */
  source: IssueSource = "sonarqube";
  sourceNote = "";

  constructor(inner: SonarApi, options: ResilientOptions) {
    this.inner = inner;
    this.options = options;
  }

  get snapshotFile(): string {
    return join(this.options.cacheDir, "issues-main.json");
  }

  private ruleFile(key: string): string {
    return join(this.options.cacheDir, "rules", `${safeName(key)}.json`);
  }

  private watch<T>(call: () => Promise<T>): Promise<T> {
    return this.options.lineman ? this.options.lineman.watch(call) : call();
  }

  readSnapshot(): Snapshot | null {
    const snapshot = readJson<Snapshot>(this.snapshotFile);
    if (!snapshot || snapshot.projectKey !== this.options.projectKey || !Array.isArray(snapshot.issues)) return null;
    return snapshot;
  }

  async openIssues(target: AnalysisTarget, filter: IssueFilter = {}): Promise<SonarIssue[]> {
    if (target.kind !== "main") return this.watch(() => this.inner.openIssues(target, filter));
    if (this.options.issues === "local") {
      return this.fromAnalyzer("the config asks for issues from SonarSource's analyzer on this machine (offline.issues = local)");
    }
    try {
      const issues = await this.watch(() => this.inner.openIssues(target, filter));
      const whole = !filter.types && !filter.severities && !filter.newCodeOnly;
      if (whole) {
        writeJsonAtomic(this.snapshotFile, { savedAt: new Date().toISOString(), projectKey: this.options.projectKey, sonarUrl: this.options.sonarUrl, issues } satisfies Snapshot);
        await this.cacheRules(issues);
      }
      this.source = "sonarqube";
      this.sourceNote = `SonarQube answered with ${issues.length} open issues${whole ? "; saved them on this machine for nights without a network" : ""}.`;
      return issues;
    } catch (error) {
      if (!isNetworkError(error)) throw error;
      const snapshot = this.readSnapshot();
      if (snapshot) return this.fromSnapshot(snapshot, errorMessage(error));
      if (this.options.analyzer) return this.fromAnalyzer(`SonarQube could not be reached (${errorMessage(error)}) and no snapshot of its issues is on this machine`);
      throw error;
    }
  }

  /** The snapshot's issues, each checked against the code here: one the analyzer can look for and no longer finds is dropped. */
  private async fromSnapshot(snapshot: Snapshot, why: string): Promise<SonarIssue[]> {
    const analyzer = this.options.analyzer;
    const base = this.options.base();
    const checked = analyzer && base ? await recheck(snapshot.issues, analyzer, base.root) : null;
    this.source = "snapshot";
    this.sourceNote =
      `SonarQube could not be reached (${why}), so the crew planned from SonarQube's issues as saved on this machine at ${snapshot.savedAt}` +
      (checked ? `, checked against the code here by SonarSource's analyzer (${checked.gone} already gone).` : ".");
    this.options.say?.(this.sourceNote);
    return checked ? checked.issues : [...snapshot.issues];
  }

  /** Issues found by SonarSource's analyzer in the base branch's checkout. */
  private async fromAnalyzer(why: string): Promise<SonarIssue[]> {
    const analyzer = this.options.analyzer;
    const base = this.options.base();
    if (!analyzer) throw new Error(`${why}, but SonarSource's analyzer is not installed here (npm install).`);
    if (!base) throw new Error(`${why}, but there is no checkout of the base branch to analyze yet.`);
    const listed = await git(base.root, ["ls-files"], { keepChars: 20_000_000 });
    const paths = listed.stdout
      .split("\n")
      .filter((p) => p && analyzable(p) && matchesAny(p, this.options.include) && !matchesAny(p, this.options.exclude));
    const started = Date.now();
    const analyses: FileAnalysis[] = await analyzer.analyzeFiles(base.root, paths);
    const issues = localIssues(analyses, new Date().toISOString());
    for (const issue of issues) this.localRules.set(issue.key, issue.rule);
    const skipped = analyses.filter((a) => a.skipped).length;
    this.source = "analyzer";
    this.sourceNote =
      `${why[0]?.toUpperCase()}${why.slice(1)}. SonarSource's analyzer on this machine (eslint-plugin-sonarjs ${analyzer.version}, ${analyzer.ruleCount} rules) ` +
      `read ${analyses.length - skipped} files in ${Math.round((Date.now() - started) / 100) / 10}s and found ${issues.length} issues${skipped ? `; ${skipped} files did not parse` : ""}.`;
    this.options.say?.(this.sourceNote);
    return issues;
  }

  /** Fetches the description of each rule in the snapshot that is not cached yet, so a night offline can still brief Tirion. */
  private async cacheRules(issues: readonly SonarIssue[]): Promise<void> {
    const rules = [...new Set(issues.map((i) => i.rule))].filter((rule) => !existsSync(this.ruleFile(rule))).slice(0, 60);
    for (const rule of rules) {
      try {
        const info = await this.inner.rule(rule);
        if (info) writeJsonAtomic(this.ruleFile(rule), info);
      } catch (error) {
        if (isNetworkError(error)) return;
      }
    }
  }

  async rule(key: string): Promise<RuleInfo | null> {
    if (this.options.issues !== "local") {
      try {
        const info = await this.watch(() => this.inner.rule(key));
        if (info) writeJsonAtomic(this.ruleFile(key), info);
        if (info) return info;
      } catch (error) {
        if (!isNetworkError(error)) throw error;
      }
    }
    return readJson<RuleInfo>(this.ruleFile(key)) ?? this.options.analyzer?.ruleInfo(key) ?? null;
  }

  gate(target: AnalysisTarget, expectSha?: string | null): Promise<GateResult> {
    return this.watch(() => this.inner.gate(target, expectSha));
  }

  issueStates(keys: readonly string[]): Promise<Map<string, IssueState>> {
    const remote = keys.filter((k) => !k.startsWith("local-"));
    if (remote.length === 0) return Promise.resolve(new Map());
    return this.watch(() => this.inner.issueStates(remote));
  }

  checkAccess(): Promise<{ readonly ok: boolean; readonly detail: string }> {
    return this.inner.checkAccess();
  }

  issueUrl(key: string): string {
    const localRule = this.localRules.get(key);
    if (key.startsWith("local-")) return localRule ? rspecUrl(localRule) : "https://sonarsource.github.io/rspec/";
    return this.inner.issueUrl(key);
  }
}

/** Whether the analyzer here looks for an issue's rule, so that not finding the issue means it is gone. */
function checkable(analyzer: LocalAnalyzer, issue: SonarIssue): boolean {
  return /^(javascript|typescript):S\d+$/.test(issue.rule) && analyzer.runs(issue.rule);
}

/** One file's issues from the snapshot, checked against the file as it is now. */
async function recheckFile(analyzer: LocalAnalyzer, root: string, path: string, group: readonly SonarIssue[]): Promise<{ kept: SonarIssue[]; gone: number }> {
  const toCheck = new Set(group.filter((i) => checkable(analyzer, i)));
  if (toCheck.size === 0 || !analyzable(path) || !existsSync(join(root, path))) return { kept: [...group], gone: 0 };
  const [analysis] = await analyzer.analyzeFiles(root, [path]);
  if (!analysis || analysis.skipped) return { kept: [...group], gone: 0 };
  const kept: SonarIssue[] = [];
  let gone = 0;
  for (const issue of group) {
    if (!toCheck.has(issue)) {
      kept.push(issue);
      continue;
    }
    const found = findTarget(analysis.findings, issue);
    if (found) kept.push({ ...issue, line: found.line });
    else gone++;
  }
  return { kept, gone };
}

/** The snapshot's issues checked against the code under `root`, file by file. */
async function recheck(issues: readonly SonarIssue[], analyzer: LocalAnalyzer, root: string): Promise<{ issues: SonarIssue[]; gone: number }> {
  const byPath = new Map<string, SonarIssue[]>();
  for (const issue of issues) byPath.set(issue.path, [...(byPath.get(issue.path) ?? []), issue]);
  const kept: SonarIssue[] = [];
  let gone = 0;
  for (const [path, group] of byPath) {
    const result = await recheckFile(analyzer, root, path, group);
    kept.push(...result.kept);
    gone += result.gone;
  }
  return { issues: kept, gone };
}
