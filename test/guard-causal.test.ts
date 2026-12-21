import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { check, commit, quote, scenario, target } from "../scripts/causal-drill.ts";
import { git } from "../src/recovery/git.ts";
import { partsFor, readCatalog } from "../src/guard/catalog.ts";
import { identify, project } from "../src/guard/causal.ts";
import { checkpoint, configure, effectiveCapacity, resilience } from "../src/guard/guard.ts";
import { guard } from "../src/guard/cli.ts";
import { pack, restorePack, syncPack } from "../src/guard/pack.ts";
import { rollback } from "../src/guard/replay.ts";
import { trials } from "../src/guard/trials.ts";
import { tempDir } from "./helpers.ts";

test("projection preserves CRLF, comments, Unicode and independent code in typed methods and arrows", () => {
  for (const [symbol, header, tail] of [["Cart.sum", "class Cart { sum(x:number) {", "} }"], ["sum", "const sum = (x:number) => {", "};"]] as const) {
    const t = { symbol, statement: 1, path: "cart.ts" };
    const source = (n: number, y: number) => Buffer.from(header + "\r\n /* ₹ */ const fee = " + n + "; const q = " + y + "; return fee + q;" + tail);
    const change = identify(t, source(1, 0), source(2, 0))!;
    assert.deepEqual(project(t, change, source(2, 0), source(2, 5), true), source(1, 5));
    assert.throws(() => project(t, change, source(2, 0), source(4, 5), true), /overlaps/);
  }
});

test("indirect readers, duplicate selectors, invalid syntax and renamed functions fail closed", () => {
  const file = (code: string) => Buffer.from("function quote(){ " + code + " }");
  const a = file("const x=1; const y=x+2; return y;"), b = file("const x=2; const y=x+2; return y;");
  assert.throws(() => project(target, identify(target, a, b)!, b, file("const x=2; const y=x+2; return y*2;"), true), /depend on y/);
  assert.throws(() => identify(target, a, file("log(); log();")), /ambiguous/);
  assert.throws(() => identify(target, a, file("const x=;")), /invalid source/);
  assert.throws(() => identify(target, a, Buffer.from("function renamed(){}")), /renamed/);
  assert.throws(() => identify({ ...target, statement: 0 }, a, b), /positive/);
});

test("one statement survives staging and commit with independent edits from the same and later agents", () => {
  const root = tempDir(), loc = scenario(root);
  checkpoint(loc, { begin: "Codex" });
  writeFileSync(loc.source, quote(120, 5, "INR"));
  git(loc.repo, ["add", target.path]);
  commit(loc.repo);
  checkpoint(loc, { end: "Codex" });
  const to = join(root, "out");
  const result = rollback(loc, { skip: [2], target, to, test: check });
  assert.equal(result.status, "verified", JSON.stringify(result.conflicts));
  assert.equal(result.result?.checks?.original.passed, false);
  assert.equal(result.result?.checks?.candidate.passed, true);
  assert.equal(readFileSync(join(to, "price.txt"), "utf8"), "audit\n");
  assert.equal(readFileSync(loc.source, "utf8"), quote(120, 5, "INR"));
  for (const spec of [":", "HEAD:"]) assert.equal(git(to, ["show", spec + target.path]).toString(), quote(100, 5, "INR"));
  assert.equal(readFileSync(join(to, target.path), "utf8"), quote(100, 5, "INR"));
  assert.ok(!JSON.stringify(result).includes("const cost"));
});

test("whole-function scope retains unrelated edits and refuses subsequent new callers", () => {
  const root = tempDir(), loc = scenario(root), fn = { path: target.path, symbol: target.symbol };
  const to = join(root, "out");
  assert.equal(rollback(loc, { skip: [2], target: fn, to }).status, "verified");
  assert.equal(readFileSync(join(to, target.path), "utf8"), quote(100, 0, "USD"));
  assert.equal(readFileSync(join(to, "price.txt"), "utf8"), "audit\n");
  checkpoint(loc, { begin: "Reviewer" });
  writeFileSync(join(loc.repo, "caller.js"), "const quote = require('./quote.cjs'); quote();\n");
  git(loc.repo, ["add", "caller.js"]);
  checkpoint(loc, { end: "Reviewer" });
  const blocked = join(root, "blocked");
  const proof = rollback(loc, { skip: [2], target: fn, to: blocked });
  assert.equal(proof.conflicts[0]?.agent, "Reviewer");
  assert.equal(proof.conflicts[0]?.path, "caller.js");
  assert.ok(!existsSync(blocked));
});

test("counterfactual trials choose a passing scope, reject failed checks and run on disposable copies", () => {
  const root = tempDir(), loc = scenario(root);
  const result = trials(loc, 2, target, check.map(arg => arg.replace("INR", "USD")));
  assert.equal(result.preferred, "statement");
  assert.deepEqual(result.rows.map(row => row.status), ["verified", "test-failed", "test-failed"]);
  const to = join(root, "refused");
  const proof = rollback(loc, { skip: [2], target, to, test: [process.execPath, "-e", "process.exit(1)"] });
  assert.equal(proof.status, "test-failed");
  assert.ok(!existsSync(to));
  assert.throws(() => trials(loc, 2, target, []), /trusted/);
});

test("incremental backup reuses old ciphertext, is idempotent and keeps the previous manifest on failure", () => {
  const root = tempDir(), loc = scenario(root), state = join(root, "portable");
  pack(loc, state);
  const before = readdirSync(state).filter(n => n.endsWith(".sgb")).map(n => [n, readFileSync(join(state, n))] as const);
  writeFileSync(loc.source, quote(125, 9, "GBP"));
  checkpoint(loc);
  const synced = syncPack(loc, state);
  assert.equal(synced.added, 1);
  assert.ok(synced.writtenBytes < synced.packedBytes);
  for (const [file, data] of before) assert.deepEqual(readFileSync(join(state, file)), data);
  assert.equal(syncPack(loc, state).writtenBytes, 0);
  const out = join(root, "unpacked");
  assert.equal(restorePack({ state, key: loc.key }, out, 3).exact, true);
  assert.equal(readFileSync(join(out, target.path), "utf8"), quote(125, 9, "GBP"));
  const manifest = readFileSync(join(state, "pack.sgc"));
  writeFileSync(join(state, before[0]![0]), "damaged");
  assert.throws(() => syncPack(loc, state));
  assert.deepEqual(readFileSync(join(state, "pack.sgc")), manifest);
});

test("single-volume loss rehearsals rotate, detect lost redundancy and recover after repair", () => {
  const loc = scenario(tempDir());
  assert.equal(resilience(loc).id, 2);
  assert.equal(resilience(loc).id, 1);
  const book = readCatalog(loc), file = partsFor(book, book.frames[1]!)[0]!;
  renameSync(file, file + ".offline");
  const risk = resilience(loc, 2);
  assert.equal(risk.survives, false);
  assert.equal(risk.scenarios[0]?.status, "verified");
  assert.equal(readCatalog(loc).frames[1]!.resilience?.survives, false);
  renameSync(file + ".offline", file);
  assert.ok(resilience(loc, 2).survives);
});

test("observed exit codes adapt only opted-in agents across CLI calls, with bounded recovery", async () => {
  const loc = scenario(tempDir());
  configure(loc, "Claude", { kind: "bucket", capacity: 6, intervalMs: 60000 }, true);
  configure(loc, "Codex", { kind: "bucket", capacity: 6, intervalMs: 60000 });
  assert.equal(await guard(["run","--state",loc.state,"--key",loc.key,"--agent","Claude","--",process.execPath,"-e","process.exit(2)"]), 2);
  const [a, b] = readCatalog(loc).limits!;
  assert.equal(effectiveCapacity(a!), 4);
  assert.equal(effectiveCapacity(b!), 6);
  assert.deepEqual(a!.outcomes, [false]);
  assert.equal(effectiveCapacity({ ...a!, outcomes: Array(8).fill(true) }), 6);
  assert.equal(effectiveCapacity({ ...a!, outcomes: Array(8).fill(false) }), 1);
  assert.throws(() => configure(loc, "Claude", { kind: "window", capacity: 2, intervalMs: 100 }, true), /bucket/);
});

test("review pins the exact selector and delivery preserves the other statement", async () => {
  const { openReview, editReviews, deliver } = await import("../src/guard/review.ts");
  const root = tempDir(), loc = scenario(root);
  const plan = { through: 2, skip: [2], keep: [], target };
  const review = openReview(loc, plan, "quote-1");
  assert.throws(() => openReview(loc, { ...plan, target: { ...target, statement: 2 } }, "quote-1"), /another plan/);
  const [approved] = editReviews(loc, [JSON.stringify({ code: review.code, revision: 1, op: "approve" })]);
  const out = join(root, "reviewed");
  const result = deliver(loc, review.code, approved!.revision, out, check.map(arg => arg.replace("INR", "USD")));
  assert.ok(result.result?.exported);
  assert.equal(readFileSync(join(out, target.path), "utf8"), quote(100, 5, "USD"));
});

test("API allows only syntax selection fields and one source checkpoint", async () => {
  const { parseQuery } = await import("../src/guard/lab.ts");
  const input = { through: 3, skip: [2], keep: [], target };
  assert.deepEqual(parseQuery(input), input);
  assert.equal(parseQuery({ ...input, target: { ...target, test: ["node"] } }), null);
  assert.equal(parseQuery({ ...input, target: { ...target, path: "../quote.cjs" } }), null);
  assert.equal(parseQuery({ ...input, skip: [2, 3] }), null);
});
