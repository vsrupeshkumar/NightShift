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
  readonly considered: number;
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
}

/**
 * The Dispatcher's plan: a deterministic pick of issues within the night's risk budget. The same inputs always give the
 * same plan, and every issue left out carries the reason, for the morning report.
 */
export function plan(input: PlanInput): Plan {
  const { rules, guard, budget } = input.config;
  const skipped: SkippedIssue[] = [];
  const candidates: PlannedIssue[] = [];
  const skip = (issue: SonarIssue, code: SkipCode, reason: string) => skipped.push({ issue, code, reason });

  for (const issue of input.issues) {
    const trust = input.trust.get(issue.rule);
    if (!rules.types.includes(issue.type)) skip(issue, "type", `${issue.type.toLowerCase().replace("_", " ")}s are not on tonight's list`);
    else if (!rules.severities.includes(issue.severity)) skip(issue, "severity", `${issue.severity.toLowerCase()} issues are left to people`);
    else if (rules.deny.includes(issue.rule)) skip(issue, "rule-denied", `rule ${issue.rule} is on the deny list`);
    else if (rules.allow.length > 0 && !rules.allow.includes(issue.rule)) skip(issue, "rule-not-allowed", `rule ${issue.rule} is not on the allow list`);
    else if (!matchesAny(issue.path, rules.include) || matchesAny(issue.path, rules.exclude)) skip(issue, "path-excluded", `${issue.path} is outside the paths the crew may touch`);
    else if (matchesAny(issue.path, guard.protectedPaths)) skip(issue, "path-protected", `${issue.path} is a protected path`);
    else if (!input.fileExists(issue.path)) skip(issue, "missing-file", `${issue.path} is not in the base branch`);
    else if (trust?.benched)
      skip(issue, "benched", `rule benched: trust ${trust.mean.toFixed(2)} after ${trust.judged} judged attempts (${trust.successes} good, ${trust.failures} bad)`);
    else if (input.handledBefore?.has(issue.key)) skip(issue, "done-before", "already handled on an earlier night");
    else {
      const risk = riskPoints(issue);
      const mean = trust?.mean ?? 0.5;
      candidates.push({ issue, risk, trust: mean, score: (mean * SEVERITY_VALUE[issue.severity]) / risk });
    }
  }

  candidates.sort((a, b) => b.score - a.score || a.risk - b.risk || a.issue.key.localeCompare(b.issue.key));
  const picked: PlannedIssue[] = [];
  const perFile = new Map<string, number>();
  let used = 0;
  for (const candidate of candidates) {
    const { issue } = candidate;
    const inFile = perFile.get(issue.path) ?? 0;
    if (picked.length >= budget.maxFixes) skip(issue, "max-fixes", `tonight's limit of ${budget.maxFixes} fixes is reached`);
    else if (inFile >= budget.maxPerFile) skip(issue, "per-file", `another fix in ${issue.path} comes first (at most ${budget.maxPerFile} per file a night, so PRs do not conflict)`);
    else if (used + candidate.risk > budget.riskPoints) skip(issue, "budget", `costs ${candidate.risk} risk points; ${budget.riskPoints - used} of ${budget.riskPoints} left`);
    else {
      picked.push(candidate);
      perFile.set(issue.path, inFile + 1);
      used += candidate.risk;
    }
  }
  return { picked, skipped, budget: { total: budget.riskPoints, used }, considered: input.issues.length };
}

/** Effort points from SonarQube's estimate: up to 5 minutes is 1, up to 15 is 2, up to an hour is 3, more is 5. */
function effortPoints(minutes: number): number {
  if (minutes <= 5) return 1;
  if (minutes <= 15) return 2;
  if (minutes <= 60) return 3;
  return 5;
}
