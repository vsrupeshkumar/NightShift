import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { NightShiftConfig } from "../src/config.ts";
import { prepareDemo, type PreparedDemo } from "../src/demo/demo.ts";
import { doctor, type Check, tirionModelCheck } from "../src/doctor.ts";
import { tempDir } from "./helpers.ts";

const NO_SECRETS = { sonarToken: null, githubToken: null } as const;

function byName(checks: readonly Check[]): Map<string, Check> {
  return new Map(checks.map((check) => [check.name, check]));
}

describe("doctor", () => {
  const base = tempDir("nightshift-doctor-");
  let demo: PreparedDemo;

  before(async () => {
    demo = await prepareDemo({ seed: 7, baseDir: base, fixDelayMs: 50, analysisDelayMs: 50 });
  });
  after(async () => {
    await demo?.simulator.close();
  });

  test("the keyless demo setup has no failures, only warnings for what the demo simulates", async () => {
    const checks = byName(await doctor(demo.config, NO_SECRETS, {}));
    for (const name of ["Node.js", "git", "Repository", "Base branch", "Tirion", "SonarQube project", "Scribe's model"]) {
      assert.equal(checks.get(name)?.level, "ok", `${name}: ${checks.get(name)?.detail}`);
    }
    assert.match(checks.get("Tirion")?.detail ?? "", /tirion-standin 1\.0\.0/);
    assert.equal(checks.get("SONAR_TOKEN")?.level, "warn");
    assert.equal(checks.get("Publish mode")?.level, "warn");
    assert.equal(checks.get("Morning delivery")?.level, "warn");
    assert.equal(checks.has("Tirion's SonarQube (Vortex)"), false, "a simulated night does not ask Tirion about Vortex");
  });

  test("a real night names every missing piece without printing a value", async () => {
    const config: NightShiftConfig = {
      ...demo.config,
      simulated: false,
      publish: { ...demo.config.publish, mode: "github" },
      repo: { ...demo.config.repo, github: null },
      model: "anthropic:claude-sonnet",
    };
    const webhook = "https://hooks.example.invalid/not-a-real-hook";
    const checks = byName(await doctor(config, NO_SECRETS, { [config.report.slackWebhookEnv]: webhook }));
    assert.equal(checks.get("Tirion's SonarQube (Vortex)")?.level, "warn");
    assert.equal(checks.get("SONAR_TOKEN")?.level, "fail");
    assert.equal(checks.get("repo.github")?.level, "fail");
    assert.equal(checks.get("GITHUB_TOKEN")?.level, "fail");
    assert.equal(checks.has("GitHub access"), false, "no token, so GitHub is not called");
    assert.equal(checks.get("Scribe's model")?.level, "warn");
    assert.match(checks.get("Scribe's model")?.detail ?? "", /ANTHROPIC_API_KEY not set; Scribe will use the offline writer/);
    assert.deepEqual(checks.get("Morning delivery"), { level: "ok", name: "Morning delivery", detail: "Slack" });
    assert.ok(![...checks.values()].some((check) => check.detail.includes(webhook)), "the webhook URL is never shown");
  });

  test("a folder that is not a repository and a Tirion that does not run both fail", async () => {
    const config: NightShiftConfig = {
      ...demo.config,
      repo: { ...demo.config.repo, path: tempDir("nightshift-not-a-repo-") },
      tirion: { ...demo.config.tirion, command: "/nonexistent/tirion", args: [] },
      model: "ollama:llama3",
    };
    const checks = byName(await doctor(config, NO_SECRETS, {}));
    assert.equal(checks.get("Repository")?.level, "fail");
    assert.equal(checks.has("Base branch"), false);
    assert.equal(checks.get("Tirion")?.level, "fail");
    assert.match(checks.get("Tirion")?.detail ?? "", /did not run\. Install it from tirioncode\.com/);
    assert.deepEqual(checks.get("Scribe's model"), { level: "warn", name: "Scribe's model", detail: "ollama:llama3" });
  });
});

describe("Tirion's model check", () => {
  test("Tirion 0.4 with no provider set up fails; a provider with a credential passes; unreadable output only warns", () => {
    const real = readFileSync(join(import.meta.dirname, "fixtures", "tirion-0.4-auth-status.json"), "utf8");
    const none = tirionModelCheck(real);
    assert.equal(none.level, "fail");
    assert.match(none.detail, /tirion auth set <provider>/);
    // The same report with one credential added: the source name here is made up, any source counts.
    const withKey = JSON.parse(real) as { data: { statuses: Record<string, unknown>[] } };
    withKey.data.statuses[0] = { ...withKey.data.statuses[0], effective_source: "stored" };
    assert.deepEqual(tirionModelCheck(JSON.stringify(withKey)), { level: "ok", detail: "anthropic (stored)" });
    assert.equal(tirionModelCheck(null).level, "warn");
    assert.equal(tirionModelCheck("not json").level, "warn");
    assert.equal(tirionModelCheck('{"data":{}}').level, "warn");
  });
});
