/** Rebuild the public example from an isolated synthetic suite only. No private run selector. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createRun, executeRun } from "../src/recovery/run.ts";

process.env.OMEGA_TELEMETRY = "0";
const home = mkdtempSync(join(tmpdir(), "stillgone-example-"));
try {
  const run = await executeRun(createRun(home, { kind: "suite" }));
  if (run.results.length !== 48 || run.results.some(r => !r.observed || !r.expected || r.mask === null)) {
    throw new Error("Incomplete synthetic run.");
  }
  const cases = run.results.map(({ mask, strategy, expected, observed, verdict, smoke, durationMs }) => ({
    mask, strategy, expected, observed, exact: verdict.exact, smoke, durationMs,
    stagedTree: verdict.tree, originalTree: verdict.expectedTree,
  }));
  writeFileSync(new URL("../site/cases.json", import.meta.url), JSON.stringify({ at: run.started, git: run.git, cases }, null, 2) + "\n");
} finally {
  rmSync(home, { recursive: true, force: true });
}
