import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, describe, test } from "node:test";
import { addedLines, hasNestedTernary, startSonarSimulator } from "../src/demo/sonar-simulator.ts";
import { git } from "../src/git.ts";
import { parseEffort, SonarClient, SonarError, stripHtml } from "../src/sonar.ts";
import { fakeServer, IDENTITY, json, makeRepo } from "./helpers.ts";

const FIXTURE = resolve(import.meta.dirname, "..", "src", "demo", "patient-issues.json");
const client = (url: string, over: Partial<ConstructorParameters<typeof SonarClient>[0]> = {}) =>
  new SonarClient({ url: `${url}/`, projectKey: "acme_shop", organization: "acme", token: "sq-token-123", retries: 2, retryBaseMs: 1, ...over });

const raw = (n: number) => ({ key: `K${n}`, rule: "javascript:S1481", severity: "MINOR", type: "CODE_SMELL", component: `acme_shop:src/f${n}.js`, line: n, message: "m", effort: "1h30min", tags: ["unused"], creationDate: "2026-12-01T00:00:00+0000" });

describe("SonarQube client", () => {
  test("an HTML denial does not expose the page or diagnose a bad token", async () => {
    const server = await fakeServer((_, response) => {
      response.writeHead(403);
      response.end("<!DOCTYPE HTML><html>private proxy detail</html>");
    });
    after(() => server.close());
    const access = await client(server.url).checkAccess();
    assert.equal(access.ok, false);
    assert.match(access.detail, /HTML .*403.*proxy/);
    assert.doesNotMatch(access.detail, /private proxy detail|token/);
  });

  test("small parsers", () => {
    assert.equal(parseEffort("1h30min"), 90);
    assert.equal(parseEffort("2d"), 960);
    assert.equal(parseEffort(null), 0);
    assert.equal(parseEffort("1h 30min"), 90);
    assert.equal(parseEffort("soon"), 0);
    assert.equal(stripHtml("a  <br/>  b"), "a\nb");
    assert.equal(stripHtml("<p>Use <code>let</code> &amp; <b>const</b></p><script>x()</script><ul><li>a</li><li>b</li></ul>"), "Use let & const\na\nb");
  });

  test("pages through open issues with the token, organization and filters", async () => {
    const server = await fakeServer((request, response) => {
      const page = Number(request.query.get("p"));
      const issues = page === 1 ? Array.from({ length: 500 }, (_, i) => raw(i + 1)) : [raw(501), { key: "bad" }];
      json(response, 200, { total: 501, issues });
    });
    after(() => server.close());
    const issues = await client(server.url).openIssues({ kind: "branch", name: "night-shift/x" }, { types: ["CODE_SMELL", "BUG"], severities: ["MINOR"], newCodeOnly: true });
    assert.equal(issues.length, 501, "a malformed issue is dropped");
    assert.deepEqual(issues[0], { key: "K1", rule: "javascript:S1481", severity: "MINOR", type: "CODE_SMELL", path: "src/f1.js", line: 1, message: "m", effortMinutes: 90, tags: ["unused"], createdAt: "2026-12-01T00:00:00+0000" });
    const first = server.requests[0];
    assert.equal(first?.path, "/api/issues/search");
    assert.equal(first?.headers.authorization, "Bearer sq-token-123");
    assert.equal(first?.query.get("organization"), "acme");
    assert.equal(first?.query.get("types"), "CODE_SMELL,BUG");
    assert.equal(first?.query.get("inNewCodePeriod"), "true");
    assert.equal(first?.query.get("branch"), "night-shift/x");
    assert.equal(server.requests.length, 2);
  });

  test("retries a server error, then explains a refusal without retrying it", async () => {
    let calls = 0;
    const server = await fakeServer((request, response) => {
      calls++;
      if (request.path === "/api/components/show") return json(response, 401, { errors: [{ msg: "Not authorized" }] });
      if (calls === 1) return json(response, 503, {});
      json(response, 200, { issues: [raw(1)] });
    });
    after(() => server.close());
    assert.equal((await client(server.url).openIssues({ kind: "main" })).length, 1);
    assert.equal(calls, 2);
    const access = await client(server.url).checkAccess();
    assert.equal(access.ok, false);
    assert.match(access.detail, /refused the token \(401\)/);
    assert.equal(calls, 3, "a 401 is not retried");
    const forbidden = await fakeServer((_, response) => json(response, 403, { errors: [{ msg: "Insufficient privileges" }] }));
    after(() => forbidden.close());
    await assert.rejects(client(forbidden.url).rule("javascript:S1481"), (error: unknown) => error instanceof SonarError && error.status === 403 && /Insufficient privileges/.test(error.message));
  });

  test("a gate is PENDING until SonarQube has analyzed the exact commit", async () => {
    let branches: unknown[] = [];
    let status: unknown = { status: "ERROR", conditions: [{ metricKey: "new_violations", status: "ERROR", actualValue: "1", errorThreshold: "0", comparator: "GT" }] };
    const server = await fakeServer((request, response) => {
      if (request.path === "/api/project_branches/list") return json(response, 200, { branches });
      if (request.path === "/api/project_pull_requests/list") return json(response, 404, {});
      if (request.path === "/api/qualitygates/project_status") return status === null ? json(response, 404, {}) : json(response, 200, { projectStatus: status });
      json(response, 500, {});
    });
    after(() => server.close());
    const sonar = client(server.url);
    const target = { kind: "branch" as const, name: "night-shift/x" };
    assert.equal((await sonar.gate(target, "abc1234")).state, "PENDING");
    branches = [{ name: "night-shift/x", analysisDate: "2026-12-17T01:00:00+0000" }];
    assert.equal((await sonar.gate(target, "abc1234")).state, "PENDING", "an absent SHA cannot authorize a change");
    assert.equal((await sonar.gate({ kind: "main" }, "abc1234")).state, "PENDING");
    branches = [{ name: "night-shift/x", analysisDate: "2026-12-17T01:00:00+0000", commit: { sha: "0000000def" } }];
    const stale = await sonar.gate(target, "abc1234");
    assert.equal(stale.state, "PENDING");
    assert.match(stale.detail, /is of 0000000, not abc1234 yet/);
    branches = [{ name: "night-shift/x", analysisDate: "2026-12-17T01:00:00+0000", commit: { sha: "abc1234" } }];
    const failed = await sonar.gate(target, "abc1234");
    assert.equal(failed.state, "ERROR");
    assert.match(failed.detail, /new_violations 1 \(limit GT 0\)/);
    status = { status: "WARN", conditions: [] };
    assert.equal((await sonar.gate(target, "abc1234")).state, "OK");
    status = { status: "NONE" };
    assert.equal((await sonar.gate({ kind: "main" })).state, "NONE");
    status = null;
    assert.equal((await sonar.gate({ kind: "main" })).state, "PENDING");
    assert.equal((await sonar.gate({ kind: "pullRequest", id: "7" })).state, "PENDING");
    assert.match(sonar.issueUrl("K 1"), /issues=K%201&open=K%201$/);
  });
});

describe("the demo's SonarQube simulator", () => {
  test("finds issues only in a branch's added lines, and fails the gate on them", async () => {
    const files = { "src/a.js": "export const a = 1;\n" };
    const { dir } = await makeRepo(files);
    let clock = Date.now();
    const sim = await startSonarSimulator({ repo: dir, projectKey: "patient", baseBranch: "main", issuesFile: FIXTURE, analysisDelayMs: 50, now: () => clock });
    after(() => sim.close());
    const sonar = new SonarClient({ url: sim.url, projectKey: "patient", organization: null, token: null, retries: 0 });
    assert.equal((await sonar.openIssues({ kind: "main" })).length, 7);
    assert.ok((await sonar.rule("javascript:S3504"))?.name);
    assert.equal(await sonar.rule("javascript:S0000"), null);
    assert.equal(await sonar.rule("typescript:S3504"), null);
    assert.equal(await sonar.rule("javascript:constructor"), null);
    assert.equal((await sonar.checkAccess()).ok, true);
    await git(dir, ["checkout", "--quiet", "-b", "night-shift/n/S1-x"]);
    writeFileSync(join(dir, "src/a.js"), "export const a = 1;\nvar b = a ? 1 : a > 2 ? 3 : 4;\n");
    await git(dir, [...IDENTITY, "commit", "--quiet", "-am", "fix"]);
    const sha = (await git(dir, ["rev-parse", "HEAD"])).stdout.trim();
    const target = { kind: "branch" as const, name: "night-shift/n/S1-x" };
    assert.equal((await sonar.gate(target, sha)).state, "PENDING", "the analysis takes a moment");
    clock += 120;
    const gate = await sonar.gate(target, sha);
    assert.equal(gate.state, "ERROR");
    const found = await sonar.openIssues(target, { newCodeOnly: true });
    assert.deepEqual(found.map((i) => i.rule).sort(), ["javascript:S3358", "javascript:S3504"]);
    assert.deepEqual(await sonar.issueStates(["AZnsDemo01"]), new Map([["AZnsDemo01", { status: "OPEN", resolution: null }]]));
  });

  test("reads added lines from a unified diff", () => {
    const diff = ["diff --git a/x.js b/x.js", "--- a/x.js", "+++ b/x.js", "@@ -1,2 +1,3 @@", " keep", "-gone", "+new one", "+new two", " tail"].join("\n");
    assert.deepEqual(addedLines(diff), [
      { path: "x.js", line: 2, text: "new one" },
      { path: "x.js", line: 3, text: "new two" },
    ]);
  });
});

describe("the simulator's nested-ternary check", () => {
  test("finds a ternary nested in either branch, and nothing else", () => {
    assert.equal(hasNestedTernary("  return express ? (weightKg > 10 ? 25 : 15) : weightKg > 10 ? 12 : 5;"), true);
    assert.equal(hasNestedTernary("a ? (b ? c : d) : e"), true);
    assert.equal(hasNestedTernary("a ? b : c ? d : e"), true);
    assert.equal(hasNestedTernary("a ? b : c"), false);
    assert.equal(hasNestedTernary("x ? { a: 1 } : y"), false);
    assert.equal(hasNestedTernary("const v = obj?.a ?? fallback;"), false);
    assert.equal(hasNestedTernary("const v = a ?? b ? c : d;"), false);
    assert.equal(hasNestedTernary("count ??= 0;"), false);
  });
});
