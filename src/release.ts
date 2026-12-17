import type { NightShiftConfig } from "./config.ts";
import { pushCommit } from "./git.ts";
import type { GitHubClient } from "./github.ts";
import { isNetworkError, type Lineman } from "./lineman.ts";
import type { NightLog } from "./log.ts";
import type { AnalysisTarget, SonarApi } from "./sonar.ts";
import type { AttemptOutcome, NightItem, NightState, PrRef } from "./state.ts";
import type { TrustLedger } from "./trust.ts";
import { errorMessage } from "./util.ts";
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
}

function heldBody(item: NightItem, outcome: AttemptOutcome, night: string): string {
  return [
    outcome.explanation.trim(),
    "",
    "### Receipt",
    "",
    "| Check | Result |",
    "|---|---|",
    `| SonarQube issue | \`${item.issue.rule}\` at \`${item.issue.path}${item.issue.line ? `:${item.issue.line}` : ""}\` |`,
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
 * Sends out what the crew held while the line was down: pushes each commit, opens its pull request, and asks SonarQube's
 * gate once. Anything still pending is left to the patrol. Returns how many items were released.
 */
export async function releaseHeld(night: NightState, deps: ReleaseDeps): Promise<number> {
  const { config, sonar, github, trust, log, save, lineman } = deps;
  const held = night.items.filter((i) => i.status === "held");
  if (held.length === 0) return 0;
  if (lineman && !lineman.up && !(await lineman.probe())) return 0;
  let released = 0;
  for (const item of held) {
    const outcome = item.attempts.at(-1)?.outcome;
    if (!outcome?.commitSha) {
      item.status = "error";
      item.note = "Held while the line was down, but no commit is on record to send out.";
      save();
      continue;
    }
    try {
      let pr = item.pr ?? outcome.pr;
      if (!pr) {
        pr = await publish(item, outcome, night.id, deps);
        if (!pr) {
          item.status = "closed";
          item.note = "A person closed this branch's pull request while the crew held the fix.";
          save();
          continue;
        }
        item.pr = pr;
        log.line("Courier", `Line is back: published ${pr.local ? `local branch ${pr.branch}` : `PR #${pr.number}`} for ${label(item.issue)}.`, "released", { key: item.key });
      }
      if (pr.local && !config.simulated) {
        item.status = "awaiting-gate";
        item.note = `Kept on local branch ${pr.branch} (publish mode local); SonarQube never analyzes a local branch.`;
      } else {
        const target: AnalysisTarget = pr.local ? { kind: "branch", name: pr.branch } : { kind: "pullRequest", id: String(pr.number) };
        const gate = await sonar.gate(target, pr.headSha);
        item.gate = { state: gate.state, detail: gate.detail, conditions: gate.conditions, checkedAt: new Date().toISOString() };
        if (gate.state === "OK" || gate.state === "ERROR") {
          item.status = gate.state === "OK" ? "shipped" : "gate-failed";
          await trust.record({
            rule: item.issue.rule,
            verdict: gate.state === "OK" ? "success" : "failure",
            issueKey: item.key,
            night: night.id,
            attempt: outcome.attempt,
            source: "attempt",
            reason: `gate ${gate.state} once the line was back`,
          });
          if (gate.state === "OK" && github && pr.number !== null && pr.nodeId) {
            const current = await github.get(pr.number);
            if (current.draft && current.nodeId) await github.markReady(current.nodeId);
          }
        } else item.status = "awaiting-gate";
        item.note = `Released once the line was back. SonarQube: ${gate.detail}`;
      }
      item.updatedAt = new Date().toISOString();
      released++;
      log.line("Courier", `${label(item.issue)}: released, now ${item.status}.`, "released", { key: item.key, status: item.status });
      save();
    } catch (error) {
      if (isNetworkError(error)) {
        lineman?.down(errorMessage(error));
        log.line("Courier", `The line dropped again while releasing ${label(item.issue)}; it stays held.`, "held");
        break;
      }
      log.line("Courier", `Could not release ${label(item.issue)}: ${errorMessage(error)}`, "warning");
    }
  }
  return released;
}
