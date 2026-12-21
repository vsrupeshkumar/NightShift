import assert from "node:assert/strict";
import { after, test } from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { capture } from "../src/recovery/capture.ts";
import { fixture } from "../src/recovery/experiment.ts";
import { git, line, safePath, scratch } from "../src/recovery/git.ts";
import { readPackage, restore } from "../src/recovery/restore.ts";
import { verify } from "../src/recovery/verify.ts";
import { createRun, executeRun, handover } from "../src/recovery/run.ts";
import { drill } from "../src/recovery/desk.ts";

const home = mkdtempSync(join(tmpdir(), "stillgone-runs-"));
after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));

test("the 48 paired restores distinguish the worktree from the next commit", async () => {
  const dir = createRun(home, { kind: "suite" });
  const run = await executeRun(dir);
  assert.equal(run.results.length, 48);
  assert.ok(run.results.every(r => r.smoke && r.verdict.checks.head));
  assert.deepEqual(handover(run).rows.map(r => [r.exact, r.visible, r.staged, r.returned, r.falseGreen]), [
    [1, 1, 8, 8, 15], [8, 16, 8, 0, 8], [16, 16, 16, 0, 0],
  ]);
  for (const r of run.results) {
    assert.ok(!r.verdict.unexpected.includes("ignored.txt"));
    if (r.strategy === "layered") assert.deepEqual(r.expected, r.observed);
  }
  assert.equal(handover(run).examples.find(e => e.strategy === "flat" && e.field === "index")?.mask, 1);
  assert.equal(handover(run).examples.find(e => e.field === "deletions")?.mask, 4);
  assert.deepEqual(await executeRun(dir), run);
  assert.ok(readFileSync(join(dir, "report.md"), "utf8").includes("23 restores"));
});

test("withholding a layer measures a real difference without mutating the package", async () => {
  const run = await executeRun(createRun(home, { kind: "omissions" }));
  assert.deepEqual(run.results.map(r => r.verdict.exact), [true, false, false, false]);
  assert.deepEqual(run.results[1]?.verdict.indexMismatch, ["price.txt"]);
  assert.deepEqual(run.results[2]?.verdict.returned, ["retired.txt"]);
  assert.deepEqual(run.results[3]?.verdict.draftsLost, ["draft.txt"]);
});

test("staged deletion, staged binary, UTF-8 draft and an independently changed file survive losing the source", () => {
  scratch(root => {
    const repo = join(root, "source");
    const pkg = join(root, "pkg");
    fixture(repo, 3);
    const bytes = Buffer.from([0, 1, 2, 255]);
    unlinkSync(join(repo, "retired.txt"));
    writeFileSync(join(repo, "new file.bin"), bytes);
    git(repo, ["add", "new file.bin", "retired.txt"]);
    const name = "வணக்கம் draft.md";
    writeFileSync(join(repo, name), "hello");
    const index = join(repo, ".git", "index");
    const before = readFileSync(index);
    const contract = capture(repo, pkg, [name]);
    assert.deepEqual(readFileSync(index), before);
    assert.equal(contract.tree, line(repo, "write-tree"));
    rmSync(repo, { recursive: true });
    const dest = join(root, "restored");
    assert.equal(restore(pkg, dest).exact, true);
    assert.equal(line(dest, "remote"), "");
    assert.deepEqual(readFileSync(join(dest, "new file.bin")), bytes);
    assert.equal(readFileSync(join(dest, name), "utf8"), "hello");
    assert.equal(line(dest, "show", ":price.txt"), "120");
    assert.equal(readFileSync(join(dest, "price.txt"), "utf8").trim(), "125");
    assert.ok(!existsSync(join(dest, "retired.txt")));
    writeFileSync(join(dest, "retired.txt"), "unexpected");
    assert.deepEqual(verify(dest, contract).returned, ["retired.txt"]);
    assert.throws(() => restore(pkg, dest), /EEXIST/);
    assert.ok(existsSync(join(dest, "retired.txt")));
  });
});

test("declines ambiguous inputs, aliases, ignored drafts, incomplete packages and existing destinations", () => {
  for (const path of ["../bad", "/bad", ".git/config", "a\\b", "d/.GiT/config", "C:/bad"]) assert.throws(() => safePath(path));
  scratch(root => {
    const repo = join(root, "src");
    const pkg = join(root, "pkg");
    fixture(repo, 0);
    assert.throws(() => capture(repo, pkg, ["ignored.txt"]), /Drafts/);
    assert.throws(() => capture(repo, join(repo, "inside")), /outside/);
    capture(repo, pkg);
    assert.throws(() => capture(repo, pkg), /EEXIST/);
    appendFileSync(join(pkg, "work.json"), " ");
    assert.throws(() => readPackage(pkg), /Damaged/);
    const dest = join(root, "restore");
    assert.throws(() => restore(pkg, dest), /Damaged/);
    assert.ok(!existsSync(dest));
  });
});

test("kill and restart a real worker during strategy two, retaining the first measurement", async () => {
  const result = await drill(home);
  assert.equal(result.reused, 1);
  assert.equal(result.completed, 3);
});
