import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { defaultConfig } from "../src/config.ts";
import { branchName, changesSince, commitOnce, diffSince, git, gitAuthEnv, GitError, prepareWorktree, resolveBase, revParse, safeName } from "../src/git.ts";
import { inspect, runCommand, scopeProblems, scrubbedEnv, summarizeTests } from "../src/inspector.ts";
import { crewEnv, makeRepo, tempDir } from "./helpers.ts";

const author = { name: "Night Shift", email: "night-shift@example.invalid" };

describe("git", () => {
  test("names are safe for branches and files", () => {
    assert.equal(branchName("2026-12-17", "javascript:S1481", "AZns-Demo/01"), "night-shift/2026-12-17/S1481-Demo01");
    assert.equal(branchName("n", "r", "---"), "night-shift/n/r-issue");
    assert.equal(safeName("AZ:1/x y"), "AZ_1_x_y");
  });

  test("the token reaches git as a header, only for an https remote", () => {
    const env = gitAuthEnv("t0ken", "https://github.com/acme/shop.git");
    assert.equal(env.GIT_CONFIG_COUNT, "1");
    assert.ok(Object.values(env).some((v) => v.includes("AUTHORIZATION: basic ")));
    assert.ok(!Object.values(env).some((v) => v.includes("t0ken")), "the raw token is never in the environment");
    assert.deepEqual(gitAuthEnv(null, "https://github.com/acme/shop.git"), {});
    assert.deepEqual(gitAuthEnv("t0ken", "git@github.com:acme/shop.git"), {});
  });

  test("worktree, changes, diff and a commit that is made once even after a restart", async () => {
    const { dir, sha } = await makeRepo({ "src/a.js": "const a = 1;\n", "img.bin": "\u0000\u0001" });
    assert.equal(await revParse(dir, "main"), sha);
    assert.equal(await revParse(dir, "no-such-ref"), null);
    const base = await resolveBase(dir, "origin", "main", {});
    assert.deepEqual(base, { ref: "main", sha });
    const work = join(tempDir(), "wt");
    await prepareWorktree(dir, work, "night-shift/n/S1-x", sha);
    writeFileSync(join(work, "src/a.js"), "const a = 2;\nexport { a };\n");
    writeFileSync(join(work, "new.js"), "x\n");
    const changes = await changesSince(work, sha);
    assert.deepEqual(
      changes.map((c) => [c.path, c.added, c.removed]),
      [
        ["new.js", 1, 0],
        ["src/a.js", 2, 1],
      ],
    );
    assert.match(await diffSince(work, sha), /\+const a = 2;/);
    const trailers = { "Night-Shift-Run": "n/K1/a1", "Sonar-Issue": "K1" };
    const first = await commitOnce(work, "Fix S1", trailers, author);
    assert.equal(first.created, true);
    const second = await commitOnce(work, "Fix S1", trailers, author);
    assert.deepEqual(second, { sha: first.sha, created: false }, "the commit from before a restart is reused, not made twice");
    assert.match((await git(work, ["log", "-1", "--format=%an <%ae>%n%B"])).stdout, /Night Shift <night-shift@example.invalid>[\s\S]*Night-Shift-Run: n\/K1\/a1/);
    // Preparing the same worktree again resets it to the requested start, as a restart does.
    writeFileSync(join(work, "src/a.js"), "scribbled\n");
    await prepareWorktree(dir, work, "night-shift/n/S1-x", first.sha);
    assert.equal(readFileSync(join(work, "src/a.js"), "utf8"), "const a = 2;\nexport { a };\n");
  });

  test("a failing git command raises GitError unless allowed to fail", async () => {
    const { dir } = await makeRepo({ "a.txt": "a\n" });
    await assert.rejects(git(dir, ["checkout", "no-such-branch"]), GitError);
    assert.notEqual((await git(dir, ["checkout", "no-such-branch"], { allowFail: true })).code, 0);
  });
});

describe("inspector", () => {
  const guard = defaultConfig().guard;
  const change = (path: string, added = 1, removed = 1, binary = false) => ({ path, added, removed, binary });

  test("the scope guard", () => {
    assert.deepEqual(scopeProblems([change("src/a.js")], "src/a.js", guard), []);
    assert.deepEqual(scopeProblems([], "src/a.js", guard), ["Tirion changed nothing"]);
    const many = scopeProblems([change("src/a.js", 30, 20), change("test/a.test.js"), change(".github/workflows/ci.yml"), change("logo.png", 0, 0, true)], "src/a.js", guard);
    assert.equal(many.length, 6);
    assert.match(many.join("\n"), /protected paths \(\.github\/workflows\/ci\.yml\)/);
    assert.match(many.join("\n"), /edited tests \(test\/a\.test\.js\)/);
    assert.match(many.join("\n"), /changed files beyond src\/a\.js/);
    assert.match(many.join("\n"), /binary files \(logo\.png\)/);
    assert.match(many.join("\n"), /changed 4 files; the limit is 1/);
    assert.match(many.join("\n"), /changed 54 lines; the limit is 40/);
    // A fix for an issue in a test file may edit that test file.
    assert.deepEqual(scopeProblems([change("test/a.test.js")], "test/a.test.js", guard), []);
  });

  test("test output is summarized for the common runners", () => {
    assert.equal(summarizeTests("ℹ tests 8\nℹ pass 7\nℹ fail 1\n", 1), "7 passed, 1 failed");
    assert.equal(summarizeTests("# pass 3\n# fail 0\n", 0), "3 passed, 0 failed");
    assert.equal(summarizeTests("Tests:       2 failed, 10 passed, 12 total", 1), "10 passed, 2 failed");
    assert.equal(summarizeTests("===== 1 failed, 4 passed in 0.1s =====", 1), "4 passed, 1 failed");
    assert.equal(summarizeTests("===== 4 passed in 0.1s =====", 0), "4 passed, 0 failed");
    assert.equal(summarizeTests("ok", 0), "exit 0");
    assert.equal(summarizeTests("", null), "exit signal");
  });

  test("code the crew did not write runs without secrets", async () => {
    const env = scrubbedEnv({ PATH: "/bin", GITHUB_TOKEN: "x", MY_API_KEY: "y", DB_PASSWORD: "z", HOME: "/h" });
    assert.deepEqual(env, { PATH: "/bin", HOME: "/h", CI: "true" });
    const dir = tempDir();
    const run = await runCommand(dir, [process.execPath, "-e", "console.log(process.env.SONAR_TOKEN ?? 'none')"], 30, { ...process.env, SONAR_TOKEN: "secret" });
    assert.equal(run.passed, true);
    assert.match(run.tail, /none/);
    const missing = await runCommand(dir, ["no-such-test-runner-nightshift"], 30);
    assert.equal(missing.passed, false);
    assert.match(missing.summary, /could not start/);
    await assert.rejects(runCommand(dir, [], 30), /No command/);
  });

  test("a change is accepted only when it is in scope and the tests still pass", async () => {
    const { dir, sha } = await makeRepo({
      "package.json": '{ "type": "module" }\n',
      "src/a.js": "export const a = () => 1;\n",
      "test/a.test.js": "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { a } from '../src/a.js';\ntest('a', () => assert.equal(a(), 1));\n",
    });
    const config = { ...defaultConfig(), checks: { setup: null, test: [process.execPath, "--test"], timeoutSeconds: 60 } };
    const env = crewEnv(process.env);
    const good = join(tempDir(), "good");
    await prepareWorktree(dir, good, "b1", sha);
    writeFileSync(join(good, "src/a.js"), "export const a = () => 2 - 1;\n");
    const accepted = await inspect({ worktree: good, sinceSha: sha, issuePath: "src/a.js", config, env });
    assert.equal(accepted.accepted, true, accepted.reasons.join("; "));
    const bad = join(tempDir(), "bad");
    await prepareWorktree(dir, bad, "b2", sha);
    writeFileSync(join(bad, "src/a.js"), "export const a = () => 2;\n");
    const rejected = await inspect({ worktree: bad, sinceSha: sha, issuePath: "src/a.js", config, env });
    assert.equal(rejected.accepted, false);
    assert.match(rejected.reasons.join("; "), /green to red/);
  });
});
