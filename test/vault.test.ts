import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { capture } from "../src/recovery/capture.ts";
import { fixture } from "../src/recovery/experiment.ts";
import { digest, line, scratch } from "../src/recovery/git.ts";
import { restore } from "../src/recovery/restore.ts";
import { damage, demoVault, spoil } from "../src/vault/drill.ts";
import { layers, newKey, stripeSize } from "../src/vault/format.ts";
import { protect, recover } from "../src/vault/vault.ts";
import { VaultLab } from "../src/vault/lab.ts";

test("all eight availability masks agree with fresh Git recovery and exact three-role minimums", () => {
  scratch(root => {
    const v = demoVault(root);
    assert.deepEqual(v.receipt.minimum, [["A", "B"], ["A", "C"], ["B", "C"]]);
    assert.ok(v.receipt.storedBytes < v.receipt.bytes * 2);
    assert.match(v.receipt.warning, /filesystem/);
    assert.ok(!existsSync(join(root, "source")));
    for (let mask = 0; mask <= 7; mask++) {
      const proof = recover(v, { kind: "check", mask });
      const enough = [3, 5, 6, 7].includes(mask);
      assert.equal(proof.status === "verified", enough);
      assert.equal(proof.tree, enough ? v.receipt.tree : null);
      assert.equal(proof.missing, enough ? 0 : proof.total);
    }
    const output = join(root, "work");
    const pair = { key: v.key, parts: [v.parts[2]!, v.parts[1]!] };
    recover(pair, { kind: "restore", to: output });
    assert.equal(line(output, "write-tree"), v.receipt.tree);
    assert.equal(line(output, "show", ":price.txt"), "120");
    assert.equal(readFileSync(join(output, "price.txt"), "utf8"), "125\n");
    assert.equal(statSync(join(output, "design.bin")).size, 256 * 1024);
    assert.equal(existsSync(join(output, "retired.txt")), false);
    assert.equal(line(output, "remote"), "");
    assert.throws(() => recover(pair, { kind: "restore", to: output }), /EEXIST/);
    assert.equal(line(output, "write-tree"), v.receipt.tree);
  });
});

test("zero intact parts can reproduce the staged tree, heal into a fresh generation, then block on a second loss at one offset", () => {
  scratch(root => {
    const v = demoVault(root);
    damage(v, "scattered");
    const before = v.parts.map(p => digest(readFileSync(p)));
    const proof = recover(v, { kind: "heal", stores: v.stores });
    assert.equal(proof.status, "verified");
    assert.equal(proof.fragile, 3);
    assert.deepEqual(proof.completeParts, []);
    assert.deepEqual(proof.essential, ["A", "B", "C"]);
    assert.ok("replacement" in proof);
    assert.notEqual(proof.replacement.generation, proof.generation);
    assert.deepEqual(proof.replacement.completeParts, ["A", "B", "C"]);
    assert.deepEqual(v.parts.map(p => digest(readFileSync(p))), before);
    assert.equal(recover({ key: v.key, parts: proof.replacement.parts.slice(0, 2) }).tree, v.receipt.tree);
    assert.throws(() => recover({ key: v.key, parts: [v.parts[0]!, proof.replacement.parts[1]!] }), /Mixed snapshots/);
    spoil(v, 0, "drafts.json", 1);
    const out = join(root, "blocked");
    const blocked = recover(v, { kind: "restore", to: out });
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.missing, 1);
    assert.deepEqual(blocked.details.at(-1)?.gaps, [{ offset: stripeSize, bytes: stripeSize, surviving: ["B"] }]);
    assert.equal(existsSync(out), false);
    assert.deepEqual(readdirSync(v.stores[0]!).length, 2);
  });
});

test("a v1 package survives destruction of the original and a truncated part with all five files byte-identical", () => {
  scratch(root => {
    const source = join(root, "repo"), snapshot = join(root, "old");
    const key = join(root, "personal.sgkey");
    newKey(key);
    const stores = [0, 1, 2].map(i => join(root, String(i)));
    stores.forEach(s => mkdirSync(s));
    fixture(source, 7);
    const name = "குறிப்பு.txt";
    writeFileSync(join(source, name), "private note for the recovery test");
    capture(source, snapshot, [name]);
    const original = layers.map(n => readFileSync(join(snapshot, n)));
    const { parts } = protect({ key, snapshot, stores });
    rmSync(source, { recursive: true });
    rmSync(snapshot, { recursive: true });
    for (const p of parts) {
      const data = readFileSync(p);
      assert.ok(!data.includes(name) && !data.includes("private note for the recovery test"));
    }
    truncateSync(parts[1]!, 25);
    const to = join(root, "new");
    const result = recover({ key, parts }, { kind: "unpack", to });
    assert.deepEqual(result.rejected, [2]);
    assert.deepEqual(layers.map(n => readFileSync(join(to, n))), original);
    assert.equal(restore(to, source).exact, true);
    truncateSync(parts[2]!, statSync(parts[2]!).size - 1);
    assert.equal(recover({ key, parts }).status, "blocked");
  });
});

test("incorrect keys, duplicate copies, reused destinations and shared input paths fail closed", () => {
  scratch(root => {
    const v = demoVault(root);
    const other = join(root, "other.sgkey");
    newKey(other);
    assert.throws(() => newKey(other), /EEXIST/);
    const to = join(root, "do-not-create");
    assert.throws(() => recover({ key: other, parts: v.parts }, { kind: "unpack", to }), /No header/);
    assert.ok(!existsSync(to));
    const same = join(root, "same.sgv");
    copyFileSync(v.parts[0]!, same);
    assert.throws(() => recover({ key: v.key, parts: [same, v.parts[0]!] }), /Repeated role/);
    const repo = join(root, "new-source");
    fixture(repo, 0);
    assert.throws(() => protect({ key: v.key, stores: [v.stores[0]!, ...v.stores.slice(0, 2)], repo, drafts: [] }), /three distinct/);
    assert.throws(() => protect({ key: v.key, stores: [repo, ...v.stores.slice(0, 2)], repo, drafts: [] }), /outside/);
    assert.throws(() => protect({ key: v.key, stores: [root, ...v.stores.slice(0, 2)], repo, drafts: [] }), /separately|outside/);
  });
});

test("real lab refuses destructive scenarios and serializes competing checks", async () => {
  const room = new VaultLab({ key: "missing", parts: [] });
  await assert.rejects(room.run("overlap", 7), /Invalid vault drill/);
  const first = room.run("clean", 7);
  await assert.rejects(room.run("clean", 7), /already running/);
  await assert.rejects(first);
  await assert.rejects(room.run("clean", -1), /Invalid vault drill/);
});

test("a renamed editor file can complete an overlapping draft loss, but a decoy or lost authority cannot", () => {
  scratch(root => {
    const v = demoVault(root);
    damage(v, "overlap");
    const fake = join(root, "design.bin");
    writeFileSync(fake, "wrong version");
    const to = join(root, "out");
    const action = { kind: "restore" as const, to };
    const input = { key: v.key, parts: v.parts, sources: [{ kind: "file" as const, path: fake }] };
    const missing = recover(input, action);
    assert.equal(missing.status, "blocked");
    assert.equal(missing.assistance?.missingVersions, 1);
    assert.ok(!existsSync(to));
    input.sources[0]!.path = v.exportFile;
    const proof = recover(input, action);
    assert.equal(proof.status, "verified");
    assert.equal(proof.assistance?.donated, 1);
    assert.equal(proof.assistance?.reused, 1);
    assert.equal(proof.tree, v.receipt.tree);
    assert.deepEqual(readFileSync(join(to, "design.bin")), readFileSync(v.exportFile));
    const fixed = recover(input, { kind: "heal", stores: v.stores });
    assert.ok("replacement" in fixed);
    assert.equal(fixed.replacement.tree, proof.tree);
    assert.equal(fixed.replacement.fragile, 0);
    spoil(v, 1, "contract.json");
    const blocked = recover(input);
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.assistance, null);
  });
});
