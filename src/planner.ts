import type { NightShiftConfig, Severity } from "./config.ts";
import type { SonarIssue } from "./sonar.ts";
import type { RuleTrust } from "./trust.ts";
import { matchesAny } from "./util.ts";

export type SkipCode =
  | "type"
  | "severity"
  | "rule-denied"
  | "rule-not-allowed"
  | "path-excluded"
  | "path-protected"
  | "missing-file"
  | "benched"
  | "done-before"
  | "per-file"
  | "budget"
  | "max-fixes";

export interface PlannedIssue {
  readonly issue: SonarIssue;
  readonly risk: number;
  readonly trust: number;
  readonly score: number;
}

export interface SkippedIssue {
  readonly issue: SonarIssue;
  readonly code: SkipCode;
  readonly reason: string;
}

export interface Plan {
  readonly picked: readonly PlannedIssue[];
  readonly skipped: readonly SkippedIssue[];
  readonly budget: { readonly total: number; readonly used: number };
  /** SonarQube issues considered. */
  readonly considered: number;
  /** Night Orders considered. */
  readonly orders: number;
}

const SEVERITY_RISK: Record<Severity, number> = { INFO: 1, MINOR: 1, MAJOR: 2, CRITICAL: 3, BLOCKER: 5 };
const SEVERITY_VALUE: Record<Severity, number> = { INFO: 1, MINOR: 2, MAJOR: 3, CRITICAL: 4, BLOCKER: 5 };

/** Risk points: how much of the night's budget an issue costs. Severe and effortful issues cost more. */
export function riskPoints(issue: SonarIssue): number {
  const effort = effortPoints(issue.effortMinutes);
  return SEVERITY_RISK[issue.severity] + effort;
}

export interface PlanInput {
  readonly issues: readonly SonarIssue[];
  readonly config: Pick<NightShiftConfig, "rules" | "guard" | "budget">;
  readonly trust: ReadonlyMap<string, RuleTrust>;
  readonly fileExists: (path: string) => boolean;
  /** Issue keys the crew already handled on an earlier night and that are still open (a PR may be waiting). */
  readonly handledBefore?: ReadonlySet<string>;
  /**
   * Night Orders, oldest first. A person asked for them, so they come before any SonarQube issue and are not held to
   * the rule filters or to trust; they still keep to the paths the crew may touch, the per-file limit and the budget.
   */
  readonly orders?: readonly SonarIssue[];
}

interface Skip {
  readonly code: SkipCode;
  readonly reason: string;
}

/** Why the night's rule filters leave an issue out, or null. */
function ruleSkip(issue: SonarIssue, rules: NightShiftConfig["rules"]): Skip | null {
  if (!rules.types.includes(issue.type)) return { code: "type", reason: `${issue.type.toLowerCase().replace("_", " ")}s are not on tonight's list` };
  if (!rules.severities.includes(issue.severity)) return { code: "severity", reason: `${issue.severity.toLowerCase()} issues are left to people` };
  if (rules.deny.includes(issue.rule)) return { code: "rule-denied", reason: `rule ${issue.rule} is on the deny list` };
  if (rules.allow.length > 0 && !rules.allow.includes(issue.rule)) return { code: "rule-not-allowed", reason: `rule ${issue.rule} is not on the allow list` };
  return null;
}

/** Why the crew may not touch the file, or null. Orders and issues alike. */
function pathSkip(issue: SonarIssue, input: PlanInput): Skip | null {
  const { rules, guard } = input.config;
  if (!matchesAny(issue.path, rules.include) || matchesAny(issue.path, rules.exclude)) return { code: "path-excluded", reason: `${issue.path} is outside the paths the crew may touch` };
  if (matchesAny(issue.path, guard.protectedPaths)) return { code: "path-protected", reason: `${issue.path} is a protected path` };
  if (!input.fileExists(issue.path)) return { code: "missing-file", reason: `${issue.path} is not in the base branch` };
  return null;
}

/** Why the crew's own record leaves an issue out: its rule is benched, or an earlier night already handled it. */
function historySkip(issue: SonarIssue, input: PlanInput): Skip | null {
  const trust = input.trust.get(issue.rule);
  if (trust?.benched) return { code: "benched", reason: `rule benched: trust ${trust.mean.toFixed(2)} after ${trust.judged} judged attempts (${trust.successes} good, ${trust.failures} bad)` };
  if (input.handledBefore?.has(issue.key)) return { code: "done-before", reason: "already handled on an earlier night" };
  return null;
}

/**
 * The Dispatcher's plan: a deterministic pick of Night Orders, then issues, within the night's risk budget. The same
 * inputs always give the same plan, and everything left out carries the reason, for the morning report.
 */
export function plan(input: PlanInput): Plan {
  const { budget } = input.config;
  const skipped: SkippedIssue[] = [];
  const orders: PlannedIssue[] = [];
  const candidates: PlannedIssue[] = [];

  for (const order of input.orders ?? []) {
    const skip = pathSkip(order, input);
    if (skip) skipped.push({ issue: order, ...skip });
    else orders.push({ issue: order, risk: riskPoints(order), trust: 0.5, score: 0 });
  }
  for (const issue of input.issues) {
    const skip = ruleSkip(issue, input.config.rules) ?? pathSkip(issue, input) ?? historySkip(issue, input);
    if (skip) {
      skipped.push({ issue, ...skip });
      continue;
    }
    const risk = riskPoints(issue);
    const mean = input.trust.get(issue.rule)?.mean ?? 0.5;
    candidates.push({ issue, risk, trust: mean, score: (mean * SEVERITY_VALUE[issue.severity]) / risk });
  }

  candidates.sort((a, b) => b.score - a.score || a.risk - b.risk || a.issue.key.localeCompare(b.issue.key));
  const picked: PlannedIssue[] = [];
  const perFile = new Map<string, number>();
  let used = 0;
  for (const candidate of [...orders, ...candidates]) {
    const { issue } = candidate;
    const inFile = perFile.get(issue.path) ?? 0;
    if (picked.length >= budget.maxFixes) skipped.push({ issue, code: "max-fixes", reason: `tonight's limit of ${budget.maxFixes} fixes is reached` });
    else if (inFile >= budget.maxPerFile)
      skipped.push({ issue, code: "per-file", reason: `another fix in ${issue.path} comes first (at most ${budget.maxPerFile} per file a night, so PRs do not conflict)` });
    else if (used + candidate.risk > budget.riskPoints) skipped.push({ issue, code: "budget", reason: `costs ${candidate.risk} risk points; ${budget.riskPoints - used} of ${budget.riskPoints} left` });
    else {
      picked.push(candidate);
      perFile.set(issue.path, inFile + 1);
      used += candidate.risk;
    }
  }
  return { picked, skipped, budget: { total: budget.riskPoints, used }, considered: input.issues.length, orders: input.orders?.length ?? 0 };
}

/** Effort points from SonarQube's estimate: up to 5 minutes is 1, up to 15 is 2, up to an hour is 3, more is 5. */
function effortPoints(minutes: number): number {
  if (minutes <= 5) return 1;
  if (minutes <= 15) return 2;
  if (minutes <= 60) return 3;
  return 5;
}
