import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, before, describe, mock, test } from "node:test";
import { main } from "../src/cli.ts";
import { prepareDemo, type PreparedDemo } from "../src/demo/demo.ts";
import { tempDir } from "./helpers.ts";

const CLI = resolve(import.meta.dirname, "..", "src", "cli.ts");

/**
 * Runs the CLI in this process and returns its exit code and what it printed through the console. process.stdout is
 * left alone on purpose: the test runner reports results through it, and every command here runs with --quiet.
 */
async function cli(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const log = mock.method(console, "log", (...args: unknown[]) => void out.push(args.join(" ")));
  const error = mock.method(console, "error", (...args: unknown[]) => void err.push(args.join(" ")));
  try {
    const code = await main(argv);
    return { code, out: out.join("\n"), err: err.join("\n") };
  } finally {
    log.mock.restore();
    error.mock.restore();
  }
}

describe("command line", () => {
  test("help, and usage errors exit 2", async () => {
    const help = await cli("--help");
    assert.equal(help.code, 0);
    assert.match(help.out, /Usage: night-shift <command>/);
    assert.match(help.out, /--park-at <point>/);
    assert.equal((await cli()).code, 2);
    const unknown = await cli("deploy");
    assert.equal(unknown.code, 2);
    assert.match(unknown.err, /Unknown command "deploy"/);
    assert.equal((await cli("status", "extra")).code, 2);
    const option = await cli("status", "--colour");
    assert.equal(option.code, 2);
    assert.match(option.err, /Unknown option '--colour'/);
  });

  test("the entry point runs as a program and exits with main's code", () => {
    const run = spawnSync(process.execPath, [CLI, "--help"], { encoding: "utf8" });
    assert.equal(run.status, 0);
    assert.match(run.stdout, /night-shift/);
    assert.equal(spawnSync(process.execPath, [CLI, "nope"], { encoding: "utf8" }).status, 2);
  });
});

describe("commands on a demo project", () => {
  const base = tempDir("nightshift-cli-");
  let demo: PreparedDemo;
  const saved: NodeJS.ProcessEnv = {};

  before(async () => {
    // Nothing from this machine's environment may point the crew elsewhere, and the patient project's tests must run
    // as their own test run.
    for (const name of Object.keys(process.env)) {
      if (/^(SONAR_|NIGHTSHIFT_|TIRION_|GITHUB_TOKEN$|GH_TOKEN$|SLACK_|DISCORD_|NODE_TEST_CONTEXT$)/.test(name)) {
        saved[name] = process.env[name];
        delete process.env[name];
      }
    }
    demo = await prepareDemo({ seed: 7, baseDir: base, fixDelayMs: 100, analysisDelayMs: 300 });
  });
  after(async () => {
    Object.assign(process.env, saved);
    await demo?.simulator.close();
  });

  test("a bad config or flag is a usage error, not a crash", async () => {
    const missing = await cli("plan", "--config", resolve(base, "nope.json"));
    assert.equal(missing.code, 2);
    assert.match(missing.err, /No config file/);
    const park = await cli("start", "--worker", "--park-at", "later:commit", "--config", demo.configPath);
    assert.equal(park.code, 2);
    assert.match(park.err, /is not a drill point/);
    const seed = await cli("start", "--seed", "x", "--config", demo.configPath);
    assert.equal(seed.code, 2);
    assert.match(seed.err, /--seed must be a whole number/);
  });

  test("before any night: plan is a dry run, and status and report say there is nothing yet", async () => {
    const plan = await cli("plan", "--config", demo.configPath);
    assert.equal(plan.code, 0, plan.err);
    assert.match(plan.out, /Dry run against main .*: 7 open issues in patient and 1 Night Order waiting\. Nothing is changed\./);
    assert.match(plan.out, /Tonight the crew would take 5/);
    assert.match(plan.out, /Order 1 in test\/report\.test\.js/);
    assert.match(plan.out, /It would leave 3/);
    assert.match(plan.out, /Benched rules: javascript:S3776/);
    const status = await cli("status", "--config", demo.configPath);
    assert.equal(status.code, 0);
    assert.match(status.out, /No night on record yet/);
    assert.equal((await cli("report", "--config", demo.configPath)).code, 1);
  });

  test("start --no-supervisor runs a whole night in this process; status and report read it back", async () => {
    const start = await cli("start", "--preflight", "--no-supervisor", "--quiet", "--config", demo.configPath);
    assert.equal(start.code, 0, start.err);
    assert.match(start.out, /Night \S+ is done\. Report: /);
    const status = await cli("status", "--config", demo.configPath);
    assert.match(status.out, /phase done/);
    assert.match(status.out, /Crew processes: 1 \(0 restarts\)/);
    assert.match(status.out, /Morning report: /);
    const report = await cli("report", "--config", demo.configPath);
    assert.equal(report.code, 0);
    assert.match(report.out, /^Rebuilt .*morning-report\.md and .*morning-report\.html$/m);
    const unknown = await cli("report", "--config", demo.configPath, "--night", "1999-01-01");
    assert.equal(unknown.code, 1);
    // The demo's Night Order went first; `orders` reads how its night went, and it can no longer be taken back.
    const orders = await cli("orders", "--config", demo.configPath);
    assert.equal(orders.code, 0);
    assert.match(orders.out, /^\s+1\. shipped \(night \S+, branch night-shift\/\S+\/order-1\)\s+test\/report\.test\.js$/m);
    const cancel = await cli("order", "--cancel", "1", "--config", demo.configPath);
    assert.equal(cancel.code, 1);
    assert.match(cancel.err, /Order 1 was taken on by night \S+; it can no longer be cancelled\. Close its pull request instead\./);
  });

  test("JSON readiness distinguishes a demo from a blocked live run", async () => {
    const result = await cli("doctor", "--json", "-c", demo.configPath);
    assert.equal(result.code, 0);
    const report = JSON.parse(result.out);
    assert.equal(report.mode, "demo");
    assert.equal(report.ready, true);
    assert.ok(report.warnings > 0);
    assert.equal(report.failed, 0);

    const path = join(demo.root, "blocked.json");
    const config = JSON.parse(readFileSync(demo.configPath, "utf8"));
    writeFileSync(path, JSON.stringify({ ...config, simulated: false }));
    const live = await cli("doctor", "--json", "-c", path);
    assert.equal(live.code, 1);
    const blocked = JSON.parse(live.out);
    assert.equal(blocked.mode, "live");
    assert.equal(blocked.ready, false);
    assert.match(live.out, /Skipped/);
    for (const args of [[], ["--no-supervisor"]]) {
      const start = await cli("start", "--preflight", ...args, "-c", path);
      assert.equal(start.code, 1);
      assert.match(start.err, /Shift not started/);
    }
    assert.equal((await cli("start", "--json")).code, 2);
    assert.equal((await cli("doctor", "--preflight")).code, 2);
  });

  test("doctor checks the setup and names what is missing", async () => {
    const doctor = await cli("doctor", "--config", demo.configPath);
    assert.match(doctor.out, /^Config: /m);
    assert.match(doctor.out, /✓/);
    assert.ok(doctor.code === 0 || /failed; fix/.test(doctor.out));
  });
});

describe("leaving Night Orders from the command line", () => {
  const base = tempDir("nightshift-orders-cli-");
  let demo: PreparedDemo;

  before(async () => {
    demo = await prepareDemo({ seed: 7, baseDir: base, order: false });
  });
  after(async () => {
    await demo?.simulator.close();
  });

  test("an order is left in plain words for one file, listed, and shown in the dry run", async () => {
    assert.match((await cli("orders", "--config", demo.configPath)).out, /No Night Orders yet\./);
    const left = await cli("order", "Name", "the", "magic", "number", "--file", "./src/cart.js", "--line", "3", "--config", demo.configPath);
    assert.equal(left.code, 0, left.err);
    assert.match(left.out, /^Order 1 is in: src\/cart\.js:3: "Name the magic number"$/m);
    assert.match(left.out, /night-shift order --cancel 1/);
    const orders = await cli("orders", "--config", demo.configPath);
    assert.match(orders.out, /^\s+1\. waiting for the next night\s+src\/cart\.js:3$/m);
    assert.match(orders.out, /^\s+"Name the magic number"$/m);
    const plan = await cli("plan", "--config", demo.configPath);
    assert.equal(plan.code, 0, plan.err);
    assert.match(plan.out, /7 open issues in patient and 1 Night Order waiting\. Nothing is changed\./);
    assert.match(plan.out, /Order 1 in src\/cart\.js:3/);
  });

  test("an order the crew would have to leave is refused now, not in the morning", async () => {
    writeFileSync(join(demo.repo, "sonar-project.properties"), "sonar.projectKey=patient\n");
    const refusals: [string[], RegExp][] = [
      [["Do", "it", "--file", "src/nope.js"], /src\/nope\.js is not a file in .*An order changes one file that is already there\./],
      [["Do", "it", "--file", "vendor/legacy.js"], /vendor\/legacy\.js is outside the paths the crew may touch/],
      [["Do", "it", "--file", "sonar-project.properties"], /sonar-project\.properties is a protected path/],
      [["Do", "it", "--file", "/etc/passwd"], /"\/etc\/passwd" is not a path inside the repository\./],
      [["Do", "it", "--file", "../outside.js"], /is not a path inside the repository/],
      [["Do", "it", "--file", "src/cart.js", "--line", "0"], /--line must be a whole number from 1/],
      [["--file", "src/cart.js"], /An order needs words/],
      [["Do", "it"], /An order names the one file it may change/],
      [["--cancel", "x"], /--cancel needs an order's number/],
      [["--cancel", "1", "and", "more"], /--cancel takes only the order's number/],
    ];
    for (const [args, message] of refusals) {
      const result = await cli("order", ...args, "--config", demo.configPath);
      assert.equal(result.code, 2, `${args.join(" ")}: ${result.out}`);
      assert.match(result.err, message, args.join(" "));
    }
    assert.match((await cli("orders", "--config", demo.configPath)).out, /^\s+1\. /m);
    assert.doesNotMatch((await cli("orders", "--config", demo.configPath)).out, /^\s+2\. /m, "nothing refused reached the ledger");
  });

  test("a waiting order can be taken back once, and an unknown one is not there to take", async () => {
    const left = await cli("order", "Add a test for an empty cart", "--file", "test/cart.test.js", "--config", demo.configPath);
    assert.equal(left.code, 0, left.err);
    const cancelled = await cli("order", "--cancel", "2", "--config", demo.configPath);
    assert.equal(cancelled.code, 0, cancelled.err);
    assert.match(cancelled.out, /^Cancelled order 2: "Add a test for an empty cart"\.$/m);
    const again = await cli("order", "--cancel", "2", "--config", demo.configPath);
    assert.equal(again.code, 1);
    assert.match(again.err, /Order 2 is already cancelled\./);
    const unknown = await cli("order", "--cancel", "9", "--config", demo.configPath);
    assert.equal(unknown.code, 1);
    assert.match(unknown.err, /There is no order 9\./);
    assert.match((await cli("orders", "--config", demo.configPath)).out, /^\s+2\. cancelled\s+test\/cart\.test\.js$/m);
  });
});
