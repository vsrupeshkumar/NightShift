import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { before, test } from "node:test";
import { analyzable, checkChange, findTarget, languageOf, localIssues, messageShape, sharedAnalyzer, track, type Finding, type LocalAnalyzer } from "../src/analyzer.ts";
import { inspect } from "../src/inspector.ts";
import { makeRepo } from "./helpers.ts";

const PATIENT = resolve(import.meta.dirname, "..", "examples", "patient");
let analyzer: LocalAnalyzer;

before(async () => {
  const loaded = await sharedAnalyzer();
  assert.ok(loaded, "eslint-plugin-sonarjs is a dependency, so the analyzer loads");
  analyzer = loaded;
});

test("only JavaScript and TypeScript sources are analyzed, under SonarQube's language keys", () => {
  assert.ok(analyzable("src/a.js") && analyzable("src/a.mjs") && analyzable("src/a.cts") && analyzable("src/a.tsx"));
  assert.ok(!analyzable("src/a.d.ts") && !analyzable("README.md") && !analyzable("src/a.json"));
  assert.equal(languageOf("src/a.ts"), "typescript");
  assert.equal(languageOf("src/a.jsx"), "javascript");
  assert.equal(messageShape("Cognitive Complexity from 25 to the 15 allowed."), messageShape("Cognitive Complexity from 18 to the 15 allowed."));
});

test("SonarSource's rules find the example project's issues on this machine, with no network", async () => {
  const analyses = await analyzer.analyzeFiles(PATIENT, ["src/cart.js", "src/discounts.js", "src/shipping.js", "src/report.js", "src/settings.js"]);
  const found = analyses.flatMap((a) => a.findings.map((f) => `${f.rule} ${f.path}:${f.line}`));
  for (const expected of ["javascript:S1481 src/cart.js:2", "javascript:S1126 src/discounts.js:2", "javascript:S3358 src/shipping.js:2", "javascript:S3776 src/report.js:1"]) {
    assert.ok(found.includes(expected), `${expected} in ${found.join(", ")}`);
  }
  assert.ok(analyzer.ruleCount > 100, `${analyzer.ruleCount} rules run`);
  assert.match(analyzer.version, /^\d+\.\d+\.\d+/);
});

test("TypeScript is parsed too, and a NOSONAR comment silences its line as in SonarQube", async () => {
  const ts = await analyzer.analyzeText(PATIENT, "src/x.ts", "export function f(a: number): number {\n  const unused: number = 3;\n  return a;\n}\n");
  assert.deepEqual(
    ts.findings.map((f) => f.rule).sort(),
    ["typescript:S1481", "typescript:S1854"],
  );
  const silenced = await analyzer.analyzeText(PATIENT, "src/x.ts", "export function f(a: number): number {\n  const unused: number = 3; // NOSONAR\n  return a;\n}\n");
  assert.equal(silenced.findings.length, 0);
  const broken = await analyzer.analyzeText(PATIENT, "src/y.js", "function (\n");
  assert.match(broken.skipped ?? "", /does not parse/);
});

test("findings are followed when lines move, like SonarQube follows issues", () => {
  const f = (line: number, text: string, message = "Remove the declaration of the unused 'x' variable."): Finding => ({
    rule: "javascript:S1481",
    sonarKey: "S1481",
    check: "no-unused-vars",
    path: "a.js",
    line,
    message,
    problem: false,
    lineText: text,
  });
  const moved = track([f(2, "const x = 1;")], [f(9, "const x = 1;")]);
  assert.deepEqual([moved.added.length, moved.removed.length], [0, 0]);
  const fixed = track([f(2, "const x = 1;")], []);
  assert.equal(fixed.removed.length, 1);
  const brandNew = track([], [f(4, "const x = 2;")]);
  assert.equal(brandNew.added.length, 1);
  assert.equal(findTarget([f(9, "const x = 1;")], { rule: "javascript:S1481", line: 2, message: "Remove the declaration of the unused 'x' variable." })?.line, 9);
});

test("issues found here get stable keys, distinct for repeats on one line", async () => {
  const analyses = await analyzer.analyzeFiles(PATIENT, ["src/shipping.js"]);
  const first = localIssues(analyses, "2026-12-17T00:00:00Z");
  const again = localIssues(await analyzer.analyzeFiles(PATIENT, ["src/shipping.js"]), "2026-12-18T00:00:00Z");
  assert.equal(first.length, 2, "two nested ternaries on one line");
  assert.notEqual(first[0]?.key, first[1]?.key);
  assert.deepEqual(first.map((i) => i.key), again.map((i) => i.key));
  assert.ok(first.every((i) => i.key.startsWith("local-") && i.tags.includes("found-offline")));
});

test("the local check says whether the issue is gone and what came in, from git's base and the worktree", async () => {
  const repo = await makeRepo({ "src/cart.js": "export function total(items) {\n  const currency = \"EUR\";\n  return items.length;\n}\n" });
  const target = { rule: "javascript:S1481", path: "src/cart.js", line: 2, message: "Remove the declaration of the unused 'currency' variable." };
  writeFileSync(join(repo.dir, "src/cart.js"), "export function total(items) {\n  return items.length;\n}\n");
  const fixed = await checkChange(analyzer, { worktree: repo.dir, baseSha: repo.sha, paths: ["src/cart.js"], target });
  assert.deepEqual([fixed.ran, fixed.targetFound, fixed.targetGone, fixed.added.length], [true, true, true, 0]);

  writeFileSync(join(repo.dir, "src/cart.js"), "export function total(items) {\n  const currency = \"EUR\";\n  return items.length > 1 ? (items.length > 2 ? 2 : 1) : 0;\n}\n");
  const worse = await checkChange(analyzer, { worktree: repo.dir, baseSha: repo.sha, paths: ["src/cart.js"], target });
  assert.equal(worse.targetGone, false, "the unused variable is still there");
  assert.deepEqual(worse.added.map((i) => i.rule), ["javascript:S3358"]);

  writeFileSync(join(repo.dir, "src/cart.js"), "export function total(items) {\n  return items.length;\n");
  const broken = await checkChange(analyzer, { worktree: repo.dir, baseSha: repo.sha, paths: ["src/cart.js"], target });
  assert.equal(broken.unparsable.length, 1);

  const none = await checkChange(null, { worktree: repo.dir, baseSha: repo.sha, paths: ["src/cart.js"], target });
  assert.equal(none.ran, false);
});

test("the Inspector sends a change that passes its tests but brings in an issue back for repair", async () => {
  const repo = await makeRepo({
    "package.json": '{ "type": "module" }\n',
    "src/cart.js": "export function total(items) {\n  const currency = \"EUR\";\n  return items.length;\n}\n",
  });
  writeFileSync(join(repo.dir, "src/cart.js"), "export function total(items) {\n  return items.length > 1 ? (items.length > 2 ? items.length : 1) : items.length;\n}\n");
  const config = {
    guard: { maxChangedLines: 40, maxChangedFiles: 1, allowOtherFiles: false, protectedPaths: [], testPaths: ["**/test/**"] },
    checks: { setup: null, test: [process.execPath, "-e", "process.exit(0)"], timeoutSeconds: 60 },
  };
  const target = { rule: "javascript:S1481", path: "src/cart.js", line: 2, message: "Remove the declaration of the unused 'currency' variable." };
  const verdict = await inspect({ worktree: repo.dir, sinceSha: repo.sha, issuePath: "src/cart.js", config, analyzer, target });
  assert.equal(verdict.accepted, false);
  assert.match(verdict.reasons.join("; "), /SonarSource's analyzer on this machine found 1 new issue in the change \(S3358 at src\/cart.js:2\)/);
  assert.deepEqual(verdict.repairOf.map((i) => i.rule), ["javascript:S3358"]);
  assert.equal(verdict.tests?.passed, true);

  const failing = await inspect({ worktree: repo.dir, sinceSha: repo.sha, issuePath: "src/cart.js", config: { ...config, checks: { ...config.checks, test: [process.execPath, "-e", "process.exit(1)"] } }, analyzer, target });
  assert.deepEqual(failing.repairOf, [], "a change that breaks the tests is not sent back for repair");
  assert.match(failing.reasons[0] ?? "", /tests went from green to red/);

  const skipped = await inspect({ worktree: repo.dir, sinceSha: repo.sha, issuePath: "src/cart.js", config, target });
  assert.equal(skipped.local, null, "without an analyzer the Inspector does not look");
  assert.equal(skipped.accepted, true);
});

test("the analyzer reads rule descriptions offline from the installed package", () => {
  const info = analyzer.ruleInfo("javascript:S3358");
  assert.equal(info?.name, "Ternary operators should not be nested");
  assert.match(info?.description ?? "", /rspec\/S3358/);
  assert.ok(analyzer.runs("typescript:S1481"));
  assert.ok(!analyzer.runs("javascript:S0000"));
});
