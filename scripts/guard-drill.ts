/** A known-answer replay with an independent expected state, including both Git planes. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkpoint, init, audit } from "../src/guard/guard.ts";
import { frameAt, partsFor, readCatalog } from "../src/guard/catalog.ts";
import { rollback } from "../src/guard/replay.ts";
import { git, line, scratch } from "../src/recovery/git.ts";
import { newKey } from "../src/vault/format.ts";

scratch(root => {
  const repo = join(root, "store"), state = join(root, "timeline"), key = join(root, "key.sgkey");
  const loc = { key, state };
  mkdirSync(repo);
  newKey(key);
  git(repo, ["init", "-q", "--template=", "-b", "main"]);
  const path = (i: number) => "store " + i + ".ini";
  const data = (i: number, price: number, unit: string) =>
    ["[store " + i + "]", "price=" + price, "stock=12", "tax=local", "", "[display]", "currency=" + unit, ""].join("\n");
  const write = (i: number, cost: number, unit: string) => writeFileSync(join(repo, path(i)), data(i, cost, unit));
  for (let i = 0; i < 59; i++) write(i, 100, "USD");
  git(repo, ["add", "."]);
  git(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "Base"]);
  const base = line(repo, "rev-parse", "HEAD");
  init({ ...loc, repo });
  checkpoint(loc, { begin: "Claude" });
  for (let i = 0; i < 47; i++) write(i, 120, "USD");
  git(repo, ["add", "."]);
  for (let i = 0; i < 47; i++) write(i, 125, "USD");
  checkpoint(loc, { end: "Claude" });
  checkpoint(loc, { begin: "Codex" });
  for (let i = 36; i < 59; i++) write(i, i < 47 ? 120 : 100, "INR");
  git(repo, ["add", "--", ...Array.from({ length: 23 }, (_, i) => path(i + 36))]);
  for (let i = 36; i < 59; i++) write(i, i < 47 ? 125 : 100, "EUR");
  checkpoint(loc, { end: "Codex" });
  checkpoint(loc, { begin: "Reviewer" });
  write(40, 140, "EUR");
  checkpoint(loc, { end: "Reviewer" });
  rmSync(repo, { recursive: true });
  const book = readCatalog(loc);
  // Simulate one absent storage location across the entire timeline.
  for (const f of book.frames) rmSync(partsFor(book, f)[0]!);
  const checks = audit(loc);
  assert.ok(checks.every(f => f.health.status === "degraded"));
  const to = join(root, "candidate");
  const start = performance.now();
  const result = rollback(loc, { through: 3, drop: ["Claude"], to });
  const elapsedMs = Math.round(performance.now() - start);
  assert.equal(result.status, "verified", JSON.stringify(result.conflicts));
  assert.equal(result.shared.length, 11);
  assert.equal(line(to, "rev-parse", "HEAD"), base);
  assert.equal(line(to, "ls-files").split("\n").length, 59);
  for (let i = 0; i < 59; i++) {
    assert.equal(git(to, ["show", ":" + path(i)]).toString(), data(i, 100, i >= 36 ? "INR" : "USD"));
    assert.equal(readFileSync(join(to, path(i)), "utf8"), data(i, 100, i >= 36 ? "EUR" : "USD"));
  }
  const blocked = join(root, "unsafe");
  const conflict = rollback(loc, { through: frameAt(book).id, drop: ["Claude"], to: blocked });
  assert.equal(conflict.status, "blocked");
  assert.equal(conflict.conflicts[0]!.path, path(40));
  assert.equal(existsSync(blocked), false);
  console.log(JSON.stringify({ simulated: true, removedFiles: result.touched, retainedFiles: 23,
    sharedFiles: result.shared.length, verifiedIndexVersions: 59, verifiedWorkVersions: 59, elapsedMs,
    sourceRemoved: !existsSync(repo), missingParts: checks.length, laterConflict: conflict.conflicts[0],
    conflictDestinationCreated: existsSync(blocked) }, null, 2));
});
