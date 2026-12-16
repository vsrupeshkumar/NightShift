import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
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
    assert.match(plan.out, /Dry run against main .*: 7 open issues in patient\. Nothing is changed\./);
    assert.match(plan.out, /Tonight the crew would take 4/);
    assert.match(plan.out, /It would leave 3/);
    assert.match(plan.out, /Benched rules: javascript:S3776/);
    const status = await cli("status", "--config", demo.configPath);
    assert.equal(status.code, 0);
    assert.match(status.out, /No night on record yet/);
    assert.equal((await cli("report", "--config", demo.configPath)).code, 1);
  });

  test("start --no-supervisor runs a whole night in this process; status and report read it back", async () => {
    const start = await cli("start", "--no-supervisor", "--quiet", "--config", demo.configPath);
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
  });

  test("doctor checks the setup and names what is missing", async () => {
    const doctor = await cli("doctor", "--config", demo.configPath);
    assert.match(doctor.out, /^Config: /m);
    assert.match(doctor.out, /✓/);
    assert.ok(doctor.code === 0 || /failed; fix/.test(doctor.out));
  });
});
