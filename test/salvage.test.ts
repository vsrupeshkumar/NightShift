import assert from "node:assert/strict";
import { test } from "node:test";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { artifacts, capture } from "../src/recovery/capture.ts";
import { fixture } from "../src/recovery/experiment.ts";
import { git, line, scratch } from "../src/recovery/git.ts";
import { example } from "../src/recovery/rescue-example.ts";
import { restore } from "../src/recovery/restore.ts";
import { minimumCover, salvage } from "../src/recovery/salvage.ts";

test("the minimum sources and irreplaceable copy agree with all 16 actual dropout trials", () => {
  scratch(root => {
    const input = example(root);
    const before = readFileSync(join(input.target, "work.json"));
    const saved = join(root, "rebuilt");
    const proof = salvage(input, saved);
    assert.equal(proof.status, "verified");
    assert.equal(proof.saved, true);
    assert.deepEqual(proof.minimum, [[1, 2], [1, 3]]);
    assert.deepEqual(proof.essential, [1]);
    assert.equal(proof.rows[0]?.via?.path, "approved.txt");
    assert.ok(proof.rows.every(r => r.candidates.every(w => w.source !== 4)));
    assert.deepEqual(readFileSync(join(input.target, "work.json")), before);
    assert.ok(!existsSync(join(input.target, "index.json")));
    const dest = join(root, "checkout");
    assert.equal(restore(saved, dest).exact, true);
    assert.equal(line(dest, "show", ":price.txt"), "120");
    assert.equal(readFileSync(join(dest, "price.txt"), "utf8"), "125\n");
    assert.ok(!existsSync(join(dest, "retired.txt")));
    assert.equal(line(dest, "write-tree"), proof.expectedTree);
    let count = 0;
    for (let mask = 0; mask < 16; mask++) {
      const sources = input.sources.filter((_, i) => mask & (1 << i));
      const expected = proof.minimum.some(set => set.every(id => mask & (1 << (id - 1))));
      const dest = join(root, "candidate-" + mask);
      const actual = salvage({ ...input, sources }, dest);
      assert.equal(actual.status === "verified", expected, "subset " + mask);
      assert.equal(existsSync(dest), expected);
      if (actual.saved) count++;
      else assert.ok(actual.missing > 0);
    }
    assert.equal(count, proof.sufficient);
    assert.equal(count, 6);
  });
});

test("recovers from a separate contract, a loose bundle, renamed binary and zero-byte draft", () => {
  scratch(root => {
    const repo = join(root, "app"), target = join(root, "damaged"), mirror = join(root, "mirror");
    const bin = Buffer.from([0, 255, 34, 0, 7]);
    fixture(repo, 0);
    writeFileSync(join(repo, "बीटा.bin"), bin);
    git(repo, ["rm", "--quiet", "retired.txt"]);
    git(repo, ["add", "बीटा.bin"]);
    writeFileSync(join(repo, "empty.txt"), "");
    capture(repo, target, ["empty.txt"]);
    rmSync(repo, { recursive: true });
    const backup = artifacts.map(name => readFileSync(join(target, name)));
    mkdirSync(mirror);
    copyFileSync(join(target, "history.bundle"), join(mirror, "history.bundle"));
    for (const name of artifacts) unlinkSync(join(target, name));
    const fragment = join(root, "other.bin"), empty = join(root, "zero");
    writeFileSync(fragment, bin);
    writeFileSync(empty, "");
    const sources = [{ kind: "file" as const, path: fragment }, { kind: "file" as const, path: empty }];
    const blocked = salvage({ target, sources });
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.rows[0]?.layer, "history.bundle");
    const out = join(root, "fixed");
    const result = salvage({ target, sources: [...sources, { kind: "snapshot", path: mirror }] }, out);
    assert.deepEqual(result.essential, [1, 2, 3]);
    assert.equal(result.saved, true);
    assert.deepEqual(artifacts.map(name => readFileSync(join(out, name))), backup);
  });
});

test("a renamed HEAD blob and recorded deletion need no additional copy", () => {
  scratch(root => {
    const repo = join(root, "app"), target = join(root, "damaged");
    fixture(repo, 0);
    git(repo, ["mv", "retired.txt", "new.txt"]);
    unlinkSync(join(repo, "price.txt"));
    capture(repo, target);
    for (const file of ["index.json", "work.json", "drafts.json"]) unlinkSync(join(target, file));
    const result = salvage({ target, sources: [] });
    assert.equal(result.status, "verified");
    assert.equal(result.saved, false);
    assert.equal(result.rows[0]?.via?.from, "HEAD");
    assert.deepEqual(result.minimum, [[]]);
  });
});

test("duplicate, altered and mismatched inputs never publish a misleading rescue", () => {
  scratch(root => {
    const input = example(root);
    const dest = join(root, "protected");
    mkdirSync(dest);
    writeFileSync(join(dest, "keep"), "unchanged");
    assert.throws(() => salvage(input, dest), /EEXIST/);
    assert.equal(readFileSync(join(dest, "keep"), "utf8"), "unchanged");
    assert.throws(() => salvage(input, join(input.target, "nested")), /outside/);
    assert.throws(() => salvage({ ...input, sources: [input.sources[0]!, input.sources[0]!] }), /distinct/);
    const privateName = join(root, ".env");
    writeFileSync(privateName, "test marker");
    assert.throws(() => salvage({ ...input, sources: [{ kind: "file", path: privateName }] }), /Sensitive filenames/);
    const path = join(input.target, "contract.json");
    const c = JSON.parse(readFileSync(path, "utf8"));
    c.artifacts["index.json"].sha256 = "0".repeat(64);
    writeFileSync(path, JSON.stringify(c));
    const out = join(root, "out");
    assert.throws(() => salvage(input, out), /original digest/);
    assert.equal(existsSync(out), false);
    c.index[0].path = "../outside";
    writeFileSync(path, JSON.stringify(c));
    assert.throws(() => salvage(input, out), /unsafe/);
    assert.equal(existsSync(out), false);
  });
});

test("exact cover handles ties, indispensable inputs, duplicate needs, and a greedy trap", () => {
  assert.deepEqual(minimumCover([3, 3, 5, 5, 2, 4], 3).minimum, [[2, 3]]);
  assert.deepEqual(minimumCover([1, 6], 3).minimum, [[1, 2], [1, 3]]);
  assert.deepEqual(minimumCover([1, 6], 3).essential, [1]);
  assert.deepEqual(minimumCover([0], 0).minimum, []);
  assert.equal(minimumCover([255], 8).sufficient, 255);
  assert.throws(() => minimumCover([1], 9));
  assert.throws(() => minimumCover([4], 2));
});
