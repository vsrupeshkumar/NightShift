import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Busy, Governor, Rehearsals } from "../src/guard/admission.ts";
import { partsFor, readCatalog, save } from "../src/guard/catalog.ts";
import { sampleTimeline, settings } from "../src/guard/demo.ts";
import { audit, checkpoint, configure } from "../src/guard/guard.ts";
import { cohort, options } from "../src/guard/options.ts";
import { pack, restorePack } from "../src/guard/pack.ts";
import { report } from "../src/guard/report.ts";
import { deliver, editReviews, listReviews, openReview, reconcile } from "../src/guard/review.ts";
import { tempDir } from "./helpers.ts";

const blocked = { through: 4, skip: [2], keep: [] };
const resolved = { ...blocked, keep: ["price.txt"] };

test("window boundaries, continuous credits, rejected retries and separate clients and resources", () => {
  let time = 0;
  const g = new Governor({
    edit: { kind: "window", capacity: 2, intervalMs: 10 },
    test: { kind: "bucket", capacity: 3, intervalMs: 1000 },
  }, () => time);
  assert.equal(g.take("A","edit").remaining, 1);
  time = 2;
  assert.equal(g.take("A","edit").remaining, 0);
  assert.equal(g.take("A","edit").retryMs, 8);
  assert.equal(g.take("B","edit").remaining, 1);
  time = 10;
  assert.equal(g.take("A","edit").accepted, 3);
  assert.equal(g.take("A","edit").retryMs, 2);
  for (let i = 0; i < 3; i++) assert.equal(g.take("A","test").allowed, true);
  time += 333;
  assert.deepEqual(g.take("A","test"), { allowed: false, accepted: 3, rejected: 1, remaining: 0, retryMs: 1, fullMs: 667 });
  time--;
  assert.equal(g.take("A","test").retryMs, 1);
  time += 2;
  assert.equal(g.take("A","test").allowed, true);
  time = 1e9;
  assert.equal(g.take("A","test").remaining, 2);
  assert.throws(() => new Governor({ a: { kind: "bucket", capacity: 0, intervalMs: 20 } }));
});

test("bounded FIFO, in-flight retry sharing, isolation of failures and no stale replay", async () => {
  const g = new Governor({ run: { kind: "window", capacity: 6, intervalMs: 5000 } }, () => 0);
  const q = new Rehearsals<number>(g);
  const trace: number[] = [];
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const task = (n: number) => q.submit("run", String(n), async () => {
    trace.push(n);
    await gate;
    if (n === 2) throw new Error("isolated");
    return n;
  });
  const first = task(1);
  assert.equal(first, task(1));
  const all = Promise.allSettled([first, task(2), task(3), task(4), task(5)]);
  assert.throws(() => task(6), Busy);
  release();
  assert.equal((await all)[1]!.status, "rejected");
  assert.equal(await task(1), 1);
  assert.deepEqual(trace, [1,2,3,4,5,1]);
  assert.throws(() => task(1), Busy);
  q.close();
  assert.throws(() => task(7), /closed/);
});

test("comparison checks both resolutions, reverses their order by policy and respects budgets", () => {
  const loc = sampleTimeline(tempDir("options-"));
  const first = options(loc, blocked, 5, "preserve-turns");
  assert.equal(first.tried, 3);
  assert.equal(first.pending, 0);
  assert.deepEqual(first.candidates.map(c => c.plan), [resolved, { ...blocked, skip: [2,4] }]);
  assert.equal(new Set(first.candidates.map(c => c.signature)).size, 2);
  const other = options(loc, blocked, 2, "remove-edits");
  assert.deepEqual(other.candidates[0]?.extra, [4]);
  assert.equal(other.pending, 1);
  assert.equal(cohort("abc", 100), "preserve-turns");
  assert.equal(cohort("abc", 0), "remove-edits");
  assert.throws(() => cohort("abc", 101));
  assert.throws(() => options(loc, blocked, 20), /budget/);
});

test("agent policy persists and cannot prevent closing a turn or protecting edits", () => {
  const loc = sampleTimeline(tempDir("quota-"));
  const policy = { kind: "bucket", capacity: 1, intervalMs: 86400000 } as const;
  configure(loc, "Builder", policy);
  assert.equal(checkpoint(loc, { begin: "Builder" }).quota?.remaining, 0);
  checkpoint(loc, { end: "Builder" });
  configure(loc, "Builder", policy);
  assert.throws(() => checkpoint(loc, { begin: "Builder" }), /Retry in/);
  assert.equal(readCatalog(loc).limits?.[0]?.state?.rejected, 1);
  checkpoint(loc, { begin: "Other" });
  configure(loc, "Other", "blocked");
  writeFileSync(join(loc.repo, "price.txt"), "155");
  assert.equal(checkpoint(loc, { end: "Other" }).captured, true);
  assert.throws(() => checkpoint(loc, { begin: "Other" }), /blocked/);
  assert.equal(readCatalog(loc).active, null);
  assert.equal(report(loc, 4, "Claude").total.bytes, readCatalog(loc).frames[1]!.bytes);
  assert.equal(report(loc, undefined, "x' OR 1=1 --").total.checkpoints, 0);
  assert.equal(report(loc, 5, undefined, 2).nextAfter, 2);
  assert.equal(report(loc, 5, undefined, 2, 2).runs[0]?.from, 3);
});

test("review retries, transactional threads, stale writes, watched health, test gate and one-time approval", () => {
  const root = tempDir("review-"), loc = sampleTimeline(root);
  const { code } = openReview(loc, resolved, "abc");
  assert.equal(openReview(loc, resolved, "abc").code, code);
  assert.throws(() => openReview(loc, blocked, "abc"), /another plan/);
  const action = (revision: number, op: string, extra = {}) => JSON.stringify({ code, revision, op, ...extra });
  const a = action(1, "note", { text: "Please review." });
  assert.throws(() => editReviews(loc, [a, action(2, "note", { reply: 42, text: "Wrong" })]), /Line 2/);
  assert.equal(listReviews(loc)[0]!.revision, 1);
  assert.throws(() => editReviews(loc, [action(1, "note", { text: "password=123" })]), /sensitive/);
  assert.throws(() => editReviews(loc, [a.replace("{", '{"op":"cancel",')]), /Duplicate/);
  editReviews(loc, [a, action(2, "note", { reply: 2, text: "Done" }), action(3, "approve")]);
  assert.throws(() => editReviews(loc, [a]), /Stale/);
  assert.equal(listReviews(loc)[0]?.ready, true);
  const book = readCatalog(loc);
  const file = partsFor(book, book.frames[2]!)[0]!;
  renameSync(file, file + ".away");
  audit(loc, 3); audit(loc, 3);
  assert.equal(readCatalog(loc).reviews!.notices?.length, 1);
  editReviews(loc, [action(4, "mute")]);
  renameSync(file + ".away", file);
  audit(loc, 3);
  assert.equal(readCatalog(loc).reviews!.notices?.length, 1);
  assert.equal(listReviews(loc, undefined, true).length, 0);
  const to = join(root, "reviewed");
  assert.equal(deliver(loc, code, 5, to, [process.execPath, "-e", "process.exit(1)"]).status, "test-failed");
  assert.equal(existsSync(to), false);
  assert.throws(() => deliver(loc, code, 5, to), /Stale/);
  assert.equal(listReviews(loc)[0]!.phase, "open");
  editReviews(loc, [action(6, "approve")]);
  assert.equal(deliver(loc, code, 7, to, [process.execPath, "-e", "process.exit(0)"]).result?.exported, true);
  assert.equal(readFileSync(join(to, "store.ini"), "utf8"), settings(100, "INR"));
  const done = listReviews(loc, code)[0]!;
  assert.equal(done.phase, "delivered");
  assert.throws(() => deliver(loc, code, done.revision, join(root, "twice")), /approval/);
  const interrupted = readCatalog(loc);
  interrupted.reviews!.items[0]!.phase = "publishing";
  save(loc, interrupted);
  assert.equal(reconcile(loc, code, done.revision).phase, "delivered");
});

test("expired approvals and newer checkpoints cannot release old results", () => {
  const root = tempDir("stale-"), loc = sampleTimeline(root);
  const { code } = openReview(loc, resolved, "stale");
  editReviews(loc, [JSON.stringify({ code, revision: 1, op: "approve" })]);
  const book = readCatalog(loc);
  book.reviews!.items[0]!.expires = Date.now();
  save(loc, book);
  assert.throws(() => deliver(loc, code, 2, join(root, "expired")), /approval/);
  editReviews(loc, [JSON.stringify({ code, revision: 2, op: "approve" })]);
  writeFileSync(join(loc.repo, "price.txt"), "new");
  checkpoint(loc);
  assert.throws(() => deliver(loc, code, 3, join(root, "late")), /timeline changed/);
  assert.equal(listReviews(loc)[0]?.stale, true);
});

test("portable copy deduplicates exact bytes even with a forced bucket collision and refuses damaged chunks", () => {
  const root = tempDir("pack-"), loc = sampleTimeline(root);
  const state = join(root, "portable"), input = { state, key: loc.key };
  const result = pack(loc, state, () => "same-bucket");
  assert.ok(result.duplicateBytes > 0);
  assert.ok(result.unique > 5);
  rmSync(loc.repo, { recursive: true });
  rmSync(loc.state, { recursive: true });
  const older = join(root, "old"), newer = join(root, "new");
  restorePack(input, older, 1);
  restorePack(input, newer);
  assert.equal(readFileSync(join(older, "store.ini"), "utf8"), settings(100, "USD"));
  assert.equal(readFileSync(join(newer, "store.ini"), "utf8"), settings(120, "INR"));
  writeFileSync(join(state, "1.sgb"), "damaged");
  const out = join(root, "broken");
  assert.throws(() => restorePack(input, out, 1));
  assert.equal(existsSync(out), false);
});

test("HTTP rehearsal limits include a retry deadline and reject extra fields before admission", async () => {
  const { defaultConfig } = await import("../src/config.ts");
  const { GuardLab } = await import("../src/guard/lab.ts");
  const { startControlRoom } = await import("../src/serve.ts");
  const guard = new GuardLab(sampleTimeline(tempDir("http-review-")), {
    preview: { kind: "bucket", capacity: 1, intervalMs: 60000 },
    compare: { kind: "window", capacity: 1, intervalMs: 60000 },
  });
  const room = await startControlRoom({ config: defaultConfig(), guard, labOnly: true, port: 0 });
  try {
    const url = new URL(room.url);
    const cookie = "night_shift_key=" + url.searchParams.get("key");
    const page = await fetch(url.origin + "/guard", { headers: { cookie } });
    const token = /name="night-shift-token" content="([^"]+)"/.exec(await page.text())?.[1];
    assert.ok(token);
    const post = (body: object) => fetch(url.origin + "/api/guard", { method: "POST", redirect: "error",
      headers: { cookie, Origin: url.origin, "Content-Type": "application/json", "X-Night-Shift-Token": token },
      body: JSON.stringify(body) });
    assert.equal((await post({ ...resolved, to: "no" })).status, 400);
    assert.equal((await post(resolved)).status, 200);
    const limited = await post(resolved);
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get("retry-after")) > 0);
  } finally { await room.close(); }
});
