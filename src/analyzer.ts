import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { IssueType, Severity } from "./config.ts";
import { git } from "./git.ts";
import type { RuleInfo, SonarIssue } from "./sonar.ts";
import type { FoundIssue } from "./state.ts";
import { errorMessage, plural } from "./util.ts";

/**
 * SonarSource's analyzer on this machine: the rules SonarQube runs on JavaScript and TypeScript, published by
 * SonarSource as eslint-plugin-sonarjs, run through ESLint with no network. The crew uses it to check a fix before
 * anything leaves the machine, and to find work when SonarQube cannot be reached.
 */

const SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const DECLARATION = /\.d\.[cm]?ts$/i;
const HEADER_END = "<!-- end auto-generated rule header -->";

/** Whether the analyzer reads this file: JavaScript or TypeScript source, not a type declaration. */
export function analyzable(path: string): boolean {
  return SOURCE.test(path) && !DECLARATION.test(path);
}

/** SonarQube's language for a file, which is the first half of its rule keys (`typescript:S1481`). */
export function languageOf(path: string): "typescript" | "javascript" {
  return /\.[cm]?tsx?$/i.test(path) ? "typescript" : "javascript";
}

/** A rule's message with its numbers taken out, so "complexity from 20 to 15" and "from 18 to 15" are one issue. */
export function messageShape(message: string): string {
  return message.replace(/\d+/g, "#").trim();
}

export interface Finding {
  /** SonarQube's key for the rule in this file's language, such as `javascript:S1481`. */
  readonly rule: string;
  readonly sonarKey: string;
  /** The rule's name in eslint-plugin-sonarjs, such as `no-unused-vars`. */
  readonly check: string;
  readonly path: string;
  readonly line: number;
  readonly message: string;
  /** SonarSource classes the rule as catching a likely bug, not a code smell. */
  readonly problem: boolean;
  /** The flagged line, trimmed: how a finding is followed when lines move. */
  readonly lineText: string;
}

export interface FileAnalysis {
  readonly path: string;
  readonly findings: readonly Finding[];
  /** Why the file was not analyzed (it does not parse, say), or null when it was. */
  readonly skipped: string | null;
}

export interface AnalyzerOptions {
  /**
   * Run only these SonarQube rules (`S1481`, ...), such as the project's quality profile. Without it the analyzer runs
   * SonarSource's recommended set.
   */
  readonly only?: ReadonlySet<string> | null;
}

interface RuleMeta {
  readonly check: string;
  readonly sonarKey: string;
  readonly title: string;
  readonly problem: boolean;
  readonly url: string;
}

interface PluginRule {
  readonly meta?: { readonly type?: string; readonly docs?: { readonly description?: string; readonly url?: string; readonly requiresTypeChecking?: boolean } };
}
interface Plugin {
  readonly rules: Record<string, PluginRule>;
  readonly configs: { readonly recommended: { readonly rules: Record<string, unknown> } };
}
interface LintMessage {
  readonly ruleId: string | null;
  readonly message: string;
  readonly line: number;
  readonly fatal?: boolean;
}
interface Linter {
  lintText(code: string, options: { filePath: string }): Promise<{ readonly messages: readonly LintMessage[] }[]>;
}
type LinterClass = new (options: object) => Linter;

function pluginDir(): string | null {
  try {
    let dir = dirname(createRequire(import.meta.url).resolve("eslint-plugin-sonarjs"));
    for (let i = 0; i < 4; i++) {
      const manifest = join(dir, "package.json");
      if (existsSync(manifest) && (JSON.parse(readFileSync(manifest, "utf8")) as { name?: string }).name === "eslint-plugin-sonarjs") return dir;
      dir = dirname(dir);
    }
  } catch {
    // not installed
  }
  return null;
}

export class LocalAnalyzer {
  /** eslint-plugin-sonarjs's version, which names the rule set in receipts. */
  readonly version: string;
  private readonly Linter: LinterClass;
  private readonly plugin: Plugin;
  private readonly tsParser: object;
  private readonly dir: string | null;
  private readonly table = new Map<string, RuleMeta>();
  private readonly bySonarKey = new Map<string, RuleMeta>();
  private readonly active: string[] = [];
  private readonly broken = new Set<string>();
  private readonly linters = new Map<string, Linter>();

  private constructor(Linter: LinterClass, plugin: Plugin, tsParser: object, dir: string | null, options: AnalyzerOptions) {
    this.Linter = Linter;
    this.plugin = plugin;
    this.tsParser = tsParser;
    this.dir = dir;
    this.version = dir ? ((JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { version?: string }).version ?? "unknown") : "unknown";
    const recommended = plugin.configs.recommended.rules;
    for (const [check, rule] of Object.entries(plugin.rules)) {
      const url = rule.meta?.docs?.url ?? "";
      const sonarKey = /\/(S\d+)\b/.exec(url)?.[1];
      if (!sonarKey) continue;
      const meta = { check, sonarKey, title: rule.meta?.docs?.description ?? check, problem: rule.meta?.type === "problem", url };
      this.table.set(check, meta);
      if (!this.bySonarKey.has(sonarKey)) this.bySonarKey.set(sonarKey, meta);
      if (rule.meta?.docs?.requiresTypeChecking) continue;
      const level = recommended[`sonarjs/${check}`];
      const on = options.only ? options.only.has(sonarKey) : level !== undefined && level !== "off";
      if (on) this.active.push(check);
    }
  }

  /** Loads ESLint and SonarSource's rules, or returns null when they are not installed. */
  static async load(options: AnalyzerOptions = {}): Promise<LocalAnalyzer | null> {
    try {
      const eslint = (await import("eslint")) as unknown as { ESLint: LinterClass };
      const pluginModule = (await import("eslint-plugin-sonarjs")) as unknown as Plugin & { default?: Plugin };
      const parserModule = (await import("@typescript-eslint/parser")) as unknown as { default?: object };
      const plugin = pluginModule.default ?? pluginModule;
      if (!plugin.rules || !eslint.ESLint) return null;
      return new LocalAnalyzer(eslint.ESLint, plugin, parserModule.default ?? parserModule, pluginDir(), options);
    } catch {
      return null;
    }
  }

  /** How many of SonarSource's rules run here (the ones that need a type checker are left out). */
  get ruleCount(): number {
    return this.active.length - [...this.broken].filter((check) => this.active.includes(check)).length;
  }

  /** Rules that crashed on this code base and were switched off, so one bad rule does not stop the others. */
  get brokenRules(): readonly string[] {
    return [...this.broken];
  }

  private linter(root: string): Linter {
    const cached = this.linters.get(root);
    if (cached) return cached;
    const rules = Object.fromEntries(this.active.filter((check) => !this.broken.has(check)).map((check) => [`sonarjs/${check}`, "error"]));
    const plugins = { sonarjs: this.plugin };
    const jsx = { ecmaFeatures: { jsx: true } };
    const linter = new this.Linter({
      cwd: root,
      overrideConfigFile: true,
      // Like SonarQube, the analyzer does not let `eslint-disable` comments in the code switch its rules off.
      allowInlineConfig: false,
      ignore: false,
      overrideConfig: [
        { files: ["**/*.js", "**/*.mjs", "**/*.jsx"], plugins, rules, languageOptions: { ecmaVersion: "latest", sourceType: "module", parserOptions: jsx } },
        { files: ["**/*.cjs"], plugins, rules, languageOptions: { ecmaVersion: "latest", sourceType: "commonjs" } },
        { files: ["**/*.ts", "**/*.mts", "**/*.cts"], plugins, rules, languageOptions: { parser: this.tsParser, sourceType: "module" } },
        { files: ["**/*.tsx"], plugins, rules, languageOptions: { parser: this.tsParser, sourceType: "module", parserOptions: jsx } },
      ],
    });
    this.linters.set(root, linter);
    return linter;
  }

  /** Analyzes one file's text as if it were at `path` under `root`. */
  async analyzeText(root: string, path: string, text: string): Promise<FileAnalysis> {
    if (!analyzable(path)) return { path, findings: [], skipped: "it is not JavaScript or TypeScript" };
    for (let tries = 0; tries < 8; tries++) {
      try {
        const [result] = await this.linter(root).lintText(text, { filePath: join(root, path) });
        return this.analysisOf(path, text, result?.messages ?? []);
      } catch (error) {
        const message = errorMessage(error);
        if (!this.setAside(message)) return { path, findings: [], skipped: `the analyzer failed on it: ${message.split("\n")[0]}` };
      }
    }
    return { path, findings: [], skipped: "the analyzer failed on it" };
  }

  /** ESLint's messages for one file as SonarQube would report them. */
  private analysisOf(path: string, text: string, messages: readonly LintMessage[]): FileAnalysis {
    const fatal = messages.find((m) => m.fatal);
    if (fatal) return { path, findings: [], skipped: `it does not parse (line ${fatal.line}: ${fatal.message})` };
    const lines = text.split("\n");
    const findings: Finding[] = [];
    for (const m of messages) {
      const check = m.ruleId?.startsWith("sonarjs/") ? m.ruleId.slice("sonarjs/".length) : null;
      const meta = check ? this.table.get(check) : undefined;
      if (!check || !meta) continue;
      const lineText = (lines[m.line - 1] ?? "").trim();
      // SonarQube ignores every issue on a line that carries a NOSONAR comment.
      if (lineText.includes("NOSONAR")) continue;
      findings.push({ rule: `${languageOf(path)}:${meta.sonarKey}`, sonarKey: meta.sonarKey, check, path, line: m.line, message: m.message, problem: meta.problem, lineText });
    }
    return { path, findings, skipped: null };
  }

  /** Sets aside a rule that crashed the analyzer, so the next try runs without it. False when no rule can be blamed. */
  private setAside(message: string): boolean {
    const crashed = /Rule: "sonarjs\/([\w-]+)"/.exec(message)?.[1];
    if (!crashed || this.broken.has(crashed)) return false;
    this.broken.add(crashed);
    this.linters.clear();
    return true;
  }

  /** Analyzes files as they are on disk under `root`. Missing files are left out. */
  async analyzeFiles(root: string, paths: readonly string[]): Promise<FileAnalysis[]> {
    const out: FileAnalysis[] = [];
    for (const path of paths) {
      const full = join(root, path);
      if (!analyzable(path) || !existsSync(full)) continue;
      out.push(await this.analyzeText(root, path, readFileSync(full, "utf8")));
    }
    return out;
  }

  /** A rule's name and documentation, read from the installed package: the offline stand-in for SonarQube's rule page. */
  ruleInfo(ruleKey: string): RuleInfo | null {
    const sonarKey = ruleKey.split(":").pop() ?? ruleKey;
    const meta = this.bySonarKey.get(sonarKey);
    if (!meta) return null;
    let body = "";
    if (this.dir) {
      const doc = join(this.dir, "docs", `${meta.check}.md`);
      if (existsSync(doc)) {
        const text = readFileSync(doc, "utf8");
        const at = text.indexOf(HEADER_END);
        body = (at >= 0 ? text.slice(at + HEADER_END.length) : "").trim();
      }
    }
    const source = `SonarSource rule ${sonarKey}, read offline from eslint-plugin-sonarjs ${this.version}: ${meta.url}`;
    return { key: ruleKey, name: meta.title, description: (body ? `${body}\n\n${source}` : source).slice(0, 2_000) };
  }

  /** Whether the analyzer runs a SonarQube rule here, so that not finding it means the issue is not there. */
  runs(ruleKey: string): boolean {
    const meta = this.bySonarKey.get(ruleKey.split(":").pop() ?? ruleKey);
    return Boolean(meta && this.active.includes(meta.check) && !this.broken.has(meta.check));
  }

  /** Whether the analyzer knows a SonarQube rule at all (whatever its language prefix). */
  knows(ruleKey: string): boolean {
    return this.bySonarKey.has(ruleKey.split(":").pop() ?? ruleKey);
  }
}

let shared: Promise<LocalAnalyzer | null> | null = null;

/** One analyzer per process: loading ESLint and SonarSource's rules takes most of a second. */
export function sharedAnalyzer(): Promise<LocalAnalyzer | null> {
  shared ??= LocalAnalyzer.load();
  return shared;
}

/** SonarSource's public page for a rule, which needs no SonarQube account: the link for issues found on this machine. */
export function rspecUrl(rule: string): string {
  const [language, key] = rule.includes(":") ? rule.split(":") : ["javascript", rule];
  return `https://sonarsource.github.io/rspec/#/rspec/${key}/${language === "typescript" ? "javascript" : (language ?? "javascript")}`;
}

/** A finding as a SonarQube issue, for nights when SonarQube cannot be reached. Keys stay the same while the code does. */
export function localIssue(finding: Finding, occurrence: number, at: string): SonarIssue {
  const key = createHash("sha1")
    .update([finding.rule, finding.path, messageShape(finding.message), finding.lineText, String(occurrence)].join("|"))
    .digest("hex")
    .slice(0, 12);
  const severity: Severity = finding.problem ? "MAJOR" : "MINOR";
  const type: IssueType = finding.problem ? "BUG" : "CODE_SMELL";
  return { key: `local-${key}`, rule: finding.rule, severity, type, path: finding.path, line: finding.line, message: finding.message, effortMinutes: 5, tags: ["found-offline"], createdAt: at };
}

/** Findings as SonarQube issues, numbering repeats of the same finding so each gets its own key. */
export function localIssues(analyses: readonly FileAnalysis[], at: string): SonarIssue[] {
  const seen = new Map<string, number>();
  const out: SonarIssue[] = [];
  for (const analysis of analyses) {
    for (const finding of analysis.findings) {
      const id = [finding.rule, finding.path, messageShape(finding.message), finding.lineText].join("|");
      const n = (seen.get(id) ?? 0) + 1;
      seen.set(id, n);
      out.push(localIssue(finding, n, at));
    }
  }
  return out;
}

export interface Tracked {
  readonly added: readonly Finding[];
  readonly removed: readonly Finding[];
}

/**
 * Follows findings from one version of a file to the next the way SonarQube follows issues: the same rule and message
 * on the same line text is the same issue, wherever the line moved. What is left over was added or removed.
 */
const group = (f: Finding): string => `${f.sonarKey}|${messageShape(f.message)}`;

export function track(before: readonly Finding[], after: readonly Finding[]): Tracked {
  const left = [...before];
  const added: Finding[] = [];
  const unmatched: Finding[] = [];
  for (const finding of after) {
    const at = left.findIndex((b) => group(b) === group(finding) && b.lineText === finding.lineText);
    if (at >= 0) left.splice(at, 1);
    else unmatched.push(finding);
  }
  for (const finding of unmatched) {
    const at = left.findIndex((b) => group(b) === group(finding));
    if (at >= 0) left.splice(at, 1);
    else added.push(finding);
  }
  return { added, removed: left };
}

/** Which finding before the change is the issue the crew was sent to fix, if the analyzer sees it at all. */
export function findTarget(before: readonly Finding[], target: { rule: string; line: number | null; message: string }): Finding | null {
  const sonarKey = target.rule.split(":").pop() ?? target.rule;
  const same = before.filter((f) => f.sonarKey === sonarKey);
  const shape = messageShape(target.message);
  return (
    same.find((f) => f.line === target.line && messageShape(f.message) === shape) ??
    same.find((f) => f.line === target.line) ??
    same.find((f) => messageShape(f.message) === shape) ??
    null
  );
}

export interface LocalCheck {
  /** Whether the analyzer ran on the change at all. */
  readonly ran: boolean;
  readonly analyzer: string;
  readonly files: number;
  /** The analyzer saw the issue before the change. When it did not, it cannot say whether the fix worked. */
  readonly targetFound: boolean;
  /** The issue is gone after the change: true or false when the analyzer saw it before, null when it did not. */
  readonly targetGone: boolean | null;
  readonly added: readonly FoundIssue[];
  readonly removed: number;
  /** Files that parsed before the change and do not after it. */
  readonly unparsable: readonly string[];
  readonly note: string;
}

const NOT_RUN = (analyzer: string, note: string): LocalCheck => ({
  ran: false,
  analyzer,
  files: 0,
  targetFound: false,
  targetGone: null,
  added: [],
  removed: 0,
  unparsable: [],
  note,
});

interface ChangeInput {
  readonly worktree: string;
  readonly baseSha: string;
  readonly paths: readonly string[];
  readonly target: { rule: string; path: string; line: number | null; message: string } | null;
}

interface Tally {
  readonly added: FoundIssue[];
  readonly skipped: string[];
  readonly unparsable: string[];
  removed: number;
  targetFound: boolean;
  targetGone: boolean | null;
}

/** Reads one changed file as it was at `baseSha` and as it is in the worktree, and adds what changed to the tally. */
async function checkFile(analyzer: LocalAnalyzer, input: ChangeInput, path: string, tally: Tally): Promise<void> {
  const shown = await git(input.worktree, ["show", `${input.baseSha}:${path}`], { allowFail: true, keepChars: 20_000_000 });
  const before = shown.code === 0 ? await analyzer.analyzeText(input.worktree, path, shown.stdout) : { path, findings: [], skipped: null };
  const full = join(input.worktree, path);
  const after = existsSync(full) ? await analyzer.analyzeText(input.worktree, path, readFileSync(full, "utf8")) : { path, findings: [], skipped: null };
  if (after.skipped) {
    if (!before.skipped && after.skipped.startsWith("it does not parse")) tally.unparsable.push(`${path} (${after.skipped.replace("it does not parse ", "")})`);
    else tally.skipped.push(`${path}: ${after.skipped}`);
    return;
  }
  const tracked = track(before.findings, after.findings);
  tally.removed += tracked.removed.length;
  for (const f of tracked.added) tally.added.push({ rule: f.rule, path: f.path, line: f.line, message: f.message });
  if (input.target?.path !== path || before.skipped) return;
  const target = findTarget(before.findings, input.target);
  if (!target) return;
  tally.targetFound = true;
  // Two findings can be alike in all but position (two nested ternaries on one line, say). The one SonarQube meant
  // cannot be told apart, so any of them going counts: SonarQube's gate has the last word either way.
  tally.targetGone = tracked.removed.some((f) => group(f) === group(target));
}

/** The analyzer's verdict in a line. */
function verdictNote(tally: Tally, hasTarget: boolean): string {
  const parts: string[] = [];
  if (tally.targetGone === true) parts.push("the issue is gone");
  else if (tally.targetGone === false) parts.push("the issue is still there");
  else if (hasTarget) parts.push("the analyzer does not see the issue itself, so SonarQube's gate decides whether it is fixed");
  if (tally.unparsable.length) parts.push(`no longer parses: ${tally.unparsable.join("; ")}`);
  parts.push(tally.added.length ? plural(tally.added.length, "new issue") : "no new issues");
  if (tally.removed) parts.push(`${tally.removed} fewer in all`);
  if (tally.skipped.length) parts.push(`not analyzed: ${tally.skipped.join("; ")}`);
  return parts.join("; ");
}

/**
 * The analyzer's verdict on a change: it reads each changed file as it was at `baseSha` and as it is in the worktree,
 * then says whether the target issue is gone and what new issues came in. Nothing here needs the network.
 */
export async function checkChange(analyzer: LocalAnalyzer | null, input: ChangeInput): Promise<LocalCheck> {
  if (!analyzer) return NOT_RUN("none", "SonarSource's analyzer is not installed on this machine.");
  const name = `eslint-plugin-sonarjs ${analyzer.version}`;
  const paths = input.paths.filter(analyzable);
  if (paths.length === 0) return NOT_RUN(name, "No JavaScript or TypeScript file changed.");
  const tally: Tally = { added: [], skipped: [], unparsable: [], removed: 0, targetFound: false, targetGone: null };
  for (const path of paths) await checkFile(analyzer, input, path, tally);
  const { added, removed, unparsable, targetFound, targetGone } = tally;
  return { ran: true, analyzer: name, files: paths.length - tally.skipped.length, targetFound, targetGone, added, removed, unparsable, note: verdictNote(tally, input.target !== null) };
}
