import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { exclusive, frameAt, partsFor, readCatalog } from "../src/guard/catalog.ts";
import { guard } from "../src/guard/cli.ts";
import { audit, checkpoint, init, restoreFrame } from "../src/guard/guard.ts";
import { rollback } from "../src/guard/replay.ts";
import { fixture } from "../src/recovery/experiment.ts";
import { git, line } from "../src/recovery/git.ts";
import { newKey } from "../src/vault/format.ts";
import { tempDir } from "./helpers.ts";

function setup() {
  const root = tempDir("guard-cases-"), repo = join(root, "repo"), state = join(root, "state"), key = join(root, "recovery.sgkey");
  newKey(key);
  fixture(repo, 0);
  init({ repo, state, key });
  return { root, repo, state, key };
}

test("multiple agent turns, repeated removals, a manual interlude, and binary and delete conflicts", () => {
  const loc = setup();
  const file = join(loc.repo, "price.txt"), other = join(loc.repo, "retired.txt");
  checkpoint(loc, { begin: "Drafter" });
  writeFileSync(file, Buffer.from([0, 1]));
  writeFileSync(other, "altered");
  checkpoint(loc, { end: "Drafter" });
  checkpoint(loc, { begin: "Finisher" });
  writeFileSync(file, Buffer.from([0, 2]));
  rmSync(other);
  checkpoint(loc, { end: "Finisher" });
  writeFileSync(join(loc.repo, ".gitignore"), "ignored.txt\nlocal-only\n");
  checkpoint(loc, { begin: "Drafter" });
  writeFileSync(file, Buffer.from([0, 3]));
  checkpoint(loc, { end: "Drafter" });
  assert.deepEqual(rollback(loc, { turns: [3] }).removed, [5]);
  assert.throws(() => rollback(loc, { turns: [0] }), /existing/);
  const blocked = rollback(loc, { drop: ["Drafter"] });
  assert.deepEqual(blocked.removed, [2, 5]);
  assert.equal(blocked.status, "blocked");
  assert.ok(blocked.conflicts.some(c => c.reason.includes("binary")));
  assert.ok(blocked.conflicts.some(c => c.reason.includes("deletion")));
  const to = join(loc.root, "both-removed");
  const result = rollback(loc, { drop: ["Drafter", "Finisher"], to });
  assert.equal(result.status, "verified");
  assert.equal(readFileSync(join(to, "price.txt"), "utf8"), "100\n");
  assert.match(readFileSync(join(to, ".gitignore"), "utf8"), /local-only/);
  assert.equal(readFileSync(join(to, "retired.txt"), "utf8"), "retired\n");
});

test("changed branch and substituted storage generation stop replay, writer locks protect the catalog", () => {
  const loc = setup();
  exclusive(loc, () => assert.throws(() => checkpoint(loc), /busy/));
  assert.throws(() => restoreFrame(loc, join(loc.repo, "nested")), /outside/);
  git(loc.repo, ["checkout", "-q", "-b", "new"]);
  checkpoint(loc);
  assert.equal(rollback(loc, { skip: [2] }).conflicts[0]!.layer, "history");
  const book = readCatalog(loc);
  const old = partsFor(book, frameAt(book, 1));
  const latest = partsFor(book, frameAt(book, 2));
  for (const [i, file] of latest.entries()) writeFileSync(file, readFileSync(old[i]!));
  assert.equal(audit(loc, 2)[0]!.health.status, "unavailable");
  assert.throws(() => rollback(loc, { skip: [2] }), /generation/);
});

test("a trusted foreground command is bracketed even on failure, comparison tests gate export and never contaminate it", async () => {
  const loc = setup();
  const common = ["--state", loc.state, "--key", loc.key];
  const edit = "require('node:fs').writeFileSync('price.txt','bad');process.exit(7)";
  assert.equal(await guard(["run", ...common, "--agent", "Builder", "--", process.execPath, "-e", edit]), 7);
  const book = readCatalog(loc);
  assert.equal(book.active, null);
  assert.equal(frameAt(book).agent, "Builder");
  const check = "const fs=require('node:fs');fs.writeFileSync('result.tmp','x');process.exit(fs.readFileSync('price.txt','utf8').trim()==='100'?0:1)";
  const to = join(loc.root, "approved");
  const yes = rollback(loc, { drop: ["Builder"], to, test: [process.execPath, "-e", check] });
  assert.equal(yes.status, "verified");
  assert.equal(yes.result?.checks?.original.code, 1);
  assert.equal(yes.result?.checks?.candidate.code, 0);
  assert.equal(existsSync(join(to, "result.tmp")), false);
  assert.equal(existsSync(join(loc.repo, "result.tmp")), false);
  assert.equal(line(to, "show", ":price.txt"), "100");
  const bad = join(loc.root, "rejected");
  const code = await guard(["rollback", ...common, "--drop", "Builder", "--to", bad, "--test", "--", process.execPath, "-e", "process.exit(3)"]);
  assert.equal(code, 2);
  assert.equal(existsSync(bad), false);
  assert.equal(readFileSync(join(loc.repo, "price.txt"), "utf8"), "bad");
  await assert.rejects(guard(["rollback", ...common, "--drop", "Builder", "--test"]), /Guard/);
});
