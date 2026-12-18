import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { prepareDemo, type PreparedDemo } from "../src/demo/demo.ts";
import { git } from "../src/git.ts";
import { runNight, type NightResult } from "../src/night.ts";
import { loadNight, nightPaths, type NightState } from "../src/state.ts";
import { crewEnv, fakeServer, json, tempDir, type FakeRequest, type FakeServer } from "./helpers.ts";

const REPO = "acme/patient";
const TOKEN = "ghp_testTokenThatMustNeverBeWrittenAnywhere000";

interface FakePr {
  readonly number: number;
  readonly nodeId: string;
  state: "open" | "closed";
  draft: boolean;
  mergedAt: string | null;
  autoMerge: boolean;
  readonly head: { readonly ref: string; sha: string };
  readonly base: string;
  readonly title: string;
  body: string;
  readonly labels: string[];
}

/** What GitHub saw, in order: one entry per call that changed something. */
interface Event {
  readonly pr: number;
  readonly what: "opened" | "labelled" | "edited" | "ready" | "auto-merge";
  readonly body?: string;
}

/**
 * Just enough of GitHub's REST and GraphQL API for the Courier and the patrol: pull requests, labels, ready for
 * review, and auto-merge. Like GitHub with no required review, it merges a PR as soon as auto-merge is turned on,
 * because the only required check (SonarQube's gate) has already passed by then. There is no merge endpoint here,
 * as Night Shift's GitHub client has no merge call.
 */
function fakeGitHub(remote: string, prs: Map<number, FakePr>, events: Event[]) {
  const headSha = (ref: string) => execFileSync("git", ["--git-dir", remote, "rev-parse", `refs/heads/${ref}`], { encoding: "utf8" }).trim();
  const view = (pr: FakePr) => ({
    number: pr.number,
    node_id: pr.nodeId,
    html_url: `https://github.example/${REPO}/pull/${pr.number}`,
    state: pr.state,
    draft: pr.draft,
    merged: pr.mergedAt !== null,
    merged_at: pr.mergedAt,
    head: pr.head,
    base: { ref: pr.base },
    title: pr.title,
    body: pr.body,
    labels: pr.labels.map((name) => ({ name })),
  });
  return (req: FakeRequest, res: ServerResponse): void => {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return json(res, 401, { message: "Bad credentials" });
    if (req.method === "POST" && req.path === "/graphql") {
      const { query, variables } = JSON.parse(req.body) as { query: string; variables: { id: string } };
      const pr = [...prs.values()].find((p) => p.nodeId === variables.id);
      if (!pr) return json(res, 200, { errors: [{ message: `Could not resolve to a node with the global id of '${variables.id}'` }] });
      if (query.includes("markPullRequestReadyForReview")) {
        pr.draft = false;
        events.push({ pr: pr.number, what: "ready" });
        return json(res, 200, { data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } });
      }
      if (query.includes("enablePullRequestAutoMerge")) {
        pr.autoMerge = true;
        pr.mergedAt = new Date().toISOString();
        pr.state = "closed";
        events.push({ pr: pr.number, what: "auto-merge" });
        return json(res, 200, { data: { enablePullRequestAutoMerge: { pullRequest: { number: pr.number } } } });
      }
      return json(res, 200, { errors: [{ message: "The fake does not know this mutation." }] });
    }
    const match = /^\/repos\/acme\/patient\/(pulls|issues)(?:\/(\d+))?(\/labels)?$/.exec(req.path);
    if (!match) return json(res, 404, { message: "Not Found" });
    const [, kind, number, labels] = match;
    if (kind === "pulls" && !number && req.method === "GET") {
      const ref = (req.query.get("head") ?? "").split(":").slice(1).join(":");
      return json(res, 200, [...prs.values()].filter((p) => p.head.ref === ref).map(view));
    }
    if (kind === "pulls" && !number && req.method === "POST") {
      const input = JSON.parse(req.body) as { title: string; body: string; head: string; base: string; draft: boolean };
      const pr: FakePr = {
        number: prs.size + 1,
        nodeId: `PR_kwFake${prs.size + 1}`,
        state: "open",
        draft: input.draft,
        mergedAt: null,
        autoMerge: false,
        head: { ref: input.head, sha: headSha(input.head) },
        base: input.base,
        title: input.title,
        body: input.body,
        labels: [],
      };
      prs.set(pr.number, pr);
      events.push({ pr: pr.number, what: "opened", body: input.body });
      return json(res, 201, view(pr));
    }
    const pr = prs.get(Number(number));
    if (!pr) return json(res, 404, { message: "Not Found" });
    if (kind === "pulls" && req.method === "GET") {
      pr.head.sha = headSha(pr.head.ref);
      return json(res, 200, view(pr));
    }
    if (kind === "pulls" && req.method === "PATCH") {
      pr.body = (JSON.parse(req.body) as { body: string }).body;
      events.push({ pr: pr.number, what: "edited", body: pr.body });
      return json(res, 200, view(pr));
    }
    if (kind === "issues" && labels && req.method === "POST") {
      pr.labels.push(...(JSON.parse(req.body) as { labels: string[] }).labels);
      events.push({ pr: pr.number, what: "labelled" });
      return json(res, 200, pr.labels.map((name) => ({ name })));
    }
    return json(res, 405, { message: "Method not allowed" });
  };
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((name) => join(dir, name))
    .filter((path) => statSync(path).isFile());
}

/**
 * A night in publish mode github: the Courier pushes each fix to a remote and opens a draft PR, SonarQube gates the PR
 * itself, and only a PR whose gate passed is marked ready and set to auto-merge. Fakes stand at the network edge only:
 * GitHub's API, a bare git remote, and the SonarQube simulator.
 */
describe("a night that opens pull requests (fake GitHub, simulated SonarQube)", () => {
  const base = tempDir("nightshift-github-");
  const prs = new Map<number, FakePr>();
  const events: Event[] = [];
  let demo: PreparedDemo;
  let github: FakeServer;
  let remote: string;
  let result: NightResult;
  let night: NightState;
  let paths: ReturnType<typeof nightPaths>;

  before(async () => {
    demo = await prepareDemo(
      { seed: 7, baseDir: base, fixDelayMs: 100, analysisDelayMs: 300 },
      { pullRequests: () => [...prs.values()].filter((pr) => pr.state === "open").map((pr) => [String(pr.number), pr.head.ref] as const) },
    );
    remote = join(demo.root, "remote.git");
    await git(demo.root, ["init", "-q", "--bare", "--initial-branch=main", remote]);
    await git(demo.repo, ["remote", "add", "origin", remote]);
    await git(demo.repo, ["push", "-q", "origin", "main"]);
    github = await fakeServer(fakeGitHub(remote, prs, events));

    const file = JSON.parse(readFileSync(demo.configPath, "utf8")) as Record<string, Record<string, unknown>>;
    file.repo = { ...file.repo, github: REPO, githubApiUrl: github.url };
    file.publish = { ...file.publish, mode: "github", autoMerge: true };
    writeFileSync(demo.configPath, `${JSON.stringify(file, null, 2)}\n`);
    const env = { ...crewEnv(demo.env), GITHUB_TOKEN: TOKEN };
    const { config, secrets } = loadConfig({ configPath: demo.configPath, env });
    result = await runNight({ config, secrets, env, echo: false });
    assert.ok(result.night, result.message);
    paths = nightPaths(config, result.night);
    night = loadNight(paths.state) as NightState;
  });
  after(async () => {
    await github?.close();
    await demo?.simulator.close();
  });

  test("every fix that passed the Inspector became one PR, pushed to the remote and gated on the PR itself", async () => {
    assert.equal(result.exitCode, 0, result.message);
    const byRule = Object.fromEntries(night.items.map((i) => [i.issue.rule.split(":").pop(), i]));
    assert.equal(byRule.S2486?.pr, null, "the Inspector rejected this one, so nothing was published");
    assert.equal(prs.size, 4);
    for (const rule of ["order", "S1481", "S1126", "S3358"]) {
      const item = byRule[rule];
      assert.ok(item?.pr && !item.pr.local && item.pr.number !== null, `${rule} has a PR`);
      const pr = prs.get(item.pr.number);
      assert.ok(pr);
      assert.equal(pr.head.ref, item.branch);
      assert.equal(pr.base, "main");
      assert.deepEqual(pr.labels, ["night-shift"]);
      const pushed = (await git(remote, ["rev-parse", `refs/heads/${item.branch}`])).stdout.trim();
      assert.equal(pushed, item.pr.headSha, `${rule}: the remote holds the commit the gate judged`);
      assert.match(pr.body, /### Receipt/);
      assert.match(pr.body, /\| SonarQube gate \| OK: Quality gate passed\. \|/);
      assert.match(pr.body, new RegExp(`<!-- night-shift issue=${item.key} `));
    }
    assert.equal(byRule.S3358?.attempts.length, 2);
    assert.equal(events.filter((e) => e.what === "opened").length, 4, "the repair went to the same PR, not a new one");
    assert.ok((demo.simulator.requests.get("/api/project_pull_requests/list") ?? 0) > 0, "the gate asked about pull requests");
  });

  test("a PR is marked ready and set to auto-merge only after SonarQube passed it, never after a failed gate", () => {
    for (const pr of prs.values()) {
      const mine = events.filter((e) => e.pr === pr.number);
      const passed = mine.findIndex((e) => e.what === "edited" && /SonarQube gate \| OK/.test(e.body ?? ""));
      const ready = mine.findIndex((e) => e.what === "ready");
      const merge = mine.findIndex((e) => e.what === "auto-merge");
      assert.ok(passed >= 0 && ready > passed && merge > passed, `PR #${pr.number}: ${mine.map((e) => e.what).join(" → ")}`);
      assert.equal(pr.draft, false);
    }
    const repaired = [...prs.values()].find((pr) => events.some((e) => e.pr === pr.number && /SonarQube gate \| ERROR: Quality gate failed/.test(e.body ?? "")));
    assert.ok(repaired, "the first attempt at S3358 failed its gate on the PR");
    const mine = events.filter((e) => e.pr === repaired.number).map((e) => e.what);
    assert.deepEqual(mine, ["opened", "labelled", "edited", "edited", "edited", "ready", "auto-merge"]);
  });

  test("the patrol saw the merges, and the token was never written to disk", () => {
    const statuses = night.items.map((i) => i.status).sort();
    assert.deepEqual(statuses, ["merged", "merged", "merged", "merged", "rejected"]);
    const written = [...filesUnder(demo.config.stateDir), ...filesUnder(demo.config.runsDir), ...filesUnder(remote)];
    assert.ok(written.length > 10);
    for (const path of written) assert.ok(!readFileSync(path, "utf8").includes(TOKEN), `${path} holds the token`);
    assert.ok(github.requests.every((r) => r.headers.authorization === `Bearer ${TOKEN}`));
    assert.ok(!github.requests.some((r) => /merge/.test(r.path)), "Night Shift never calls a merge endpoint");
  });
});
