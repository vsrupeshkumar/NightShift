import type { NightShiftConfig } from "./config.ts";
import { pushCommit } from "./git.ts";
import type { GitHubClient } from "./github.ts";
import { isNetworkError, type Lineman } from "./lineman.ts";
import type { NightLog } from "./log.ts";
import type { AnalysisTarget, GateResult, SonarApi } from "./sonar.ts";
import type { AttemptOutcome, FoundIssue, NightItem, NightState, PrRef } from "./state.ts";
import type { TrustLedger } from "./trust.ts";
import { errorMessage, plural, sleep, spot } from "./util.ts";
import { label, prTitle, toPrRef } from "./workflow.ts";

export interface ReleaseDeps {
  readonly config: NightShiftConfig;
  readonly sonar: SonarApi;
  readonly github: GitHubClient | null;
  readonly trust: TrustLedger;
  readonly log: NightLog;
  readonly save: () => void;
  readonly lineman: Lineman | null;
  readonly gitEnv: Record<string, string>;
  /** Wait for SonarQube's verdict on each released fix. Default: while the crew is working; `night-shift sync` waits too. */
  readonly wait?: boolean;
}

function heldBody(item: NightItem, outcome: AttemptOutcome, night: string): string {
  return [
    outcome.explanation.trim(),
    "",
    "### Receipt",
    "",
    "| Check | Result |",
    "|---|---|",
    `| SonarQube issue | \`${item.issue.rule}\` at \`${spot(item.issue)}\` |`,
    `| Tests before | ${outcome.tests.before} |`,
    `| Tests after | ${outcome.tests.after} |`,
    `| Held | the line was down when the fix was ready; published ${new Date().toISOString()} |`,
    "",
    `Opened by Night Shift's Courier for the night of ${night}, attempt ${outcome.attempt}. Night Shift never merges: please review.`,
    `Full receipt: \`${outcome.receipt}\``,
    "",
    `<!-- night-shift issue=${item.key} night=${night} attempt=${outcome.attempt} -->`,
  ].join("\n");
}

/** Pushes a held commit and opens (or finds) its pull request. Null when a person already closed the PR. */
async function publish(item: NightItem, outcome: AttemptOutcome, night: string, deps: ReleaseDeps): Promise<PrRef | null> {
  const { config, github } = deps;
  const sha = outcome.commitSha as string;
  if (config.publish.mode !== "github" || !github) return { branch: item.branch, local: true, number: null, url: null, nodeId: null, headSha: sha };
  await pushCommit(config.repo.path, config.repo.remote, item.branch, sha, deps.gitEnv);
  const existing = await github.findByHead(item.branch);
  if (existing?.state === "closed") return null;
  const pr = existing ?? (await github.create({ title: prTitle(item.issue), body: heldBody(item, outcome, night), head: item.branch, base: config.repo.baseBranch, draft: config.publish.draft }));
  if (!existing) await github.addLabels(pr.number, config.publish.labels).catch(() => undefined);
  return toPrRef(pr, item.branch, sha);
}

/**
 * Asks SonarQube's gate about a released fix. While the crew is still working it waits for a verdict the way the gate
 * step does, so a held fix ends the night the same as it would have with the line up (a failed gate still gets its
 * repair). On patrol it asks once and leaves anything pending to the next round. Network failures are thrown.
 */
async function askGate(target: AnalysisTarget, headSha: string, wait: boolean, deps: ReleaseDeps): Promise<GateResult> {
  const { config, sonar } = deps;
  const deadline = Date.now() + config.publish.gateTimeoutMinutes * 60_000;
  for (;;) {
    const result = await sonar.gate(target, headSha);
    if (!wait || result.state !== "PENDING" || Date.now() >= deadline) return result;
    await sleep(config.publish.gatePollSeconds * 1_000);
  }
}

const where = (pr: PrRef): string => (pr.local ? `branch ${pr.branch}` : `PR #${pr.number}`);

async function newIssuesOn(sonar: SonarApi, target: AnalysisTarget): Promise<FoundIssue[]> {
  const issues = await sonar.openIssues(target, { newCodeOnly: true }).catch(() => []);
  return issues.map((i) => ({ rule: i.rule, path: i.path, line: i.line, message: i.message }));
}

/**
 * The gate failed on new issues after the attempt was recorded: write the verdict into the attempt, so the next brief
 * lists what SonarQube found, and queue the item again for the work loop's repair.
 */
async function queueRepair(night: NightState, item: NightItem, outcome: AttemptOutcome, pr: PrRef, newIssues: FoundIssue[], deps: ReleaseDeps): Promise<void> {
  const last = item.attempts.length - 1;
  const record = item.attempts[last];
  if (record) item.attempts[last] = { ...record, outcome: { ...outcome, verdict: "gate-failed", gate: item.gate, newIssues, pr } };
  await deps.trust.record({ rule: item.issue.rule, verdict: "failure", issueKey: item.key, night: night.id, attempt: outcome.attempt, source: "attempt", reason: "gate ERROR once the line was back" });
  item.status = "queued";
  item.note = `SonarQube's gate failed once the line was back (${plural(newIssues.length, "new issue")}); queued for a repair attempt.`;
  const found = newIssues.map((i) => `${i.rule.split(":").pop()} at ${spot(i)}`).join(", ");
  deps.log.line(
    "Dispatcher",
    `SonarQube found ${plural(newIssues.length, "new issue")} in the released fix for ${label(item.issue)} (${found}); Tirion goes back for repair attempt ${outcome.attempt + 1}.`,
    "repair",
    { key: item.key },
  );
}

/** A judged gate settles the item as on any night: trust learns from it, and a passed PR is marked ready for review. */
async function judge(night: NightState, item: NightItem, outcome: AttemptOutcome, pr: PrRef, state: "OK" | "ERROR", deps: ReleaseDeps): Promise<void> {
  const { github, trust } = deps;
  item.status = state === "OK" ? "shipped" : "gate-failed";
  await trust.record({
    rule: item.issue.rule,
    verdict: state === "OK" ? "success" : "failure",
    issueKey: item.key,
    night: night.id,
    attempt: outcome.attempt,
    source: "attempt",
    reason: `gate ${state} once the line was back`,
  });
  if (state !== "OK" || !github || pr.number === null || !pr.nodeId) return;
  const current = await github.get(pr.number);
  if (current.draft && current.nodeId) await github.markReady(current.nodeId);
}

/** Asks SonarQube's gate about a released fix, and settles the item: shipped, gate-failed, queued for a repair, or pending. */
async function settle(night: NightState, item: NightItem, outcome: AttemptOutcome, pr: PrRef, deps: ReleaseDeps): Promise<void> {
  const { config, sonar, log } = deps;
  if (pr.local && !config.simulated) {
    item.status = "awaiting-gate";
    item.note = `Kept on local branch ${pr.branch} (publish mode local); SonarQube never analyzes a local branch.`;
    return;
  }
  const target: AnalysisTarget = pr.local ? { kind: "branch", name: pr.branch } : { kind: "pullRequest", id: String(pr.number) };
  const wait = deps.wait ?? night.phase === "working";
  if (wait) log.line("Inspector", `Waiting for SonarQube's quality gate on the released ${where(pr)} (up to ${config.publish.gateTimeoutMinutes} min).`, "gate-wait", { key: item.key });
  const gate = await askGate(target, pr.headSha, wait, deps);
  item.gate = { state: gate.state, detail: gate.detail, conditions: gate.conditions, checkedAt: new Date().toISOString() };
  if (gate.state === "ERROR") {
    const newIssues = await newIssuesOn(sonar, target);
    const canRepair = newIssues.length > 0 && outcome.attempt < config.budget.maxAttempts && night.phase === "working";
    if (canRepair) return queueRepair(night, item, outcome, pr, newIssues, deps);
  }
  if (gate.state === "OK" || gate.state === "ERROR") await judge(night, item, outcome, pr, gate.state, deps);
  else item.status = "awaiting-gate";
  item.note = `Released once the line was back. SonarQube: ${gate.detail}`;
}

type Released = "released" | "skipped" | "line-down";

/** Sends out one held fix. "line-down" when the line dropped again on the way: the fix stays held. */
async function releaseOne(night: NightState, item: NightItem, deps: ReleaseDeps): Promise<Released> {
  const { config, log, save } = deps;
  const outcome = item.attempts.at(-1)?.outcome;
  if (!outcome?.commitSha) {
    item.status = "error";
    item.note = "Held while the line was down, but no commit is on record to send out.";
    save();
    return "skipped";
  }
  try {
    let pr = item.pr ?? outcome.pr;
    if (!pr) {
      pr = await publish(item, outcome, night.id, deps);
      if (!pr) {
        item.status = "closed";
        item.note = "A person closed this branch's pull request while the crew held the fix.";
        save();
        return "skipped";
      }
      log.line("Courier", `Line is back: published ${pr.local ? "local " : ""}${where(pr)} for ${label(item.issue)}.`, "released", { key: item.key });
    }
    item.pr = pr;
    await settle(night, item, outcome, pr, deps);
    item.updatedAt = new Date().toISOString();
    const verdict = item.gate && !(pr.local && !config.simulated) ? `SonarQube's gate ${item.gate.state}, ` : "";
    log.line("Courier", `${label(item.issue)}: released; ${verdict}now ${item.status}.`, "released", { key: item.key, status: item.status });
    save();
    return "released";
  } catch (error) {
    if (isNetworkError(error)) {
      deps.lineman?.down(errorMessage(error));
      log.line("Courier", `The line dropped again while releasing ${label(item.issue)}; it stays held.`, "held");
      return "line-down";
    }
    log.line("Courier", `Could not release ${label(item.issue)}: ${errorMessage(error)}`, "warning");
    return "skipped";
  }
}

/**
 * Sends out what the crew held while the line was down: pushes each commit, opens its pull request, and asks SonarQube's
 * gate (waiting for it while the crew is working, once on patrol). Returns how many items were released.
 */
export async function releaseHeld(night: NightState, deps: ReleaseDeps): Promise<number> {
  const held = night.items.filter((i) => i.status === "held");
  if (held.length === 0) return 0;
  if (deps.lineman && !deps.lineman.up && !(await deps.lineman.probe())) return 0;
  let released = 0;
  for (const item of held) {
    const result = await releaseOne(night, item, deps);
    if (result === "line-down") break;
    if (result === "released") released++;
  }
  return released;
}
