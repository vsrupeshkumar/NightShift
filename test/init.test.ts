import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { detectRepo, githubName, properties } from "../src/detect.ts";
import { configFor, init, initText, KEYS } from "../src/init.ts";
import { makeRepo, tempDir } from "./helpers.ts";

const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" });

test("githubName reads every form of a GitHub remote, and nothing else", () => {
  assert.equal(githubName("git@github.com:acme/shop.git"), "acme/shop");
  assert.equal(githubName("https://github.com/acme/shop"), "acme/shop");
  assert.equal(githubName("https://x-access-token@github.com/acme/my.repo.git"), "acme/my.repo");
  assert.equal(githubName("ssh://git@github.com/acme/shop.git/"), "acme/shop");
  assert.equal(githubName("https://gitlab.com/acme/shop.git"), null);
  assert.equal(githubName(null), null);
});

test("properties reads key=value lines and skips comments", () => {
  assert.deepEqual(properties("# c\nsonar.projectKey=a_b\n! c\nsonar.organization : a\n\nbad\n"), { "sonar.projectKey": "a_b", "sonar.organization": "a" });
});

test("a Node repository on GitHub tells its name, branch, SonarQube project and commands", async () => {
  const { dir } = await makeRepo({ "package.json": JSON.stringify({ scripts: { test: "node --test" } }), "pnpm-lock.yaml": "" });
  git(dir, "remote", "add", "origin", "git@github.com:Acme/Shop.git");
  const found = detectRepo(dir);
  assert.equal(found.github, "Acme/Shop");
  assert.equal(found.baseBranch, "main");
  assert.deepEqual(found.sonar, { url: null, organization: "acme", projectKey: "Acme_Shop" });
  assert.deepEqual(found.setup, ["pnpm", "install", "--frozen-lockfile"]);
  assert.deepEqual(found.test, ["pnpm", "test"]);
  assert.ok(found.notes.some((n) => n.includes("from the origin remote")));
});

test("sonar-project.properties wins over the GitHub guess, and npm's placeholder test is not a test", async () => {
  const { dir } = await makeRepo({
    "package.json": JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }),
    "sonar-project.properties": "sonar.projectKey=real_key\nsonar.organization=real-org\nsonar.host.url=https://sonar.example.com\n",
  });
  git(dir, "remote", "add", "origin", "https://github.com/acme/shop.git");
  const found = detectRepo(dir);
  assert.deepEqual(found.sonar, { url: "https://sonar.example.com", organization: "real-org", projectKey: "real_key" });
  assert.equal(found.test, null);
  assert.equal(found.setup, null);
});

test("other languages get their usual test command; a missing folder gives nothing", async () => {
  const go = await makeRepo({ "go.mod": "module x\n" });
  assert.deepEqual(detectRepo(go.dir).test, ["go", "test", "./..."]);
  const py = await makeRepo({ "requirements.txt": "pytest\n" });
  assert.deepEqual(detectRepo(py.dir).test, ["python", "-m", "pytest"]);
  assert.deepEqual(detectRepo(py.dir).setup, ["python", "-m", "pip", "install", "-r", "requirements.txt"]);
  const nowhere = detectRepo(join(tempDir(), "missing"));
  assert.equal(nowhere.github, null);
  assert.deepEqual(nowhere.notes, []);
});

test("loadConfig fills what the file leaves out from the repository, and the file and environment still win", async () => {
  const { dir } = await makeRepo({ "package.json": JSON.stringify({ scripts: { test: "vitest" } }), "yarn.lock": "" });
  git(dir, "remote", "add", "origin", "git@github.com:acme/shop.git");
  const env = { NIGHTSHIFT_REPO_PATH: dir };
  const found = loadConfig({ cwd: tempDir(), env });
  assert.equal(found.config.repo.github, "acme/shop");
  assert.equal(found.config.sonar.projectKey, "acme_shop");
  assert.deepEqual(found.config.checks.test, ["yarn", "test"]);

  const cwd = tempDir();
  writeFileSync(join(cwd, "nightshift.config.json"), JSON.stringify({ repo: { path: dir }, checks: { test: ["make", "check"] } }));
  const mine = loadConfig({ cwd, env: { SONAR_PROJECT_KEY: "from_env" } });
  assert.deepEqual(mine.config.checks.test, ["make", "check"]);
  assert.equal(mine.config.sonar.projectKey, "from_env");
  assert.deepEqual(mine.config.checks.setup, ["yarn", "install", "--frozen-lockfile"]);

  const off = loadConfig({ cwd, env: { SONAR_PROJECT_KEY: "k", NIGHTSHIFT_DETECT: "0" } });
  assert.equal(off.config.repo.github, null);
});

test("init writes a config the loader accepts, a private .env of every key, and keeps .env out of git", async () => {
  const { dir } = await makeRepo({ "package.json": JSON.stringify({ scripts: { test: "node --test" } }), "package-lock.json": "{}" });
  git(dir, "remote", "add", "origin", "git@github.com:acme/shop.git");
  const result = init({ cwd: dir, env: { SONAR_TOKEN: "x" } });
  const config = JSON.parse(readFileSync(join(dir, "nightshift.config.json"), "utf8"));
  assert.deepEqual(config, { repo: { path: ".", baseBranch: "main", github: "acme/shop" }, sonar: { organization: "acme", projectKey: "acme_shop" }, checks: { setup: ["npm", "ci"], test: ["npm", "test"] }, publish: { mode: "github" } });
  const loaded = loadConfig({ cwd: dir, env: {} });
  assert.equal(loaded.config.publish.mode, "github");
  const dotenv = readFileSync(join(dir, ".env"), "utf8");
  for (const key of KEYS) assert.match(dotenv, new RegExp(`^${key.name}=$`, "m"));
  if (process.platform === "win32") assert.equal(existsSync(join(dir, ".env")), true);
  else assert.equal(statSync(join(dir, ".env")).mode & 0o777, 0o600);
  assert.match(readFileSync(join(dir, ".gitignore"), "utf8"), /^\.env$/m);
  assert.equal(result.keys.find((k) => k.key.name === "SONAR_TOKEN")?.set, true);

  const again = init({ cwd: dir, env: {} });
  assert.equal(again.wrote.length, 0, "nothing is overwritten, and .gitignore is not touched twice");
  assert.equal(again.kept.length, 2);
  const text = initText(again);
  assert.match(text, /✗ SONAR_TOKEN/);
  assert.match(text, /https:\/\/sonarcloud\.io\/account\/security/);
  assert.match(text, /Then, by hand:/);
  assert.equal(existsSync(join(dir, ".env")), true);
});

test("a repository init cannot read still gets a config that says what to fill in", () => {
  const dir = tempDir();
  const config = configFor(detectRepo(dir), ".");
  assert.deepEqual(config, { repo: { path: "." }, sonar: { projectKey: "" }, publish: { mode: "local" } });
  const text = initText(init({ cwd: dir, env: {} }));
  assert.match(text, /no SonarQube project/);
  assert.match(text, /no test command/);
  assert.throws(() => init({ cwd: dir, repo: "nope", env: {} }), /No folder/);
});
