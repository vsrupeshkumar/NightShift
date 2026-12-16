import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, test } from "node:test";
import { ConfigError, defaultConfig, loadConfig, readSecrets, vortexEnv } from "../src/config.ts";
import { tempDir, writeFiles } from "./helpers.ts";

const write = (config: unknown): string => {
  const dir = tempDir();
  writeFiles(dir, { "nightshift.config.json": typeof config === "string" ? config : JSON.stringify(config) });
  return dir;
};

describe("loadConfig", () => {
  test("a file overrides the defaults section by section, and paths resolve next to it", () => {
    const dir = write({ sonar: { projectKey: "acme_shop" }, budget: { maxFixes: 3 }, repo: { path: "app" } });
    const { config, source } = loadConfig({ cwd: dir, env: {} });
    assert.equal(source, join(dir, "nightshift.config.json"));
    assert.equal(config.sonar.projectKey, "acme_shop");
    assert.equal(config.sonar.url, "https://sonarcloud.io");
    assert.equal(config.budget.maxFixes, 3);
    assert.equal(config.budget.riskPoints, defaultConfig().budget.riskPoints);
    assert.equal(config.repo.path, join(dir, "app"));
    assert.equal(config.stateDir, join(dir, ".nightshift"));
  });

  test("environment variables fill in what the file leaves out", () => {
    const dir = write({});
    const { config } = loadConfig({ cwd: dir, env: { SONAR_PROJECT_KEY: "from_env", SONAR_HOST_URL: "https://sonar.example.com", NIGHTSHIFT_GITHUB_REPO: "acme/shop", NIGHTSHIFT_MODEL: "anthropic:some-model" } });
    assert.equal(config.sonar.projectKey, "from_env");
    assert.equal(config.sonar.url, "https://sonar.example.com");
    assert.equal(config.repo.github, "acme/shop");
    assert.equal(config.model, "anthropic:some-model");
  });

  test("unknown keys and bad values are refused with every problem listed", () => {
    assert.throws(() => loadConfig({ cwd: write({ sonar: { projectKey: "k" }, colour: "blue" }), env: {} }), /Unknown setting "colour"/);
    assert.throws(() => loadConfig({ cwd: write({ sonar: { projectKey: "k", typo: 1 } }), env: {} }), /Unknown setting "sonar.typo"/);
    assert.throws(() => loadConfig({ cwd: write({ sonar: "nope" }), env: {} }), /"sonar" must be an object/);
    assert.throws(() => loadConfig({ cwd: write("{ not json"), env: {} }), /is not valid JSON/);
    assert.throws(() => loadConfig({ cwd: write("[1]"), env: {} }), /must hold a JSON object/);
    const error = (() => {
      try {
        loadConfig({
          cwd: write({ sonar: { projectKey: "" }, publish: { mode: "github" }, budget: { riskPoints: 0 }, rules: { benchBelow: 2 }, night: { end: "late" }, model: "gpt" }),
          env: {},
        });
      } catch (caught) {
        return caught as Error;
      }
      return null;
    })();
    assert.ok(error instanceof ConfigError);
    for (const problem of ["sonar.projectKey is required", 'publish.mode "github" needs repo.github', "budget.riskPoints must be a positive number", "rules.benchBelow", "night.end", "model must be"]) {
      assert.match(error.message, new RegExp(problem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    }
  });

  test("the example config in the repository loads as it is, for a GitHub night", () => {
    const example = join(import.meta.dirname, "..", "nightshift.config.example.json");
    const { config } = loadConfig({ configPath: example, env: {} });
    assert.equal(config.publish.mode, "github");
    assert.equal(config.repo.github, "your-org/your-repo");
    assert.equal(config.repo.githubApiUrl, "https://api.github.com");
    assert.equal(config.simulated, false);
    assert.deepEqual(config.checks.setup, ["npm", "ci"]);
  });

  test("an explicit config path must exist; the default may not", () => {
    assert.throws(() => loadConfig({ cwd: tempDir(), configPath: "missing.json", env: {} }), /No config file/);
    assert.throws(() => loadConfig({ cwd: tempDir(), env: {} }), /sonar.projectKey is required/);
    assert.equal(loadConfig({ cwd: tempDir(), env: { SONAR_PROJECT_KEY: "k" } }).source, "defaults");
  });
});

describe("secrets", () => {
  test("tokens come from the environment only, trimmed, with GH_TOKEN as a fallback", () => {
    assert.deepEqual(readSecrets({ SONAR_TOKEN: " s3cret ", GH_TOKEN: "gh" }), { sonarToken: "s3cret", githubToken: "gh" });
    assert.deepEqual(readSecrets({ GITHUB_TOKEN: "", GH_TOKEN: "" }), { sonarToken: null, githubToken: null });
  });

  test("Vortex variables follow the SonarQube host", () => {
    const base = { ...defaultConfig(), sonar: { ...defaultConfig().sonar, projectKey: "acme_shop", organization: "acme" } };
    const secrets = { sonarToken: "tok", githubToken: null };
    assert.deepEqual(vortexEnv(base, secrets, {}), { TIRION_VORTEX_TOKEN: "tok", TIRION_VORTEX_PROJECT: "acme_shop", TIRION_VORTEX_CLOUD: "eu", TIRION_VORTEX_ORGANIZATION: "acme" });
    const us = { ...base, sonar: { ...base.sonar, url: "https://sonarqube.us" } };
    assert.equal(vortexEnv(us, secrets, {}).TIRION_VORTEX_CLOUD, "us");
    const server = { ...base, sonar: { ...base.sonar, url: "https://sonar.internal.example" } };
    assert.equal(vortexEnv(server, secrets, {}).TIRION_VORTEX_SERVER_URL, "https://sonar.internal.example");
    // Nothing when Vortex is off, the night is simulated, Tirion already has a token, or there is no token to give.
    assert.deepEqual(vortexEnv({ ...base, tirion: { ...base.tirion, vortex: false } }, secrets, {}), {});
    assert.deepEqual(vortexEnv({ ...base, simulated: true }, secrets, {}), {});
    assert.deepEqual(vortexEnv(base, secrets, { TIRION_VORTEX_TOKEN: "own" }), {});
    assert.deepEqual(vortexEnv(base, { sonarToken: null, githubToken: null }, {}), {});
  });
});
