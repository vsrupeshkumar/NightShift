import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { defaultConfig } from "../src/config.ts";
import { plan, riskPoints } from "../src/planner.ts";
import type { SonarIssue } from "../src/sonar.ts";
import { trustOf, type RuleTrust } from "../src/trust.ts";

const issue = (key: string, over: Partial<SonarIssue> = {}): SonarIssue => ({
  key,
  rule: "javascript:S1481",
  severity: "MINOR",
  type: "CODE_SMELL",
  path: `src/${key}.js`,
  line: 1,
  message: "m",
  effortMinutes: 5,
  tags: [],
  createdAt: "2026-12-01T00:00:00Z",
  ...over,
});

const config = (over: { rules?: object; guard?: object; budget?: object } = {}) => {
  const base = defaultConfig();
  return { rules: { ...base.rules, ...over.rules }, guard: { ...base.guard, ...over.guard }, budget: { ...base.budget, ...over.budget } };
};

const run = (issues: SonarIssue[], over: Parameters<typeof config>[0] = {}, trust = new Map<string, RuleTrust>(), exists = (_: string) => true, before?: Set<string>) =>
  plan({ issues, config: config(over), trust, fileExists: exists, ...(before ? { handledBefore: before } : {}) });

describe("risk points", () => {
  test("grow with severity and effort", () => {
    assert.equal(riskPoints(issue("a")), 2);
    assert.equal(riskPoints(issue("a", { severity: "BLOCKER", effortMinutes: 120 })), 10);
    assert.equal(riskPoints(issue("a", { severity: "MAJOR", effortMinutes: 15 })), 4);
    assert.equal(riskPoints(issue("a", { severity: "CRITICAL", effortMinutes: 60 })), 6);
  });
});

describe("plan", () => {
  test("every issue left out carries its reason code", () => {
    const benched = new Map([["javascript:S3776", trustOf("javascript:S3776", 0, 3, 3, 0.35)]]);
    const result = run(
      [
        issue("vuln", { type: "VULNERABILITY" }),
        issue("blocker", { severity: "BLOCKER" }),
        issue("denied", { rule: "javascript:S9999" }),
        issue("excluded", { path: "vendor/x.js" }),
        issue("protected", { path: ".github/workflows/ci.js" }),
        issue("gone", { path: "src/gone.js" }),
        issue("benched", { rule: "javascript:S3776" }),
        issue("before"),
        issue("ok"),
      ],
      { rules: { deny: ["javascript:S9999"] } },
      benched,
      (path) => path !== "src/gone.js",
      new Set(["before"]),
    );
    const codes = Object.fromEntries(result.skipped.map((s) => [s.issue.key, s.code]));
    assert.deepEqual(codes, {
      vuln: "type",
      blocker: "severity",
      denied: "rule-denied",
      excluded: "path-excluded",
      protected: "path-protected",
      gone: "missing-file",
      benched: "benched",
      before: "done-before",
    });
    assert.deepEqual(result.picked.map((p) => p.issue.key), ["ok"]);
    assert.equal(result.considered, 9);
    assert.match(result.skipped.find((s) => s.code === "benched")?.reason ?? "", /trust 0\.20 after 3 judged attempts/);
  });

  test("an allow list keeps everything else out", () => {
    const result = run([issue("a"), issue("b", { rule: "javascript:S1126" })], { rules: { allow: ["javascript:S1126"] } });
    assert.deepEqual(result.picked.map((p) => p.issue.key), ["b"]);
    assert.equal(result.skipped[0]?.code, "rule-not-allowed");
  });

  test("one fix per file, a fix limit and a risk budget", () => {
    const sameFile = run([issue("a", { path: "src/x.js" }), issue("b", { path: "src/x.js" })]);
    assert.deepEqual(sameFile.skipped.map((s) => s.code), ["per-file"]);
    const limited = run([issue("a"), issue("b"), issue("c")], { budget: { maxFixes: 2 } });
    assert.deepEqual(limited.skipped.map((s) => [s.issue.key, s.code]), [["c", "max-fixes"]]);
    const budget = run([issue("a"), issue("b"), issue("c")], { budget: { riskPoints: 5 } });
    assert.deepEqual(budget.picked.map((p) => p.issue.key), ["a", "b"]);
    assert.equal(budget.budget.used, 4);
    assert.match(budget.skipped[0]?.reason ?? "", /costs 2 risk points; 1 of 5 left/);
  });

  test("trusted, valuable, cheap issues go first; ties break on the key, so a plan is repeatable", () => {
    const trust = new Map([["javascript:S1126", trustOf("javascript:S1126", 4, 0, 3, 0.35)]]);
    const issues = [issue("z"), issue("m", { rule: "javascript:S1126" }), issue("a"), issue("big", { severity: "MAJOR", effortMinutes: 60 })];
    const first = run(issues, {}, trust);
    assert.deepEqual(first.picked.map((p) => p.issue.key), ["m", "a", "z", "big"]);
    assert.deepEqual(run([...issues].reverse(), {}, trust).picked.map((p) => p.issue.key), ["m", "a", "z", "big"]);
  });
});
