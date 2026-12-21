import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { checkpoint, init, resilience } from "../src/guard/guard.ts";
import { rollback } from "../src/guard/replay.ts";
import { trials } from "../src/guard/trials.ts";
import { pack, syncPack, restorePack } from "../src/guard/pack.ts";
import { fixture } from "../src/recovery/experiment.ts";
import { git, scratch } from "../src/recovery/git.ts";
import { newKey } from "../src/vault/format.ts";

export const target = { path: "quote.cjs", symbol: "quote", statement: 1 };
export const quote = (cost: number, tax: number, unit: string) =>
  'function quote(){ const cost = ' + cost + '; const tax = ' + tax + '; const unit = "' + unit +
  '"; return [cost + tax, unit]; }\nmodule.exports = quote;\n';
export const check = [process.execPath, "-e", 'require("node:assert/strict").deepEqual(require("./quote.cjs")(), [105,"INR"])'];
export const commit = (repo: string) => git(repo, ["-c","user.name=Demo","-c","user.email=demo@example.invalid","commit","-qm","Quote"]);
export function scenario(root: string) {
  const repo = join(root, "shop"), key = join(root, "demo.sgkey"), state = join(root, "vault");
  const loc = { repo, key, state };
  fixture(repo, 0);
  const source = join(repo, target.path);
  writeFileSync(source, quote(100, 0, "USD"));
  git(repo, ["add", target.path]);
  commit(repo);
  newKey(key);
  init(loc);
  checkpoint(loc, { begin: "Claude" });
  writeFileSync(source, quote(120, 5, "USD"));
  writeFileSync(join(repo, "price.txt"), "audit\n");
  checkpoint(loc, { end: "Claude" });
  return { ...loc, source };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) scratch(root => {
  const loc = scenario(root), state = join(root, "pack");
  const first = pack(loc, state);
  checkpoint(loc, { begin: "Codex" });
  writeFileSync(loc.source, quote(120, 5, "INR"));
  checkpoint(loc, { end: "Codex" });
  const result = trials(loc, 2, target, check);
  assert.equal(result.preferred, "statement");
  const to = join(root, "result");
  const replay = rollback(loc, { skip: [2], target, to, test: check });
  assert.equal(replay.result?.exported, true);
  assert.equal(readFileSync(join(to, target.path), "utf8"), quote(100, 5, "INR"));
  assert.equal(readFileSync(loc.source, "utf8"), quote(120, 5, "INR"));
  const incremental = syncPack(loc, state);
  assert.equal(syncPack(loc, state).writtenBytes, 0);
  const restored = restorePack({ state, key: loc.key }, join(root, "restored"));
  assert.equal(restored.exact, true);
  const loss = resilience(loc, 3);
  assert.ok(loss.survives);
  console.log(JSON.stringify({ result, first, incremental, restored, loss }, null, 2));
});
