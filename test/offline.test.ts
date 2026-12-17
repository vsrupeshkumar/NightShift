import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { sharedAnalyzer } from "../src/analyzer.ts";
import { GitError } from "../src/git.ts";
import { GitHubError } from "../src/github.ts";
import { isNetworkError, LineDownError, Lineman } from "../src/lineman.ts";
import { ResilientSonar } from "../src/offline.ts";
import { SonarClient, SonarError, type SonarApi, type SonarIssue } from "../src/sonar.ts";
import type { Outage } from "../src/state.ts";
import { fakeServer, makeRepo, tempDir } from "./helpers.ts";

const issue = (over: Partial<SonarIssue>): SonarIssue => ({
  key: "AZ1",
  rule: "javascript:S1481",
  severity: "MINOR",
  type: "CODE_SMELL",
  path: "src/cart.js",
  line: 2,
  message: "Remove the declaration of the unused 'currency' variable.",
  effortMinutes: 5,
  tags: [],
  createdAt: "2026-12-01T00:00:00Z",
  ...over,
});

/** A SonarQube that answers until `down` is set, then fails the way an unreachable host does. */
function flakySonar(issues: SonarIssue[]): SonarApi & { down: boolean; ruleCalls: number } {
  const api = {
    down: false,
    ruleCalls: 0,
    async openIssues() {
      if (api.down) throw new SonarError("SonarQube did not answer /api/issues/search: fetch failed", null);
      return issues;
    },
    async rule(key: string) {
      api.ruleCalls++;
      if (api.down) throw new SonarError("SonarQube did not answer /api/rules/show: fetch failed", null);
      return { key, name: `Rule ${key} from SonarQube`, description: "The full description." };
    },
    async gate() {
      if (api.down) throw new SonarError("fetch failed", null);
      return { state: "OK" as const, analyzedSha: null, analyzedAt: null, conditions: [], detail: "ok" };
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

function lineman(outages: Outage[], said: string[] = []): Lineman {
  return new Lineman({ probes: [], timeoutMs: 500, outages, say: (message) => said.push(message) });
}

test("a refusal is an answer, an unreachable host is not", () => {
  assert.equal(isNetworkError(new SonarError("did not answer", null)), true);
  assert.equal(isNetworkError(new SonarError("SonarQube refused the token (401)", 401)), false);
  assert.equal(isNetworkError(new GitHubError("GitHub did not answer GET /repos/x: fetch failed", null)), true);
  assert.equal(isNetworkError(new GitHubError("GitHub answered 422", 422)), false);
  const fetchFailed = new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9"), { code: "ECONNREFUSED" }) });
  assert.equal(isNetworkError(fetchFailed), true);
  const push = new GitError("git push failed (128): fatal: unable to access 'https://github.com/o/r/': Could not resolve host: github.com", {
    code: 128,
    signal: null,
    stdout: "",
    stderr: "",
    durationMs: 1,
    timedOut: false,
  });
  assert.equal(isNetworkError(push), true);
  assert.equal(isNetworkError(new Error("the tests went from green to red")), false);
});

test("the Lineman records each outage once, fails calls fast while down, and closes it when a call gets through", async () => {
  const outages: Outage[] = [];
  const said: string[] = [];
  let clock = Date.parse("2026-12-17T02:00:00Z");
  const line = new Lineman({ probes: [], timeoutMs: 500, outages, say: (message) => said.push(message), now: () => new Date(clock) });
  await assert.rejects(line.watch(async () => Promise.reject(new SonarError("fetch failed", null))));
  assert.equal(line.up, false);
  let called = 0;
  clock += 1_000;
  await assert.rejects(
    line.watch(async () => (called++, "never")),
    (error: Error) => error instanceof LineDownError,
    "while the line is known to be down, a call fails without going out",
  );
  assert.equal(called, 0);
  clock += 10_000;
  await assert.rejects(line.watch(async () => Promise.reject(new SonarError("fetch failed", null))), "after 10 seconds one call goes out to find out");
  assert.equal(outages.length, 1, "one outage, however many calls failed");
  clock += 10_000;
  await assert.rejects(line.watch(async () => Promise.reject(new SonarError("401", 401))), "an error status means the line is up");
  assert.equal(line.up, true);
  assert.equal(outages[0]?.to, new Date(clock).toISOString());
  assert.equal(line.downMs(), 21_000);
  assert.match(said.join("\n"), /The line is down[\s\S]*The line is back after 21s/);
});

test("an outage is dated from when the failed call began, not from when its retries gave up", async () => {
  const outages: Outage[] = [];
  let clock = Date.parse("2026-12-17T03:00:00Z");
  const line = new Lineman({ probes: [], timeoutMs: 500, outages, say: () => undefined, now: () => new Date(clock) });
  await assert.rejects(
    line.watch(async () => {
      clock += 7_000; // a client retrying for 7 s before it gives up
      throw new SonarError("fetch failed", null);
    }),
  );
  assert.equal(outages[0]?.from, "2026-12-17T03:00:00.000Z");
});

test("the Lineman's probe counts any HTTP answer as the line being up", async () => {
  const server = await fakeServer((_request, response) => response.writeHead(404).end());
  const outages: Outage[] = [{ from: new Date(Date.now() - 1_000).toISOString(), to: null, reason: "test" }];
  const up = new Lineman({ probes: [`${server.url}/api/server/version`], timeoutMs: 2_000, outages, say: () => undefined });
  assert.equal(await up.probe(), true);
  assert.ok(outages[0]?.to, "the outage is closed");
  await server.close();
  const down = new Lineman({ probes: [`${server.url}/api/server/version`], timeoutMs: 1_000, outages: [], say: () => undefined });
  assert.equal(await down.probe(), false);
  assert.equal(down.outages.length, 1);
});

test("waiting for the line probes with a growing pause, and gives up when the night ends", async () => {
  let answering = false;
  const server = await fakeServer((_request, response) => response.writeHead(answering ? 200 : 503).end());
  const url = `${server.url}/api/server/version`;
  await server.close();
  let clock = Date.parse("2026-12-17T05:00:00Z");
  const pauses: number[] = [];
  const pause = async (ms: number) => {
    pauses.push(ms);
    clock += ms;
  };
  const outages: Outage[] = [{ from: new Date(clock).toISOString(), to: null, reason: "test" }];
  const line = new Lineman({ probes: [url], timeoutMs: 500, outages, say: () => undefined, now: () => new Date(clock) });
  assert.equal(await line.waitUntilUp(clock + 20_000, pause), false, "nobody answers before the night ends");
  assert.deepEqual(pauses, [1_000, 2_000, 4_000, 8_000, 5_000], "1 s, 2 s, 4 s, 8 s, then what is left of the night");

  const back = await fakeServer((_request, response) => response.writeHead(answering ? 200 : 503).end());
  answering = true;
  const live = new Lineman({ probes: [`${back.url}/api/server/version`], timeoutMs: 2_000, outages, say: () => undefined, now: () => new Date(clock) });
  pauses.length = 0;
  assert.equal(await live.waitUntilUp(clock + 60_000, pause), true);
  assert.deepEqual(pauses, [1_000]);
  assert.ok(outages.at(-1)?.to, "the outage is closed");
  assert.equal(await live.waitUntilUp(clock + 60_000, pause), true, "an up line needs no wait");
  const blind = new Lineman({ probes: [], timeoutMs: 500, outages: [{ from: new Date(clock).toISOString(), to: null, reason: "x" }], say: () => undefined });
  assert.equal(await blind.waitUntilUp(clock + 60_000, pause), false, "with nothing to probe there is nothing to wait for");
  await back.close();
});

test("SonarQube's answers are kept, and stand in when it cannot be reached", async () => {
  const cacheDir = tempDir("nightshift-cache-");
  const repo = await makeRepo({ "src/cart.js": "export function total(items) {\n  const currency = \"EUR\";\n  return items.length;\n}\n" });
  const fixed = issue({ key: "AZgone", path: "src/gone.js", message: "Remove the declaration of the unused 'old' variable." });
  const remote = flakySonar([issue({}), issue({ key: "AZjava", rule: "java:S1068", path: "src/Main.java" }), fixed]);
  const outages: Outage[] = [];
  const sonar = new ResilientSonar(remote, {
    cacheDir,
    projectKey: "acme",
    sonarUrl: "https://sonar.example",
    issues: "sonarqube",
    analyzer: await sharedAnalyzer(),
    lineman: lineman(outages),
    base: () => ({ root: repo.dir, sha: repo.sha }),
    include: ["**"],
    exclude: [],
  });
  assert.equal((await sonar.openIssues({ kind: "main" })).length, 3);
  assert.equal(sonar.source, "sonarqube");
  assert.ok(existsSync(join(cacheDir, "issues-main.json")), "the snapshot is on disk");
  assert.ok(remote.ruleCalls >= 2, "rule descriptions are fetched for the snapshot's rules");

  remote.down = true;
  const offline = await sonar.openIssues({ kind: "main" });
  assert.equal(sonar.source, "snapshot");
  assert.deepEqual(
    offline.map((i) => i.key),
    ["AZ1", "AZjava", "AZgone"],
    "the analyzer keeps what it sees and what it cannot check; src/gone.js is not in the checkout, so it cannot check it either",
  );
  assert.equal(outages.length, 1);
  assert.match(sonar.sourceNote, /saved on this machine/);
  const rule = await sonar.rule("javascript:S1481");
  assert.equal(rule?.name, "Rule javascript:S1481 from SonarQube", "the cached description, word for word");
  const unknown = await sonar.rule("javascript:S3358");
  assert.equal(unknown?.name, "Ternary operators should not be nested", "an uncached rule comes from the analyzer's package");
});

test("a snapshot issue the analyzer no longer finds in the code is dropped", async () => {
  const cacheDir = tempDir("nightshift-cache-");
  const repo = await makeRepo({ "src/cart.js": "export function total(items) {\n  return items.length;\n}\n" });
  const remote = flakySonar([issue({})]);
  const sonar = new ResilientSonar(remote, {
    cacheDir,
    projectKey: "acme",
    sonarUrl: "https://sonar.example",
    issues: "sonarqube",
    analyzer: await sharedAnalyzer(),
    lineman: null,
    base: () => ({ root: repo.dir, sha: repo.sha }),
    include: ["**"],
    exclude: [],
  });
  await sonar.openIssues({ kind: "main" });
  remote.down = true;
  assert.deepEqual(await sonar.openIssues({ kind: "main" }), []);
  assert.match(sonar.sourceNote, /1 already gone/);
});

test("with no snapshot and no SonarQube, the analyzer finds the night's work in the checkout", async () => {
  const repo = await makeRepo({
    "src/cart.js": "export function total(items) {\n  const currency = \"EUR\";\n  return items.length;\n}\n",
    "test/cart.test.js": "const unused = 1;\n",
    "README.md": "# not code\n",
  });
  const remote = flakySonar([]);
  remote.down = true;
  const sonar = new ResilientSonar(remote, {
    cacheDir: tempDir("nightshift-cache-"),
    projectKey: "acme",
    sonarUrl: "https://sonar.example",
    issues: "sonarqube",
    analyzer: await sharedAnalyzer(),
    lineman: null,
    base: () => ({ root: repo.dir, sha: repo.sha }),
    include: ["**"],
    exclude: ["**/test/**"],
  });
  const issues = await sonar.openIssues({ kind: "main" });
  assert.equal(sonar.source, "analyzer");
  assert.deepEqual(issues.map((i) => `${i.rule} ${i.path}:${i.line}`).sort(), ["javascript:S1481 src/cart.js:2", "javascript:S1854 src/cart.js:2"]);
  assert.match(sonar.issueUrl(issues[0]?.key ?? ""), /^https:\/\/sonarsource\.github\.io\/rspec\/#\/rspec\/S\d+\/javascript$/);
});

test("offline.issues local plans from the analyzer without asking SonarQube at all", async () => {
  const repo = await makeRepo({ "src/a.js": "export const f = (a) => (a ? (a > 1 ? 1 : 2) : 3);\n" });
  const server = await fakeServer((_request, response) => response.writeHead(500).end());
  const sonar = new ResilientSonar(new SonarClient({ url: server.url, projectKey: "acme", organization: null, token: null, retries: 0 }), {
    cacheDir: tempDir("nightshift-cache-"),
    projectKey: "acme",
    sonarUrl: server.url,
    issues: "local",
    analyzer: await sharedAnalyzer(),
    lineman: null,
    base: () => ({ root: repo.dir, sha: repo.sha }),
    include: ["**"],
    exclude: [],
  });
  assert.deepEqual((await sonar.openIssues({ kind: "main" })).map((i) => i.rule), ["javascript:S3358"]);
  assert.equal(server.requests.length, 0);
  await server.close();
});
