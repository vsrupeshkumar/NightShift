import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultConfig, type NightShiftConfig } from "../src/config.ts";
import { renderBrief, type Job } from "../src/workflow.ts";

const job: Job = {
  night: "2026-12-16",
  runId: "2026-12-16/K1/a1",
  attempt: 1,
  issue: {
    key: "K1",
    rule: "javascript:S1481",
    severity: "MINOR",
    type: "CODE_SMELL",
    path: "src/cart.js",
    line: 2,
    message: "Remove the declaration of the unused 'currency' variable.",
    effortMinutes: 5,
    tags: [],
    createdAt: "2026-12-01T00:00:00Z",
  },
  branch: "night-shift/2026-12-16/S1481-K1",
  worktree: "/tmp/worktree",
  baseSha: "a".repeat(40),
  startSha: "a".repeat(40),
  repairOf: [],
  pr: null,
};
const rule = { name: "Unused local variables should be removed", description: "An unused variable is dead weight." };
const config: NightShiftConfig = { ...defaultConfig(), sonar: { ...defaultConfig().sonar, projectKey: "acme_shop" } };

test("Tirion's brief names the issue, the code, the limits and what it must not do", () => {
  const brief = renderBrief(job, rule, "const currency = 'EUR';", config);
  assert.match(brief, /^<!-- nightshift-brief \{"issueKey":"K1","rule":"javascript:S1481","path":"src\/cart.js","line":2,"attempt":1,"repairOf":\[\]\} -->/);
  assert.match(brief, /- Issue: `javascript:S1481` \(MINOR CODE_SMELL\): Remove the declaration/);
  assert.match(brief, /- Where: `src\/cart.js` line 2/);
  assert.match(brief, /```\nconst currency = 'EUR';\n```/);
  assert.match(brief, /Change only `src\/cart.js`\. Do not edit tests, lockfiles, CI or SonarQube settings\./);
  assert.match(brief, /Keep the change under 40 changed lines\./);
  assert.match(brief, /The tests \(`npm test`\) must still pass\./);
  assert.match(brief, /Do not commit, push or open a pull request\./);
});

test("on a real night Tirion is told to check its work with SonarQube through Vortex", () => {
  assert.match(renderBrief(job, rule, "", config), /## Check your work with SonarQube\n\nYou can reach SonarQube \(project `acme_shop`\) through Vortex\./);
  assert.doesNotMatch(renderBrief(job, rule, "", { ...config, simulated: true }), /Vortex/, "the demo has no SonarQube for Tirion to reach");
  assert.doesNotMatch(renderBrief(job, rule, "", { ...config, tirion: { ...config.tirion, vortex: false } }), /Vortex/);
});

test("a repair brief lists what SonarQube found in the previous attempt", () => {
  // After a failed gate the worktree starts from the previous attempt's commit.
  const repair = renderBrief(
    { ...job, attempt: 2, startSha: "b".repeat(40), repairOf: [{ rule: "javascript:S3504", path: "src/cart.js", line: 2, message: "Unexpected var, use let or const instead." }] },
    rule,
    "",
    config,
  );
  assert.match(repair, /## SonarQube found new issues in your previous attempt\n\nFix these as well, without undoing the original fix:\n\n- `javascript:S3504` at `src\/cart.js:2`: Unexpected var, use let or const instead\./);
});

test("a repair after the analyzer turned an attempt down says nothing of it was kept", () => {
  // The analyzer's rejection keeps nothing, so the worktree starts from the base again.
  const repair = renderBrief(
    { ...job, attempt: 2, repairOf: [{ rule: "javascript:S2737", path: "src/cart.js", line: 9, message: 'Add logic to this catch clause or eliminate it and rethrow the exception automatically.' }] },
    rule,
    "",
    config,
  );
  assert.match(repair, /## Your previous attempt was not kept\n\nSonarSource's analyzer on this machine found these issues in it/);
  assert.match(repair, /- `javascript:S2737` at `src\/cart.js:9`/);
  assert.doesNotMatch(repair, /without undoing the original fix/);
});
