import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { readSecrets } from "../src/config.ts";
import { prepareDemo, type PreparedDemo } from "../src/demo/demo.ts";
import { git } from "../src/git.ts";
import { NO_MODEL_NOTE, runNight, type NightResult } from "../src/night.ts";
import { SonarClient, SonarError, type AnalysisTarget, type IssueFilter, type SonarIssue } from "../src/sonar.ts";
import { effectStats, loadNight, nightPaths, readEffects, type NightState } from "../src/state.ts";
import { crewEnv, tempDir } from "./helpers.ts";

/**
 * One whole night, in this process, against the SonarQube simulator and the scripted Tirion stand-in: the real crew,
 * planner, Omega workflow, inspector, gate polling, trust ledger and morning report.
 */
describe("a night end to end (simulated SonarQube and Tirion)", () => {
  let demo: PreparedDemo;
  let result: NightResult;
  let night: NightState;
  let paths: ReturnType<typeof nightPaths>;
  const base = tempDir("nightshift-night-");

  before(async () => {
    demo = await prepareDemo({ seed: 7, baseDir: base, fixDelayMs: 100, analysisDelayMs: 300 });
    const env = crewEnv(demo.env);
    result = await runNight({ config: demo.config, secrets: readSecrets(env), env, echo: false });
    assert.ok(result.night, result.message);
    paths = nightPaths(demo.config, result.night);
    night = loadNight(paths.state) as NightState;
  });
  after(() => demo?.simulator.close());

  test("the night finishes and every issue ends where it should", () => {
    assert.equal(result.exitCode, 0, result.message);
    assert.equal(night.phase, "done");
    const outcome = Object.fromEntries(night.items.map((i) => [i.issue.rule.split(":").pop(), [i.status, i.attempts.length]]));
    assert.deepEqual(outcome, {
      // The Night Order someone left for the crew: planned first, ahead of every SonarQube issue.
      order: ["shipped", 1],
      S1481: ["shipped", 1],
      S1126: ["shipped", 1],
      // Attempt 1 brought in a `var`; SonarQube failed the gate, and Tirion's repair passed it.
      S3358: ["shipped", 2],
      // The naive rethrow broke a test, so the Inspector stopped it before anything was published.
      S2486: ["rejected", 1],
    });
    const skipped = Object.fromEntries((night.plan?.skipped ?? []).map((s) => [s.rule.split(":").pop(), s.code]));
    assert.deepEqual(skipped, { S3776: "benched", S1481: "path-excluded", S1854: "per-file" });
  });

  test("each shipped fix is one commit per attempt on its own branch, and the rejected fix has none", async () => {
    const counts: Record<string, number> = {};
    for (const item of night.items) {
      const ahead = await git(demo.repo, ["rev-list", "--count", `main..${item.branch}`], { allowFail: true });
      counts[item.issue.rule.split(":").pop() as string] = Number(ahead.stdout.trim() || 0);
    }
    assert.deepEqual(counts, { order: 1, S1481: 1, S1126: 1, S3358: 2, S2486: 0 });
    const message = (await git(demo.repo, ["log", "-1", "--format=%B", night.items[0]?.branch ?? ""])).stdout;
    assert.match(message, /Night-Shift-Run: /);
  });

  test("every step ran exactly once: nothing was cut off, repeated or replayed", () => {
    const stats = effectStats(readEffects(paths.effects));
    assert.deepEqual(stats.finishedRepeated, []);
    assert.deepEqual(stats.inFlightReruns, []);
    assert.deepEqual(stats.replays, []);
    assert.equal(stats.executions, stats.finished);
    assert.equal(stats.executions, 6 * 8, "six attempts, eight steps each");
  });

  test("the morning report leads with what went wrong and follows SBAR", () => {
    const report = readFileSync(paths.reportMd, "utf8");
    const order = ["## S · Situation", "### What went wrong", "## B · Background", "## A · Assessment", "## R · Recommendation"].map((h) => report.indexOf(h));
    assert.ok(order.every((at) => at > 0));
    assert.deepEqual([...order].sort((a, b) => a - b), order);
    assert.match(report, /\*\*Simulated night\.\*\*/);
    assert.match(report, /The Inspector rejected the fix for S2486/);
    assert.match(report, /SonarQube failed attempt 1 at S3358[^\n]*S3504[^\n]*Tirion repaired it in attempt 2/);
    assert.match(report, /\*\*Finished steps repeated: 0\.\*\*/);
    assert.match(report, /Review the 4 fixes that passed SonarQube's gate on their local branches/);
  });

  test("the HTML handover is self-contained: no scripts, nothing loaded from elsewhere", () => {
    const html = readFileSync(paths.reportHtml, "utf8");
    assert.match(html, /^<!doctype html>/i);
    assert.doesNotMatch(html, /<script/i);
    assert.doesNotMatch(html, /(src|href)="https?:/i);
    assert.match(html, /@font-face\{font-family:"EB Garamond";[^}]*src:url\(data:font\/woff2;base64,/, "its fonts are inside it");
    assert.doesNotMatch(html, /_Simulated night\._/);
  });

  test("one receipt per attempt, and the evidence files exist", () => {
    assert.equal(readdirSync(join(paths.runDir, "receipts")).length, 6);
    for (const file of [paths.humanLog, paths.events, paths.effects]) assert.ok(existsSync(file), file);
    const receipt = readFileSync(join(paths.runDir, "receipts", readdirSync(join(paths.runDir, "receipts")).sort()[0] as string), "utf8");
    assert.match(receipt, /Tirion/);
  });

  test("a second run of a finished night does nothing and says so", async () => {
    const env = crewEnv(demo.env);
    const again = await runNight({ config: demo.config, secrets: readSecrets(env), env, echo: false, night: result.night ?? "" });
    assert.equal(again.exitCode, 0);
    assert.match(again.message, /already done/);
    const missing = await runNight({ config: demo.config, secrets: readSecrets(env), env, echo: false, night: "1999-01-01" });
    assert.equal(missing.exitCode, 1);
    assert.match(missing.message, /no night 1999-01-01 on record/i);
  });
});

describe("a night where Tirion cannot reach a model", () => {
  test("the crew stops after the first fix, blames no rule for it, and leaves the rest not started", async () => {
    // Tirion here replays its real output on a machine with no model provider (test/fixtures/README.md).
    const demo = await prepareDemo({ seed: 7, baseDir: tempDir("nightshift-no-model-"), fixDelayMs: 0, analysisDelayMs: 50 });
    try {
      const config = { ...demo.config, tirion: { ...demo.config.tirion, args: [join(import.meta.dirname, "fixtures", "replay-tirion.mjs")] } };
      const env = crewEnv(demo.env);
      const result = await runNight({ config, secrets: readSecrets(env), env, echo: false });
      assert.ok(result.night, result.message);
      const night = loadNight(nightPaths(config, result.night).state) as NightState;
      const [first, ...rest] = night.items;
      assert.ok(first && rest.length > 0, "the plan has more than one item");
      assert.equal(first.status, "error");
      assert.equal(first.attempts.length, 1);
      assert.match(first.note ?? "", /Tirion could not run \(no_model, failed: Choose primary credentials/);
      for (const item of rest) {
        assert.equal(item.status, "not-started", item.key);
        assert.equal(item.note, NO_MODEL_NOTE);
        assert.equal(item.attempts.length, 0);
      }
      assert.ok(!night.items.some((item) => item.status === "rejected"), "a setup problem is never a rejected fix");
    } finally {
      demo.simulator.close();
    }
  });
});

describe("a night on Night Orders alone", () => {
  test("when SonarQube refuses to list issues, the crew still carries out the order, and the report says why it had no issues", async () => {
    const demo = await prepareDemo({ seed: 7, baseDir: tempDir("nightshift-orders-only-"), fixDelayMs: 0, analysisDelayMs: 50 });
    try {
      // A token that may read the quality gate but not browse issues: SonarQube answers 403, which is a refusal, not an outage.
      class CannotBrowse extends SonarClient {
        override async openIssues(target: AnalysisTarget, filter?: IssueFilter): Promise<SonarIssue[]> {
          if (target.kind === "main") throw new SonarError("SonarQube refused /api/issues/search (HTTP 403): insufficient privileges", 403);
          return super.openIssues(target, filter);
        }
      }
      const sonar = new CannotBrowse({ url: demo.simulator.url, projectKey: "patient", organization: null, token: null });
      const env = crewEnv(demo.env);
      const result = await runNight({ config: demo.config, secrets: readSecrets(env), env, echo: false, sonar });
      assert.equal(result.exitCode, 0, result.message);
      assert.ok(result.night, result.message);
      const paths = nightPaths(demo.config, result.night);
      const night = loadNight(paths.state) as NightState;
      assert.equal(night.plan?.source, "orders");
      assert.deepEqual(
        night.items.map((i) => [i.key, i.status]),
        [["order-1", "shipped"]],
      );
      const log = readFileSync(paths.humanLog, "utf8");
      assert.match(log, /No SonarQube issues tonight \(SonarQube refused \/api\/issues\/search \(HTTP 403\): insufficient privileges\); the crew works on the night's 1 order alone\./);
      assert.match(log, /Dispatcher\s+1 Night Order; picked 1 for 4 of 20 risk points, left 0 for reasons in the report\./);
      const report = readFileSync(paths.reportMd, "utf8");
      assert.match(report, /The Dispatcher read no SonarQube issues \(SonarQube could not be asked\) and 1 Night Order, and picked 1 within the risk budget \(4 of 20 points\)\./);
    } finally {
      demo.simulator.close();
    }
  });

  test("with no orders, a refusal to list issues still stops the night: there is nothing to work on", async () => {
    const demo = await prepareDemo({ seed: 7, baseDir: tempDir("nightshift-refused-"), fixDelayMs: 0, analysisDelayMs: 50, order: false });
    try {
      class CannotBrowse extends SonarClient {
        override async openIssues(): Promise<SonarIssue[]> {
          throw new SonarError("SonarQube refused /api/issues/search (HTTP 403): insufficient privileges", 403);
        }
      }
      const sonar = new CannotBrowse({ url: demo.simulator.url, projectKey: "patient", organization: null, token: null });
      const env = crewEnv(demo.env);
      const result = await runNight({ config: demo.config, secrets: readSecrets(env), env, echo: false, sonar });
      assert.notEqual(result.exitCode, 0);
      assert.match(result.message, /insufficient privileges/);
    } finally {
      demo.simulator.close();
    }
  });
});
