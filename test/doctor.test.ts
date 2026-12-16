import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { NightShiftConfig } from "../src/config.ts";
import { prepareDemo, type PreparedDemo } from "../src/demo/demo.ts";
import { doctor, type Check } from "../src/doctor.ts";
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
