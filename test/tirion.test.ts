import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";
import { applyBrief } from "../src/demo/tirion-standin.ts";
import { classifyExit, FIXER_INSTRUCTION, NEVER_PASS, outcomeOf, parseResultJson, runTirion, tirionArgs, type TirionRequest } from "../src/tirion.ts";
import { tempDir, writeFiles } from "./helpers.ts";

const STANDIN = resolve(import.meta.dirname, "..", "src", "demo", "tirion-standin.ts");

describe("talking to Tirion", () => {
  test("the headless flags Night Shift passes", () => {
    const args = tirionArgs({ baseArgs: ["--model", "x"], worktree: "/w", access: "workspace", timeoutSeconds: 600, answerFile: "/a.txt" });
    assert.deepEqual(args, [
      "--model",
      "x",
      "--prompt",
      FIXER_INSTRUCTION,
      "--cd",
      "/w",
      "--access",
      "workspace",
      "--prompt-permission-mode",
      "fail-on-ask",
      "--format",
      "result-json",
      "--timeout",
      "600",
      "-o",
      "/a.txt",
    ]);
  });

  test("exit codes map to what happened", () => {
    const cases: [number | null, string, string][] = [
      [0, "completed", "completed"],
      [1, "failed", "stopped_short"],
      [2, "failed", "malformed"],
      [3, "failed", "not_found"],
      [75, "failed", "connection_lost"],
      [130, "failed", "cancelled"],
      [143, "failed", "timed_out"],
      [127, "failed", "spawn_failed"],
      [null, "failed", "spawn_failed"],
      [9, "failed", "stopped_short"],
      [0, "timed_out", "timed_out"],
      [0, "cancelled", "cancelled"],
    ];
    for (const [code, runner, expected] of cases) assert.equal(classifyExit(code, runner), expected, `exit ${code} (${runner})`);
  });

  test("the result JSON is the last JSON object on stdout", () => {
    assert.deepEqual(parseResultJson('progress...\n{"outcome":"completed","final_text":"done"}\n'), { outcome: "completed", final_text: "done" });
    assert.deepEqual(parseResultJson('{"a":1}\n{"b":2}\nnot json'), { b: 2 });
    assert.deepEqual(parseResultJson('{\n  "pretty": true\n}'), { pretty: true });
    assert.equal(parseResultJson("[1,2]"), null);
    assert.equal(parseResultJson("nothing here"), null);
  });
});

const request = (over: Partial<TirionRequest>, dir: string): TirionRequest => ({
  command: process.execPath,
  baseArgs: [STANDIN],
  worktree: dir,
  brief: "",
  access: "workspace",
  timeoutSeconds: 30,
  answerFile: join(dir, "..", "answers", "K1-a1.txt"),
  passEnv: [],
  env: {},
  ...over,
});

describe("runTirion", () => {
  test("runs the stand-in on a brief through Omega's subagent runner and reads its answer", async () => {
    const root = tempDir();
    const dir = join(root, "work");
    writeFiles(dir, { "src/cart.js": "export function total(items) {\n  const unused = 1;\n  return items.length;\n}\n" });
    const meta = { issueKey: "K1", rule: "javascript:S1481", path: "src/cart.js", line: 2, attempt: 1, repairOf: [] };
    const run = await runTirion(request({ brief: `# Brief\n<!-- nightshift-brief ${JSON.stringify(meta)} -->\n` }, dir));
    assert.equal(run.status, "completed");
    assert.equal(run.exitCode, 0);
    assert.equal(run.outcome, "completed");
    assert.match(run.finalText, /unused/);
    assert.match(run.sessionId ?? "", /^standin-/);
    assert.doesNotMatch(readFileSync(join(dir, "src/cart.js"), "utf8"), /unused/);
    assert.match(readFileSync(join(root, "answers", "K1-a1.txt"), "utf8"), /unused/, "the -o answer folder is created for Tirion");
    assert.equal(run.commandLine[0], process.execPath);
  });

  test("a brief Tirion cannot act on is stopped short or malformed, never completed", async () => {
    const dir = join(tempDir(), "work");
    writeFiles(dir, { "a.js": "x\n" });
    const malformed = await runTirion(request({ brief: "no header" }, dir));
    assert.equal(malformed.status, "malformed");
    const meta = { issueKey: "K1", rule: "javascript:S0000", path: "a.js", line: 1, attempt: 1, repairOf: [] };
    const short = await runTirion(request({ brief: `<!-- nightshift-brief ${JSON.stringify(meta)} -->` }, dir));
    assert.equal(short.status, "stopped_short");
    assert.match(short.finalText, /no scripted fix/);
  });

  test("Tirion sees only the variables it is allowed, and never a publishing token", async () => {
    const dir = join(tempDir(), "work");
    writeFiles(dir, { "env.js": "console.log(JSON.stringify({ final_text: JSON.stringify(process.env), outcome: 'completed' }))\n" });
    const secrets = { GITHUB_TOKEN: "ghp_never", SONAR_TOKEN: "sq_never", ALLOWED_KEY: "visible", OTHER_HOST_VAR: "hidden" };
    Object.assign(process.env, secrets);
    try {
      const run = await runTirion(request({ baseArgs: [join(dir, "env.js")], passEnv: ["ALLOWED_KEY", ...NEVER_PASS], env: { TIRION_VORTEX_PROJECT: "acme" } }, dir));
      const seen = JSON.parse(run.finalText) as Record<string, string>;
      assert.equal(seen.ALLOWED_KEY, "visible");
      assert.equal(seen.TIRION_VORTEX_PROJECT, "acme");
      assert.equal(seen.NO_COLOR, "1");
      for (const name of ["GITHUB_TOKEN", "SONAR_TOKEN", "OTHER_HOST_VAR"]) assert.equal(seen[name], undefined, name);
    } finally {
      for (const name of Object.keys(secrets)) delete process.env[name];
    }
  });

  test("a Tirion that is not installed is reported as spawn_failed", async () => {
    const dir = join(tempDir(), "work");
    writeFiles(dir, { "a.js": "x\n" });
    const run = await runTirion(request({ command: "tirion-not-installed-nightshift", baseArgs: [] }, dir));
    assert.equal(run.status, "spawn_failed");
  });
});

describe("the demo's Tirion stand-in", () => {
  test("its scripted edits keep the line's indentation, and it refuses rules it has no edit for", () => {
    const dir = tempDir();
    writeFiles(dir, { "a.js": "function f() {\n  let total = 0;\n  total = 1;\n  return total;\n}\n" });
    const meta = { issueKey: "K1", rule: "javascript:S1854", path: "a.js", line: 2, attempt: 1, repairOf: [] };
    const change = applyBrief(dir, meta);
    assert.ok(!("error" in change));
    assert.match(change.summary, /dead initial value of `total`/);
    assert.equal(readFileSync(join(dir, "a.js"), "utf8"), "function f() {\n  let total;\n  total = 1;\n  return total;\n}\n");
    assert.deepEqual(applyBrief(dir, { ...meta, rule: "javascript:S9999" }), { error: "The stand-in has no scripted fix for javascript:S9999." });
    assert.deepEqual(applyBrief(dir, { ...meta, rule: "javascript:constructor" }), { error: "The stand-in has no scripted fix for javascript:constructor." });
  });
});

describe("Tirion 0.4's real output (captured, see test/fixtures/README.md)", () => {
  const fixtures = join(import.meta.dirname, "fixtures");

  test("outcome is an object with the reason in error, and the crew keeps both", () => {
    const json = parseResultJson(readFileSync(join(fixtures, "tirion-0.4-no-provider.result.json"), "utf8"));
    assert.equal(outcomeOf(json), "failed: Choose primary credentials in this Provider profile's Authentication settings");
    assert.equal(outcomeOf({ outcome: "completed" }), "completed");
    assert.equal(outcomeOf({ error: "  boom " }), "boom");
    assert.equal(outcomeOf({ outcome: { status: 3 } }), null);
    assert.equal(outcomeOf(null), null);
  });

  test("a run that never reached a model is no_model, and its JSON line is not taken for Tirion's answer", async () => {
    const dir = join(tempDir(), "work");
    writeFiles(dir, { "a.js": "x\n" });
    const run = await runTirion(request({ baseArgs: [join(fixtures, "replay-tirion.mjs")] }, dir));
    assert.equal(run.status, "no_model");
    assert.equal(run.exitCode, 1);
    assert.match(run.outcome ?? "", /^failed: Choose primary credentials/);
    assert.equal(run.finalText, "");
    assert.match(run.stderrTail, /no provider is configured/);
  });
});
