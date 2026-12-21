import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, mock, test } from "node:test";
import { defaultConfig, readSecrets, type NightShiftConfig } from "../src/config.ts";
import { prepareDemo, type PreparedDemo } from "../src/demo/demo.ts";
import { git } from "../src/git.ts";
import type { GitHubClient, PullRequestInfo } from "../src/github.ts";
import { Lineman } from "../src/lineman.ts";
import { runNight, type NightResult } from "../src/night.ts";
import { releaseHeld, type ReleaseDeps } from "../src/release.ts";
import { SonarClient, SonarError, type GateResult, type SonarApi, type SonarIssue } from "../src/sonar.ts";
import { loadNight, nightPaths, readEffects, effectStats, type NightItem, type NightState, type Outage, type Phase } from "../src/state.ts";
import { syncNight, type SyncResult } from "../src/sync.ts";
import { TrustLedger } from "../src/trust.ts";
import { readJsonLines } from "../src/util.ts";
import type { CrewHooks } from "../src/workflow.ts";
import { crewEnv, IDENTITY, makeRepo, quietLog, tempDir, writeFiles } from "./helpers.ts";

const ISSUE: SonarIssue = {
  key: "AZheld01",
  rule: "javascript:S1126",
  severity: "MINOR",
  type: "CODE_SMELL",
  path: "src/discounts.js",
  line: 2,
  message: "Replace this if-then-else flow by a single return statement.",
  effortMinutes: 5,
  tags: [],
  createdAt: "2026-12-01T00:00:00Z",
};

const SHA = "c".repeat(40);

const BRANCH = "night-shift/2026-12-17/S1126-AZheld01";

/**
 * A night with one fix the crew made, checked and committed while the line was down. By default the fix is already on
 * its local branch; `published: false` is a fix whose push never happened, and `sha: null` one with no commit on record.
 */
function heldNight(phase: Phase, over: { sha?: string | null; published?: boolean } = {}): NightState {
  const sha = over.sha === undefined ? SHA : over.sha;
  const pr = over.published === false || sha === null ? null : { branch: BRANCH, local: true, number: null, url: null, nodeId: null, headSha: sha };
  const item: NightItem = {
    key: ISSUE.key,
    issue: ISSUE,
    risk: 2,
    trust: 0.5,
    branch: BRANCH,
    status: "held",
    attempts: [
      {
        n: 1,
        runId: `2026-12-17/${ISSUE.key}/a1`,
        startedAt: "2026-12-17T01:00:00.000Z",
        finishedAt: "2026-12-17T01:05:00.000Z",
        resumes: 0,
        outcome: {
          issueKey: ISSUE.key,
          attempt: 1,
          runId: `2026-12-17/${ISSUE.key}/a1`,
          verdict: "held",
          summary: "held",
          reasons: [],
          files: [{ path: ISSUE.path, added: 1, removed: 5 }],
          tirion: { status: "completed", outcome: "completed", seconds: 2 },
          tests: { before: "8 passed, 0 failed", after: "8 passed, 0 failed" },
          commitSha: sha,
          pr,
          gate: null,
          newIssues: [],
          receipt: "runs/2026-12-17/receipts/AZheld01-a1.md",
          explanation: "Returns the condition directly.",
          finishedAt: "2026-12-17T01:05:00.000Z",
        },
      },
    ],
    pr: null,
    gate: null,
    note: "held",
    updatedAt: "2026-12-17T01:05:00.000Z",
  };
  return {
    version: 1,
    id: "2026-12-17",
    startedAt: "2026-12-17T00:00:00.000Z",
    endAt: "2099-01-01T00:00:00.000Z",
    phase,
    simulated: true,
    settings: {
      projectKey: "patient",
      sonarUrl: "http://127.0.0.1:9",
      baseBranch: "main",
      publishMode: "local",
      github: null,
      model: "offline",
      tirion: "stand-in",
      riskPoints: 20,
      maxFixes: 8,
      maxAttempts: 2,
      testCommand: "node --test",
    },
    base: null,
    plan: null,
    items: [item],
    processes: [],
    notes: [],
    patrols: 0,
    lastPatrolAt: null,
    delivered: null,
    finishedAt: null,
    outages: [],
  };
}

/** A SonarQube whose gate answers from a script: each call takes the next answer, the last one repeats. */
function scriptedSonar(answers: (GateResult | "unreachable")[], newIssues: SonarIssue[] = []): SonarApi & { gateCalls: number } {
  const api = {
    gateCalls: 0,
    async gate(): Promise<GateResult> {
      const answer = answers[Math.min(api.gateCalls, answers.length - 1)] as GateResult | "unreachable";
      api.gateCalls++;
      if (answer === "unreachable") throw new SonarError("SonarQube did not answer /api/qualitygates/project_status: fetch failed", null);
      return answer;
    },
    async openIssues() {
      return newIssues;
    },
    async rule(key: string) {
      return { key, name: key, description: "" };
    },
    async issueStates() {
      return new Map();
    },
    async checkAccess() {
      return { ok: true, detail: "" };
    },
    issueUrl: (key: string) => `https://sonar.example/issues?open=${key}`,
  };
  return api;
}

const gate = (state: GateResult["state"]): GateResult => ({ state, analyzedSha: SHA, analyzedAt: null, conditions: [], detail: state === "OK" ? "Quality gate passed." : `Quality gate ${state}.` });

function deps(sonar: SonarApi, over: Partial<ReleaseDeps> = {}): ReleaseDeps & { dir: string } {
  const dir = tempDir("nightshift-release-");
  const base = defaultConfig();
  const config: NightShiftConfig = { ...base, simulated: true, publish: { ...base.publish, gatePollSeconds: 0.02, gateTimeoutMinutes: 1 } };
  return { dir, config, sonar, github: null, trust: new TrustLedger(join(dir, "trust.json")), log: quietLog(dir), save: () => undefined, lineman: null, gitEnv: {}, ...over };
}

/** GitHub as the Courier uses it to send out a held fix. Every call is recorded. */
function fakeGitHub(existing: PullRequestInfo | null) {
  const calls: string[] = [];
  let created: { title: string; body: string; head: string; base: string; draft: boolean } | null = null;
  const pr = (head: string): PullRequestInfo => ({ number: 12, url: "https://github.example/acme/patient/pull/12", nodeId: "PR_12", state: "open", merged: false, mergedAt: null, draft: true, headSha: "", headRef: head });
  const client = {
    async findByHead(branch: string) {
      calls.push(`findByHead ${branch}`);
      return existing;
    },
    async create(input: { title: string; body: string; head: string; base: string; draft: boolean }) {
      calls.push("create");
      created = input;
      return pr(input.head);
    },
    async addLabels(number: number, labels: readonly string[]) {
      calls.push(`addLabels ${number} ${labels.join(",")}`);
    },
    async get(number: number) {
      calls.push(`get ${number}`);
      return pr(BRANCH);
    },
    async markReady(nodeId: string) {
      calls.push(`markReady ${nodeId}`);
    },
  };
  return { client: client as unknown as GitHubClient, calls, created: () => created };
}

/** A repository with the held fix committed on its branch, and an empty bare remote named origin. */
async function fixOnBranch(): Promise<{ repo: string; remote: string; sha: string }> {
  const { dir: repo } = await makeRepo({ "src/discounts.js": "export function isMember(c) {\n  if (c.member) {\n    return true;\n  } else {\n    return false;\n  }\n}\n" });
  await git(repo, ["checkout", "--quiet", "-b", BRANCH]);
  writeFiles(repo, { "src/discounts.js": "export function isMember(c) {\n  return Boolean(c.member);\n}\n" });
  await git(repo, [...IDENTITY, "commit", "--quiet", "-am", "Return the condition directly"]);
  const sha = (await git(repo, ["rev-parse", "HEAD"])).stdout.trim();
  await git(repo, ["checkout", "--quiet", "main"]);
  const remote = join(tempDir("nightshift-remote-"), "remote.git");
  await git(repo, ["init", "--quiet", "--bare", "--initial-branch=main", remote]);
  await git(repo, ["remote", "add", "origin", remote]);
  return { repo, remote, sha };
}

function githubConfig(repo: string): NightShiftConfig {
  const base = defaultConfig();
  return {
    ...base,
    simulated: false,
    repo: { ...base.repo, path: repo, remote: "origin", github: "acme/patient" },
    publish: { ...base.publish, mode: "github", draft: true, labels: ["night-shift"], gatePollSeconds: 0.02, gateTimeoutMinutes: 1 },
  };
}

describe("releasing what the crew held", () => {
  test("a held fix goes out once the line is back, and SonarQube's verdict settles it", async () => {
    const night = heldNight("working");
    const sonar = scriptedSonar([gate("PENDING"), gate("PENDING"), gate("OK")]);
    const d = deps(sonar);
    assert.equal(await releaseHeld(night, d), 1);
    const [item] = night.items as [NightItem];
    assert.equal(item.status, "shipped");
    assert.equal(item.pr?.branch, "night-shift/2026-12-17/S1126-AZheld01");
    assert.equal(item.gate?.state, "OK");
    assert.equal(sonar.gateCalls, 3, "while the crew works, the release waits for the gate the way the gate step does");
    const trust = await d.trust.events();
    assert.deepEqual(
      trust.map((e) => [e.rule, e.verdict]),
      [["javascript:S1126", "success"]],
    );
    const events = readJsonLines<{ kind: string; message: string }>(join(d.dir, "events.jsonl"));
    assert.ok(events.some((e) => e.kind === "released" && /released; SonarQube's gate OK, now shipped/.test(e.message)));
  });

  test("on patrol the gate is asked once and a pending verdict is left for the next round", async () => {
    const night = heldNight("patrol");
    const sonar = scriptedSonar([gate("PENDING")]);
    assert.equal(await releaseHeld(night, deps(sonar)), 1);
    assert.equal(night.items[0]?.status, "awaiting-gate");
    assert.equal(sonar.gateCalls, 1);
  });

  test("while the line is still down nothing goes out, and the fix stays held", async () => {
    const night = heldNight("working");
    const outages: Outage[] = [];
    const lineman = new Lineman({ probes: ["http://127.0.0.1:9/api/server/version"], timeoutMs: 500, outages, say: () => undefined });
    lineman.down("SonarQube did not answer: fetch failed");
    const sonar = scriptedSonar([gate("OK")]);
    assert.equal(await releaseHeld(night, deps(sonar, { lineman })), 0);
    assert.equal(night.items[0]?.status, "held");
    assert.equal(sonar.gateCalls, 0, "the probe found the line down, so SonarQube was not asked");
  });

  test("a line that drops again mid-release leaves the fix held and the outage open", async () => {
    const night = heldNight("working");
    const outages: Outage[] = [];
    const lineman = new Lineman({ probes: [], timeoutMs: 500, outages, say: () => undefined });
    assert.equal(await releaseHeld(night, deps(scriptedSonar(["unreachable"]), { lineman })), 0);
    assert.equal(night.items[0]?.status, "held");
    assert.equal(night.items[0]?.pr?.branch, "night-shift/2026-12-17/S1126-AZheld01", "the publish that did happen is kept");
    assert.equal(outages.length, 1);
    assert.equal(outages[0]?.to, null);
  });

  test("a released fix that fails the gate goes back to Tirion while the crew works, with SonarQube's findings", async () => {
    const night = heldNight("working");
    const found = { ...ISSUE, key: "AZnew01", rule: "javascript:S3504", message: "Unexpected var, use let or const instead." };
    const d = deps(scriptedSonar([gate("ERROR")], [found]));
    await releaseHeld(night, d);
    const [item] = night.items as [NightItem];
    assert.equal(item.status, "queued", "the work loop picks it up again for a repair attempt");
    const outcome = item.attempts[0]?.outcome;
    assert.equal(outcome?.verdict, "gate-failed");
    assert.deepEqual(outcome?.newIssues, [{ rule: "javascript:S3504", path: "src/discounts.js", line: 2, message: "Unexpected var, use let or const instead." }]);
    assert.equal(outcome?.gate?.state, "ERROR");
    assert.deepEqual(
      (await d.trust.events()).map((e) => e.verdict),
      ["failure"],
    );
    const events = readJsonLines<{ kind: string; message: string }>(join(d.dir, "events.jsonl"));
    assert.ok(events.some((e) => e.kind === "repair" && /Tirion goes back for repair attempt 2/.test(e.message)));
  });

  test("in publish mode github a held fix is pushed, its draft PR opened, and marked ready once SonarQube passes it", async () => {
    const { repo, remote, sha } = await fixOnBranch();
    const github = fakeGitHub(null);
    const night = heldNight("working", { sha, published: false });
    const d = deps(scriptedSonar([gate("OK")]), { github: github.client, config: githubConfig(repo) });
    assert.equal(await releaseHeld(night, d), 1);
    const [item] = night.items as [NightItem];
    assert.equal(item.status, "shipped");
    assert.deepEqual(item.pr, { branch: BRANCH, local: false, number: 12, url: "https://github.example/acme/patient/pull/12", nodeId: "PR_12", headSha: sha });
    assert.equal((await git(remote, ["rev-parse", `refs/heads/${BRANCH}`])).stdout.trim(), sha, "the remote holds the held commit");
    assert.deepEqual(github.calls, [`findByHead ${BRANCH}`, "create", "addLabels 12 night-shift", "get 12", "markReady PR_12"]);
    const created = github.created();
    assert.equal(created?.draft, true);
    assert.equal(created?.base, "main");
    assert.match(created?.body ?? "", /\| SonarQube issue \| `javascript:S1126` at `src\/discounts\.js:2` \|/);
    assert.match(created?.body ?? "", /\| Held \| the line was down when the fix was ready; published /);
    assert.match(created?.body ?? "", /<!-- night-shift issue=AZheld01 night=2026-12-17 attempt=1 -->/);
  });

  test("a PR a person closed while the fix was held stays closed: nothing is reopened", async () => {
    const { repo, sha } = await fixOnBranch();
    const closed: PullRequestInfo = { number: 9, url: "https://github.example/acme/patient/pull/9", nodeId: "PR_9", state: "closed", merged: false, mergedAt: null, draft: true, headSha: sha, headRef: BRANCH };
    const github = fakeGitHub(closed);
    const night = heldNight("working", { sha, published: false });
    const sonar = scriptedSonar([gate("OK")]);
    assert.equal(await releaseHeld(night, deps(sonar, { github: github.client, config: githubConfig(repo) })), 0);
    assert.equal(night.items[0]?.status, "closed");
    assert.match(night.items[0]?.note ?? "", /A person closed this branch's pull request/);
    assert.deepEqual(github.calls, [`findByHead ${BRANCH}`]);
    assert.equal(sonar.gateCalls, 0);
  });

  test("a held item with no commit on record is marked an error instead of being sent out", async () => {
    const night = heldNight("working", { sha: null });
    const sonar = scriptedSonar([gate("OK")]);
    assert.equal(await releaseHeld(night, deps(sonar)), 0);
    assert.equal(night.items[0]?.status, "error");
    assert.match(night.items[0]?.note ?? "", /no commit is on record/);
    assert.equal(sonar.gateCalls, 0);
  });

  test("after the night, a failed gate is left for a person: nothing is repaired unattended", async () => {
    const night = heldNight("done");
    await releaseHeld(night, deps(scriptedSonar([gate("ERROR")], [ISSUE]), { wait: true }));
    assert.equal(night.items[0]?.status, "gate-failed");
  });
});

/**
 * The line to SonarQube is cut the moment the first fix is recorded and stays cut to the end of the night. The crew
 * finishes on this machine, the report says what is held, and `night-shift sync` the morning after sends it out.
 */
describe("a night the line went down for good, then night-shift sync", () => {
  let demo: PreparedDemo;
  let result: NightResult;
  let night: NightState;
  let synced: SyncResult;
  let morning: NightState;
  let paths: ReturnType<typeof nightPaths>;
  let reportBefore = "";
  const base = tempDir("nightshift-cable-");

  before(async () => {
    demo = await prepareDemo({ seed: 7, baseDir: base, fixDelayMs: 100, analysisDelayMs: 300 });
    const env = crewEnv(demo.env);
    // The configured client retries a failed call three times over 7 s; this one finds the line down at once.
    const sonar = new SonarClient({ url: demo.simulator.url, projectKey: "patient", organization: null, token: null, retries: 0, timeoutMs: 5_000 });
    // The first fix to be recorded is the demo's Night Order, which the Dispatcher plans ahead of every issue.
    let recorded = 0;
    const hooks: CrewHooks = {
      at: (point, step) => {
        if (point === "saved" && step === "record" && ++recorded === 1) demo.simulator.cut();
      },
    };
    // Let real Git and test processes finish even on a busy machine. Shorten only
    // the final outage wait, keeping the real probe and timeout behavior.
    const waitUntilUp = Lineman.prototype.waitUntilUp;
    const outage = mock.method(Lineman.prototype, "waitUntilUp", function (this: Lineman, until: number) {
      return waitUntilUp.call(this, Math.min(until, Date.now() + 1_000));
    });
    try {
      result = await runNight({ config: demo.config, secrets: readSecrets(env), env, echo: false, hooks, sonar, until: "+5m" });
    } finally {
      outage.mock.restore();
    }
    assert.ok(result.night, result.message);
    paths = nightPaths(demo.config, result.night);
    night = loadNight(paths.state) as NightState;
    reportBefore = readFileSync(paths.reportMd, "utf8");
    demo.simulator.restore();
    synced = await syncNight({ config: demo.config, secrets: readSecrets(env), env, sonar });
    morning = loadNight(paths.state) as NightState;
  });
  after(() => demo?.simulator.close());

  test("the crew kept working with the line down, and held what it could not send", () => {
    assert.equal(result.exitCode, 0, result.message);
    assert.equal(night.phase, "done");
    const outcome = Object.fromEntries(night.items.map((i) => [i.issue.rule.split(":").pop(), [i.status, i.attempts.length]]));
    assert.deepEqual(outcome, {
      order: ["shipped", 1],
      S1481: ["held", 1],
      S1126: ["held", 1],
      S3358: ["held", 1],
      // The Inspector's checks need no network: the rejection is the same as on any night.
      S2486: ["rejected", 1],
    });
    assert.equal(night.outages?.length, 1);
    assert.equal(night.outages?.[0]?.to, null, "the line never came back during the night");
    assert.deepEqual(effectStats(readEffects(paths.effects)).finishedRepeated, []);
    const events = readJsonLines<{ kind: string }>(paths.events);
    assert.ok(events.some((e) => e.kind === "line-wait"), "with only held fixes left, the crew waited for the line");
  });

  test("the morning report says what is held and how to send it", () => {
    assert.match(reportBefore, /### The line/);
    assert.match(reportBefore, /is fixed and committed[^\n]*but the line was down\. Run `night-shift sync` once it is back/);
    assert.match(reportBefore, /Run `night-shift sync` when the network is back: 3 fixes wait on this machine to go out\./);
  });

  test("sync sends out what was held, waits for SonarQube's verdict, and rebuilds the report", () => {
    assert.equal(synced.exitCode, 0, synced.message);
    const outcome = Object.fromEntries(morning.items.map((i) => [i.issue.rule.split(":").pop(), i.status]));
    // S3358's first attempt brings in a `var`: during the night the crew would repair it; the morning after, a person does.
    assert.deepEqual(outcome, { order: "shipped", S1481: "shipped", S1126: "shipped", S3358: "gate-failed", S2486: "rejected" });
    assert.match(synced.message, /S1481 in src\/cart\.js:2: held → shipped/);
    assert.match(synced.message, /S1126 in src\/discounts\.js:2: held → shipped/);
    assert.match(synced.message, /S3358 in src\/shipping\.js:2: held → gate-failed/);
    assert.ok(morning.outages?.every((o) => o.to !== null), "the outage is closed once sync got through");
    const report = readFileSync(paths.reportMd, "utf8");
    assert.doesNotMatch(report, /Run `night-shift sync`/);
    assert.match(report, /Review local branch `night-shift\/[^`]+\/S1126-[^`]+`/);
  });

  test("a second sync finds nothing to do", async () => {
    const env = crewEnv(demo.env);
    const again = await syncNight({ config: demo.config, secrets: readSecrets(env), env });
    assert.equal(again.exitCode, 0, again.message);
    assert.match(again.message, /nothing changed/);
  });
});
