import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { DEMO_DRILLS, prepareDemo, type PreparedDemo } from "../src/demo/demo.ts";
import { git } from "../src/git.ts";
import { currentNightId, effectStats, loadNight, nightPaths, readDrills, readEffects, type EffectStats, type NightState } from "../src/state.ts";
import { supervise } from "../src/supervisor.ts";
import { crewEnv, tempDir } from "./helpers.ts";

const CLI = resolve(import.meta.dirname, "..", "src", "cli.ts");

/**
 * The hackathon's pull-the-plug test, automated: the supervisor SIGKILLs the crew's whole process group four times and
 * restarts it. The night must finish with the same outcomes as an undisturbed one, and no finished step may run again.
 */
describe("pull the plug four times", () => {
  const base = tempDir("nightshift-plug-");
  let demo: PreparedDemo;
  let code: number;
  let night: NightState;
  let stats: EffectStats;
  let paths: ReturnType<typeof nightPaths>;

  before(async () => {
    demo = await prepareDemo({ seed: 7, baseDir: base, fixDelayMs: 1_000, analysisDelayMs: 1_500 });
    code = await supervise({
      config: demo.config,
      env: crewEnv(demo.env),
      drill: true,
      seed: 7,
      echo: false,
      workerArgv: (id) => [CLI, "start", "--worker", "--config", demo.configPath, "--quiet", ...(id ? ["--night", id] : [])],
      drills: DEMO_DRILLS,
    });
    const id = currentNightId(demo.config);
    assert.ok(id, "the crew started a night");
    paths = nightPaths(demo.config, id);
    night = loadNight(paths.state) as NightState;
    stats = effectStats(readEffects(paths.effects));
  });
  after(() => demo?.simulator.close());

  test("the night still finishes, after four pulls of the plug and four restarts", () => {
    assert.equal(code, 0);
    assert.equal(night.phase, "done");
    assert.equal(readDrills(paths.drills).length, 4);
    assert.equal(night.processes.length, 5);
  });

  test("no finished step ran again", () => {
    assert.deepEqual(stats.finishedRepeated, []);
  });

  test("the two steps caught mid-way ran again, and only those", () => {
    assert.deepEqual(
      stats.inFlightReruns.map((r) => r.step),
      ["fix", "gate"],
    );
  });

  test("finished steps came back from Omega's journal and from their saved results", () => {
    assert.deepEqual(
      stats.replays.map((r) => [r.step, r.by]),
      [
        ["commit", "journal"],
        ["publish", "step-result"],
      ],
    );
    const log = readFileSync(paths.humanLog, "utf8");
    assert.match(log, /Step 5\/8 \(commit\) had finished before the restart; Omega's journal replayed its result/);
    assert.match(log, /Step 6\/8 \(publish\) had finished before the restart, but Omega had not recorded it yet; handed back its saved result/);
  });

  test("the outcomes match an undisturbed night, with one commit per attempt", async () => {
    const outcome: Record<string, [string, number, number]> = {};
    for (const item of night.items) {
      const ahead = await git(demo.repo, ["rev-list", "--count", `main..${item.branch}`], { allowFail: true });
      outcome[item.issue.rule.split(":").pop() as string] = [item.status, item.attempts.length, Number(ahead.stdout.trim() || 0)];
    }
    assert.deepEqual(outcome, { order: ["shipped", 1, 1], S1481: ["shipped", 1, 1], S1126: ["shipped", 1, 1], S3358: ["shipped", 2, 2], S2486: ["rejected", 1, 0] });
  });

  test("the morning report tells the story of each drill", () => {
    const report = readFileSync(paths.reportMd, "utf8");
    assert.match(report, /plugs pulled by drill: 4/);
    assert.match(report, /\*\*Finished steps repeated: 0\.\*\*/);
    assert.match(report, /1 by Omega's journal \(commit\), 1 from the step's saved result \(publish\)/);
  });
});
