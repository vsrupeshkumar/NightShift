import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sampleTimeline, settings } from "../src/guard/demo.ts";
import { options } from "../src/guard/options.ts";
import { pack, restorePack } from "../src/guard/pack.ts";
import { deliver, editReviews, openReview } from "../src/guard/review.ts";
import { scratch } from "../src/recovery/git.ts";

scratch(root => {
  const loc = sampleTimeline(root);
  const plan = { through: 4, skip: [2], keep: [] };
  const a = options(loc, plan, 5, "preserve-turns");
  const b = options(loc, plan, 5, "remove-edits");
  assert.deepEqual(a.candidates[0]?.plan.keep, ["price.txt"]);
  assert.deepEqual(b.candidates[0]?.plan.skip, [2, 4]);
  const review = openReview(loc, a.candidates[0]!.plan, "drill");
  const [approved] = editReviews(loc, [JSON.stringify({ code: review.code, revision: review.revision, op: "approve" })]);
  const target = join(root, "candidate");
  const check = 'const read = p => require("node:fs").readFileSync(p, "utf8");' +
    'if (read("store.ini") !== ' + JSON.stringify(settings(100, "INR")) + ' || read("price.txt").trim() !== "140") process.exit(1)';
  const proof = deliver(loc, review.code, approved!.revision, target, [process.execPath, "-e", check]);
  assert.equal(proof.result?.checks?.original.passed, false);
  assert.equal(proof.result?.checks?.candidate.passed, true);
  assert.equal(readFileSync(join(target, "store.ini"), "utf8"), settings(100, "INR"));
  assert.equal(readFileSync(join(loc.repo, "store.ini"), "utf8"), settings(120, "INR"));
  const state = join(root, "portable");
  const storage = pack(loc, state);
  const restored = restorePack({ state, key: loc.key }, join(root, "copy"), 3);
  assert.equal(restored.exact, true);
  console.log(JSON.stringify({ policies: [a, b].map(r => ({ preference: r.preference, tried: r.tried,
    verified: r.candidates.length, first: r.candidates[0]!.plan })), checks: proof.result.checks, storage, restored }, null, 2));
});
