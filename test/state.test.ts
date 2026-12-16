import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  acquireLock,
  currentNightId,
  effectStats,
  nightPaths,
  readDrills,
  readEffects,
  recordEffect,
  setCurrentNight,
  type EffectEntry,
} from "../src/state.ts";
import { tempDir } from "./helpers.ts";

const at = "2026-12-17T01:00:00.000Z";
const e = (step: string, phase: EffectEntry["phase"], runId = "n/K1/a1", by?: EffectEntry["by"]): EffectEntry => ({ at, pid: 1, runId, step, phase, ...(by ? { by } : {}) });

describe("effects ledger", () => {
  test("a clean run: every step starts and finishes once", () => {
    const stats = effectStats([e("brief", "start"), e("brief", "finish"), e("fix", "start"), e("fix", "finish")]);
    assert.equal(stats.executions, 2);
    assert.equal(stats.finished, 2);
    assert.deepEqual(stats.finishedRepeated, []);
    assert.deepEqual(stats.inFlightReruns, []);
    assert.deepEqual(stats.replays, []);
  });

  test("a step cut off mid-way and run again is a rerun, not a repeat", () => {
    const stats = effectStats([e("fix", "start"), e("fix", "start"), e("fix", "finish")]);
    assert.deepEqual(stats.inFlightReruns, [{ runId: "n/K1/a1", step: "fix" }]);
    assert.deepEqual(stats.finishedRepeated, []);
  });

  test("a finished step that is handed back is a replay, not a repeat", () => {
    const stats = effectStats([e("commit", "start"), e("commit", "finish"), e("commit", "replay", undefined, "journal")]);
    assert.deepEqual(stats.replays, [{ runId: "n/K1/a1", step: "commit", by: "journal" }]);
    assert.deepEqual(stats.finishedRepeated, []);
    assert.deepEqual(stats.inFlightReruns, []);
  });

  test("a replay with no finish line still counts the step as done", () => {
    // Killed between saving the result and writing the finish line: the restart hands the saved result back.
    const stats = effectStats([e("publish", "start"), e("publish", "replay", undefined, "step-result"), e("publish", "start")]);
    assert.deepEqual(stats.finishedRepeated, [{ runId: "n/K1/a1", step: "publish", times: 2 }]);
  });

  test("work that starts again after its step finished is a finished step repeated", () => {
    const stats = effectStats([e("commit", "start"), e("commit", "finish"), e("commit", "start"), e("commit", "finish")]);
    assert.deepEqual(stats.finishedRepeated, [{ runId: "n/K1/a1", step: "commit", times: 2 }]);
  });

  test("the same step of different attempts never mixes", () => {
    const stats = effectStats([e("fix", "start", "n/K1/a1"), e("fix", "finish", "n/K1/a1"), e("fix", "start", "n/K1/a2"), e("fix", "finish", "n/K1/a2")]);
    assert.deepEqual(stats.finishedRepeated, []);
    assert.equal(stats.executions, 2);
  });

  test("recordEffect appends lines that readEffects reads back, torn last line and all", () => {
    const file = join(tempDir(), "runs", "effects.jsonl");
    recordEffect(file, e("brief", "start"));
    recordEffect(file, e("brief", "finish"));
    appendFileSync(file, '{"at":"x","pid":1,"runId":"n/K1/a1","st');
    assert.equal(readEffects(file).length, 2);
  });
});

test("readDrills keeps the latest line for each drill", () => {
  const file = join(tempDir(), "drills.jsonl");
  const drill = { n: 1, at, pid: 42, signal: "SIGKILL", during: "Fixer: Tirion is on S1481", restartedAt: null, downMs: null };
  appendFileSync(file, `${JSON.stringify(drill)}\n${JSON.stringify({ ...drill, restartedAt: at, downMs: 2000 })}\n${JSON.stringify({ ...drill, n: 2 })}\n`);
  const drills = readDrills(file);
  assert.equal(drills.length, 2);
  assert.equal(drills[0]?.downMs, 2000);
  assert.equal(drills[1]?.n, 2);
});

describe("night bookkeeping", () => {
  test("the current night survives in a pointer file", () => {
    const config = { stateDir: tempDir(), runsDir: tempDir() };
    assert.equal(currentNightId(config), null);
    setCurrentNight(config, "2026-12-17");
    assert.equal(currentNightId(config), "2026-12-17");
    const paths = nightPaths(config, "2026-12-17");
    assert.match(paths.step("AZ:1/x", 2, "commit"), /steps[/\\]AZ_1_x-a2[/\\]commit\.json$/);
    assert.ok(paths.effects.startsWith(config.runsDir));
    assert.ok(paths.parked.startsWith(config.stateDir));
  });

  test("one crew at a time; a lock left by a dead process is taken over", async () => {
    const file = join(tempDir(), "crew.lock");
    const first = acquireLock(file);
    assert.equal(first.ok, true);
    // Another live crew holds it: no entry.
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"]);
    writeFileSync(file, JSON.stringify({ pid: other.pid }));
    assert.deepEqual(acquireLock(file), { ok: false, heldBy: other.pid });
    // That crew dies (as after a SIGKILL) and leaves its lock behind: the next crew takes it over.
    other.kill("SIGKILL");
    await once(other, "exit");
    const taken = acquireLock(file);
    assert.equal(taken.ok, true);
    if (taken.ok) {
      assert.equal(taken.tookOverFrom, other.pid);
      taken.release();
      assert.equal(acquireLock(file).ok, true);
    }
  });
});
