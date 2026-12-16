import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { describePark, parkingHooks, parseParkSpec, readParked } from "../src/park.ts";
import { quietLog, tempDir } from "./helpers.ts";

test("drill points read as <point>:<step> and nothing else", () => {
  assert.deepEqual(parseParkSpec("journaled:commit"), { point: "journaled", step: "commit" });
  assert.deepEqual(parseParkSpec("work:fix"), { point: "work", step: "fix" });
  for (const bad of ["commit", "later:commit", "saved:deploy", "saved:commit:extra", ""]) assert.throws(() => parseParkSpec(bad), /is not a drill point/);
  assert.match(describePark({ point: "saved", step: "publish" }), /publish, after its result was saved and before Omega's journal recorded it/);
});

test("a parked crew says where it stopped, waits, and carries on when nobody pulls the plug", async () => {
  const dir = tempDir();
  const file = join(dir, "parked.json");
  const log = quietLog(dir);
  const hooks = parkingHooks(parseParkSpec("saved:commit"), file, log, 50);
  const job = { runId: "2026-12-17/K1/a1" } as never;
  await hooks.at?.("work", "commit", job);
  await hooks.at?.("saved", "publish", job);
  assert.equal(readParked(file), undefined, "other points and steps pass straight through");
  const started = Date.now();
  await hooks.at?.("saved", "commit", job);
  assert.ok(Date.now() - started >= 45);
  assert.deepEqual({ ...readParked(file), at: "" }, { pid: process.pid, at: "", spec: "saved:commit", runId: "2026-12-17/K1/a1" });
  const again = Date.now();
  await hooks.at?.("saved", "commit", job);
  assert.ok(Date.now() - again < 40, "a crew parks only once");
});
