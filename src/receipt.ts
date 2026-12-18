import type { TestRun } from "./inspector.ts";
import { isOrder, orderNumber } from "./orders.ts";
import type { SonarIssue } from "./sonar.ts";
import type { AttemptOutcome, FoundIssue, GateSummary, PrRef } from "./state.ts";
import { formatDuration, plural, spot } from "./util.ts";

export interface ReceiptInput {
  readonly night: string;
  readonly simulated: boolean;
  readonly issue: SonarIssue;
  readonly issueUrl: string;
  readonly ruleName: string;
  readonly attempt: number;
  readonly repairOf: readonly FoundIssue[];
  readonly branch: string;
  readonly baseSha: string;
  readonly tirion: {
    readonly status: string;
    readonly exitCode: number | null;
    readonly outcome: string | null;
    readonly seconds: number;
    readonly sessionId: string | null;
    readonly note: string;
    readonly commandLine: readonly string[];
  };
  readonly inspection: {
    readonly accepted: boolean;
    readonly reasons: readonly string[];
    readonly files: readonly { path: string; added: number; removed: number }[];
    readonly linesChanged: number;
    readonly testsBefore: TestRun;
    readonly testsAfter: TestRun | null;
    /** The scope guard's limits. testFile is the one test file the change may edit: the file a task in a test names. */
    readonly limits: { readonly files: number; readonly lines: number; readonly testFile?: string | null };
    /** SonarSource's analyzer on this machine, when it looked at the change. */
    readonly local?: { readonly analyzer: string; readonly note: string; readonly added: readonly FoundIssue[] } | null;
  };
  readonly explanation: string;
  readonly scribeModel: string;
  readonly commitSha: string | null;
  readonly pr: PrRef | null;
  readonly gate: GateSummary | null;
  readonly newIssues: readonly FoundIssue[];
  readonly verdict: AttemptOutcome["verdict"];
  readonly summary: string;
  readonly diff: string;
}

const VERDICT_LABEL: Record<AttemptOutcome["verdict"], string> = {
  shipped: "✅ shipped: passed SonarQube's quality gate, ready for a person to review",
  "awaiting-gate": "⏳ published, waiting for SonarQube's quality gate",
  held: "📦 held on this machine: the line was down; it goes out when the line is back",
  rejected: "🛑 rejected by the Inspector; nothing was pushed",
  "gate-failed": "❌ SonarQube's quality gate failed",
  error: "⚠️ the crew could not finish this attempt",
};

const tick = (passed: boolean | undefined): string => {
  if (passed === undefined) return "–";
  return passed ? "✅" : "❌";
};
const loc = (i: { path: string; line: number | null }) => `\`${spot(i)}\``;

export function testLine(run: TestRun | null): string {
  if (!run) return "– not run (the change was rejected before the tests)";
  return `${tick(run.passed)} ${run.summary} (\`${run.command}\`, ${formatDuration(run.durationMs)})`;
}

export function prLabel(pr: PrRef | null): string {
  if (!pr) return "none";
  if (pr.local) return `local branch \`${pr.branch}\` (publish mode local)`;
  return pr.url ? `[#${pr.number}](${pr.url})` : `#${pr.number}`;
}

const escapeCell = (text: string) => text.replace(/\|/g, "\\|");

/** The PR-body row that says what the work was: the SonarQube issue (linked, when there is a link), or the Night Order. */
export function issueRow(issue: SonarIssue, url: string | null): string {
  if (isOrder(issue)) return `| Night Order | ${orderNumber(issue)} at \`${spot(issue)}\`: ${escapeCell(issue.message)} |`;
  const link = url ? `[${issue.key}](${url}) ` : "";
  return `| SonarQube issue | ${link}\`${issue.rule}\` at \`${spot(issue)}\` |`;
}

/** The receipt's rows about the work: the SonarQube issue and its rule, or the order in the person's words. */
function workRows(r: ReceiptInput): string[] {
  const { issue } = r;
  if (isOrder(issue)) return [`| Night Order | ${orderNumber(issue)}, written ${issue.createdAt}: ${escapeCell(issue.message)} |`];
  return [
    `| SonarQube issue | [${issue.key}](${r.issueUrl}): ${issue.severity} ${issue.type.replace("_", " ").toLowerCase()}, ${escapeCell(issue.message)} |`,
    `| Rule | \`${issue.rule}\` ${escapeCell(r.ruleName)} |`,
  ];
}

/** The proof that travels with every fix: what was asked, what changed, what was checked, and by whom. */
/** The scope guard's limits as the receipt states them. */
function limitsText(limits: ReceiptInput["inspection"]["limits"]): string {
  const tests = limits.testFile ? `tests only in \`${limits.testFile}\`` : "no tests";
  return `${plural(limits.files, "file")}, ${limits.lines} lines, ${tests}, no protected paths`;
}

export function renderReceipt(r: ReceiptInput): string {
  const { issue, tirion, inspection } = r;
  const out: string[] = [];
  const title = isOrder(issue) ? `Night Order ${orderNumber(issue)}` : `\`${issue.rule}\``;
  out.push(`# Receipt: ${title} in ${loc(issue)} (attempt ${r.attempt})`, "");
  if (r.simulated) out.push("> **Simulated night.** SonarQube and Tirion were stand-ins; this receipt shows the format, not a real fix.", "");
  out.push(
    "| | |",
    "|---|---|",
    `| Verdict | ${VERDICT_LABEL[r.verdict]} |`,
    `| In short | ${r.summary.replace(/\|/g, "\\|")} |`,
    `| Night | ${r.night} |`,
    ...workRows(r),
    `| Branch | \`${r.branch}\` from base \`${r.baseSha.slice(0, 7)}\`${r.commitSha ? `, commit \`${r.commitSha.slice(0, 7)}\`` : ""} |`,
    `| Pull request | ${prLabel(r.pr)} |`,
    "",
  );
  if (r.repairOf.length > 0) {
    out.push("## 0. Why this is a repair", "", "SonarQube found new issues in the previous attempt's pull request:", "");
    for (const found of r.repairOf) out.push(`- \`${found.rule}\` at ${loc(found)}: ${found.message}`);
    out.push("");
  }
  out.push(
    "## 1. Fix (Fixer: Tirion, supervised by Omega)",
    "",
    `- Command: \`${tirion.commandLine.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ")}\``,
    `- Ended: \`${tirion.status}\` (exit ${tirion.exitCode ?? "none"}${tirion.outcome ? `, outcome \`${tirion.outcome}\`` : ""}) after ${formatDuration(tirion.seconds * 1000)}${tirion.sessionId ? `, session \`${tirion.sessionId}\`` : ""}`,
    "",
  );
  if (tirion.note) out.push("Tirion's note:", "", ...tirion.note.split("\n").map((l) => `> ${l}`), "");
  const files = inspection.files.map((f) => `\`${f.path}\` +${f.added} −${f.removed}`).join(", ") || "none";
  out.push(
    "## 2. Inspection (Inspector)",
    "",
    `- Scope: ${files}; ${plural(inspection.linesChanged, "line")} in all (limits: ${limitsText(inspection.limits)})`,
    `- Tests on the base branch: ${testLine(inspection.testsBefore)}`,
    `- Tests with the fix: ${testLine(inspection.testsAfter)}`,
    `- SonarSource's rules on this machine: ${inspection.local ? `${inspection.local.note} (${inspection.local.analyzer}, no network)` : "not run"}`,
    `- Verdict: ${inspection.accepted ? "accepted" : `rejected, because ${inspection.reasons.join("; ")}`}`,
    "",
    `## 3. Explanation (Scribe: ${r.scribeModel})`,
    "",
    r.explanation.trim() || "_No explanation._",
    "",
    "## 4. Publication (Courier)",
    "",
    r.commitSha
      ? `- Commit \`${r.commitSha.slice(0, 7)}\` with \`Night-Shift-*\` trailers on \`${r.branch}\`; ${prLabel(r.pr)}`
      : "- Nothing was committed: the Inspector did not accept the change.",
    "- Night Shift never merges. A person does, after SonarQube's gate passes.",
    "",
    "## 5. SonarQube quality gate",
    "",
  );
  if (!r.gate) out.push("Not checked: nothing was published.", "");
  else {
    out.push(`**${r.gate.state}**: ${r.gate.detail} (checked ${r.gate.checkedAt})`, "");
    const conditions = r.gate.conditions.filter((c) => c.status !== "OK" || c.actual !== null);
    if (conditions.length) {
      out.push("| Metric | Status | Value | Limit |", "|---|---|---|---|");
      for (const c of conditions) out.push(`| ${c.metric} | ${c.status} | ${c.actual ?? "–"} | ${c.comparator ?? ""} ${c.threshold ?? ""} |`);
      out.push("");
    }
    if (r.newIssues.length) {
      out.push("New issues SonarQube found in this change:", "");
      for (const found of r.newIssues) out.push(`- \`${found.rule}\` at ${loc(found)}: ${found.message}`);
      out.push("");
    }
  }
  if (r.diff.trim()) out.push("## Diff", "", "```diff", r.diff.trimEnd(), "```", "");
  return out.join("\n");
}

/** The pull request description: Scribe's explanation, then the receipt in brief. */
export function renderPrBody(r: ReceiptInput, receiptPath: string): string {
  const files = r.inspection.files.map((f) => `\`${f.path}\` (+${f.added} −${f.removed})`).join(", ");
  return [
    r.simulated ? "> **Simulated night.**\n" : "",
    r.explanation.trim(),
    "",
    "### Receipt",
    "",
    "| Check | Result |",
    "|---|---|",
    issueRow(r.issue, r.issueUrl || null),
    `| Fixer | Tirion \`${r.tirion.status}\` in ${formatDuration(r.tirion.seconds * 1000)} |`,
    `| Scope | ${files}: ${r.inspection.linesChanged} line${r.inspection.linesChanged === 1 ? "" : "s"}, within limits |`,
    `| Tests before | ${testLine(r.inspection.testsBefore)} |`,
    `| Tests after | ${testLine(r.inspection.testsAfter)} |`,
    ...(r.inspection.local ? [`| SonarSource rules on this machine | ${r.inspection.local.note} (${r.inspection.local.analyzer}) |`] : []),
    `| SonarQube gate | ${r.gate ? `${r.gate.state}: ${r.gate.detail}` : "waiting for analysis"} |`,
    "",
    `Opened by Night Shift's Courier on the night of ${r.night}, attempt ${r.attempt}. Night Shift never merges: please review.`,
    `Full receipt: \`${receiptPath}\``,
    "",
    `<!-- night-shift issue=${r.issue.key} night=${r.night} attempt=${r.attempt} -->`,
  ]
    .filter((line, i) => line !== "" || i > 0)
    .join("\n");
}
