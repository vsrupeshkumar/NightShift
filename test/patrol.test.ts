import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { defaultConfig } from "../src/config.ts";
import { GitHubClient } from "../src/github.ts";
import { patrolOnce } from "../src/night.ts";
import type { GateResult, IssueState, SonarApi } from "../src/sonar.ts";
import type { ItemStatus, NightItem, NightState, PrRef } from "../src/state.ts";
import { TrustLedger } from "../src/trust.ts";
import { fakeServer, json, quietLog, tempDir } from "./helpers.ts";

function item(key: string, status: ItemStatus, pr: PrRef | null): NightItem {
  return {
    key,
    issue: { key, rule: `javascript:${key}`, severity: "MINOR", type: "CODE_SMELL", path: "src/a.js", line: 1, message: "m", effortMinutes: 5, tags: [], createdAt: "2026-12-01T00:00:00Z" },
    risk: 1,
    trust: 0.5,
    branch: `night-shift/${key}`,
    status,
    attempts: [{ n: 1, runId: `night/${key}/a1`, startedAt: "2026-12-16T01:00:00Z", finishedAt: "2026-12-16T01:05:00Z" } as NightItem["attempts"][number]],
    pr,
    gate: null,
    note: "",
    updatedAt: "2026-12-16T01:05:00Z",
  };
}

const githubPr = (n: number): PrRef => ({ branch: `night-shift/pr${n}`, local: false, number: n, url: `https://github.example/acme/patient/pull/${n}`, nodeId: `PR_${n}`, headSha: "a".repeat(40) });
const localPr: PrRef = { branch: "night-shift/local", local: true, number: null, url: null, nodeId: null, headSha: "b".repeat(40) };

function night(items: NightItem[]): NightState {
  return {
    version: 1,
    id: "2026-12-16",
    startedAt: "2026-12-16T00:00:00Z",
    endAt: new Date(Date.now() + 3_600_000).toISOString(),
    phase: "patrol",
    simulated: true,
    settings: { projectKey: "patient", sonarUrl: "http://sonar.invalid", baseBranch: "main", publishMode: "github", github: "acme/patient", model: "offline", tirion: "tirion", riskPoints: 20, maxFixes: 8, maxAttempts: 2, testCommand: "npm test" },
    base: null,
    plan: null,
    items,
    processes: [],
    notes: [],
    patrols: 0,
    lastPatrolAt: null,
    delivered: null,
    finishedAt: null,
  } as NightState;
}

/** SonarQube as the patrol sees it: one answer per gate target, and the issues' states on main. */
function sonar(gates: Record<string, GateResult["state"]>, states: Record<string, IssueState>): SonarApi {
  const api: Pick<SonarApi, "gate" | "issueStates"> = {
    gate: async (target) => {
      const name = target.kind === "branch" ? target.name : target.kind === "pullRequest" ? target.id : "main";
      const state = gates[name] ?? "PENDING";
      return { state, analyzedSha: null, analyzedAt: null, conditions: [], detail: state === "OK" ? "Quality gate passed." : `state ${state}` };
    },
    issueStates: async (keys) => new Map(keys.filter((k) => states[k]).map((k) => [k, states[k] as IssueState])),
  };
  return api as SonarApi;
}

describe("the overnight patrol", () => {
  test("picks up late gates, notices what people did with PRs, and confirms merged fixes on main", async () => {
    const dir = tempDir("nightshift-patrol-");
    const prs: Record<number, { state: string; merged_at: string | null; draft: boolean }> = {
      1: { state: "open", merged_at: null, draft: true },
      2: { state: "closed", merged_at: null, draft: true },
      3: { state: "closed", merged_at: "2026-12-16T05:00:00Z", draft: false },
      4: { state: "closed", merged_at: "2026-12-16T05:10:00Z", draft: false },
    };
    const readied: string[] = [];
    const github = await fakeServer((req, res) => {
      if (req.path === "/graphql") {
        readied.push((JSON.parse(req.body) as { variables: { id: string } }).variables.id);
        return json(res, 200, { data: {} });
      }
      const n = Number(/\/pulls\/(\d+)$/.exec(req.path)?.[1]);
      const pr = prs[n];
      if (!pr) return json(res, 404, { message: "Not Found" });
      return json(res, 200, { number: n, node_id: `PR_${n}`, html_url: "", head: { sha: "a".repeat(40), ref: `night-shift/pr${n}` }, ...pr });
    });
    try {
      const state = night([
        item("LATE_OK", "awaiting-gate", githubPr(1)),
        item("LATE_LOCAL", "awaiting-gate", localPr),
        item("CLOSED", "shipped", githubPr(2)),
        item("MERGED_FIXED", "shipped", githubPr(3)),
        item("MERGED_OPEN", "shipped", githubPr(4)),
        item("REJECTED", "rejected", null),
      ]);
      const trust = new TrustLedger(join(dir, "trust"));
      const log = quietLog(dir);
      let saves = 0;
      await patrolOnce(state, {
        // A simulated night: its SonarQube analyzes local branches too, so the patrol re-checks LATE_LOCAL's gate.
        config: { ...defaultConfig(), simulated: true },
        sonar: sonar({ "1": "OK", "night-shift/local": "ERROR" }, { MERGED_FIXED: { status: "CLOSED", resolution: "FIXED" }, MERGED_OPEN: { status: "OPEN", resolution: null } }),
        github: new GitHubClient({ repo: "acme/patient", token: "t", apiUrl: github.url }),
        trust,
        log,
        save: () => saves++,
      });

      const status = Object.fromEntries(state.items.map((i) => [i.key, i.status]));
      assert.deepEqual(status, {
        LATE_OK: "shipped",
        LATE_LOCAL: "gate-failed",
        CLOSED: "closed",
        MERGED_FIXED: "confirmed",
        MERGED_OPEN: "merged",
        REJECTED: "rejected",
      });
      assert.deepEqual(readied, ["PR_1"], "only the PR whose late gate passed was marked ready");
      const verdicts = (await trust.events()).map((e) => `${e.rule.split(":").pop()} ${e.verdict} ${e.source}`).sort();
      assert.deepEqual(verdicts, ["CLOSED failure patrol", "LATE_LOCAL failure attempt", "LATE_OK success attempt"]);
      assert.equal(state.patrols, 1);
      assert.ok(saves >= 1);
      const logged = readFileSync(join(dir, "night-shift.log"), "utf8");
      assert.match(logged, /Patrol 1: .*SonarQube's gate came back OK.*PR #2 was closed without merging.*PR #3 was merged by a person.*SonarQube confirms MERGED_FIXED fixed on main/);
    } finally {
      await github.close();
    }
  });

  test("a SonarQube or GitHub outage is logged and the patrol carries on", async () => {
    const dir = tempDir("nightshift-patrol-");
    const state = night([item("LATE", "awaiting-gate", localPr), item("MERGED", "merged", githubPr(9))]);
    const failing = {
      gate: async () => {
        throw new Error("SonarQube is down");
      },
      issueStates: async () => {
        throw new Error("SonarQube is still down");
      },
    } as unknown as SonarApi;
    const config = { ...defaultConfig(), simulated: true };
    await patrolOnce(state, { config, sonar: failing, github: null, trust: new TrustLedger(join(dir, "trust")), log: quietLog(dir), save: () => undefined });
    assert.deepEqual(state.items.map((i) => i.status), ["awaiting-gate", "merged"]);
    const logged = readFileSync(join(dir, "night-shift.log"), "utf8");
    assert.match(logged, /Patrol could not check .*SonarQube is down/);
    assert.match(logged, /Patrol could not ask SonarQube about merged fixes: SonarQube is still down/);
    assert.match(logged, /Patrol 1: nothing new/);
  });

  test("a real night does not wait on a local branch, which SonarQube never sees", async () => {
    const dir = tempDir("nightshift-patrol-");
    const state = night([item("LOCAL", "awaiting-gate", localPr)]);
    let asked = 0;
    const counting = { gate: async () => (asked++, { state: "OK" }), issueStates: async () => new Map() } as unknown as SonarApi;
    await patrolOnce(state, { config: defaultConfig(), sonar: counting, github: null, trust: new TrustLedger(join(dir, "trust")), log: quietLog(dir), save: () => undefined });
    assert.equal(asked, 0);
    assert.equal(state.items[0]?.status, "awaiting-gate");
  });
});
