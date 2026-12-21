/** Reproduce all 32 outcomes with one protected fixture and a separate two-copy baseline. */
import assert from "node:assert/strict";
import { closeSync, cpSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { digest, git, scratch, line } from "../src/recovery/git.ts";
import { restore } from "../src/recovery/restore.ts";
import { demoVault, rehearse, scenarios, spoil } from "../src/vault/drill.ts";
import { protect, recover } from "../src/vault/vault.ts";

import { fixture } from "../src/recovery/experiment.ts";
import { newKey, readHeader, readKey, stripes, stripeSize } from "../src/vault/format.ts";

function stress(root: string) {
  const key = join(root, "qa.sgkey");
  newKey(key);
  const repo = join(root, "app");
  fixture(repo, 7);
  const stores = ["one", "two", "three"].map(dir => join(root, dir));
  stores.forEach(dir => mkdirSync(dir));
  const name = "சோதனை odd.bin";
  const data = Buffer.alloc(8 * 1024 * 1024 + 99);
  for (let i = 0; i < data.length; i++) data[i] = (31 * i + Math.floor(i / 29)) % 256;
  writeFileSync(join(repo, name), data);
  git(repo, ["add", name]);
  data[173213] = 208;
  writeFileSync(join(repo, name), data);
  const tree = line(repo, "write-tree");
  const staged = digest(git(repo, ["show", ":" + name]));
  assert.notEqual(staged, digest(data));
  const start = performance.now();
  const sealed = protect({ key, stores, repo, drafts: [] });
  const end = performance.now();
  rmSync(repo, { recursive: true });
  const input = { key, parts: sealed.parts };
  const fd = openSync(input.parts[0]!, "r");
  const reader = readHeader(readKey(key), fd);
  closeSync(fd);
  assert.ok(reader);
  const records = [...stripes(reader.meta)];
  for (const [i, s] of records.entries()) spoil(input, (i * 7 + 2) % 3, s.name, Math.floor(s.start / stripeSize));
  const to = join(root, "out");
  const t = performance.now();
  const proof = recover(input, { kind: "restore", to });
  const finish = performance.now();
  assert.equal(proof.status, "verified");
  assert.equal(proof.fragile, records.length);
  assert.deepEqual(proof.completeParts, []);
  assert.equal(proof.tree, tree);
  assert.equal(digest(git(to, ["show", ":" + name])), staged);
  assert.deepEqual(readFileSync(join(to, name)), data);
  console.log(JSON.stringify({ size: data.length, blocks: records.length, fullyIntact: proof.completeParts,
    verified: proof.status, bytes: sealed.bytes, stored: sealed.storedBytes, protectMs: Math.round(end - start),
    restoreMs: Math.round(finish - t), maxRssKiB: process.resourceUsage().maxRSS }));
}

scratch(root => {
  if (process.argv[2] === "--stress") return stress(root);
  const sample = demoVault(root);
  const first = join(root, "first");
  const second = join(root, "second");
  recover(sample, { kind: "unpack", to: first });
  cpSync(first, second, { recursive: true });
  rmSync(first, { recursive: true });
  const baseline = restore(second, join(root, "baseline"));
  assert.equal(baseline.exact, true);
  assert.equal(baseline.tree, sample.receipt.tree);
  rmSync(second, { recursive: true });
  const totals = [];
  for (const scenario of scenarios) {
    const masks: number[] = [];
    const times: number[] = [];
    for (let mask = 0; mask < 8; mask++) {
      const start = performance.now();
      const result = rehearse(sample, true, scenario, mask);
      times.push(Math.round(performance.now() - start));
      // Clean: any two. Scattered: each role supplies a unique piece.
      // Overlap: all three still lack draft data. Assistance supplies only draft data.
      const feasible = scenario === "clean" ? [3, 5, 6, 7].includes(mask) :
        scenario === "overlap" ? false : mask === 7;
      assert.equal(result.status === "verified", feasible, scenario + "/" + mask);
      assert.equal(result.tree, feasible ? baseline.tree : null);
      if (feasible) masks.push(mask);
    }
    totals.push({ scenario, verifiedMasks: masks, blocked: 8 - masks.length, elapsedMsByMask: times });
  }
  const { bytes, storedBytes, total } = sample.receipt;
  console.log(JSON.stringify({
    node: process.version, git: line(root, "--version"), platform: process.platform, totalBlocks: total, totals,
    packageBytes: bytes, twoCopies: 2 * bytes, partBytes: storedBytes, keyBytes: 40,
    baselineTree: baseline.tree, confirmed: 32,
  }, null, 2));
});
