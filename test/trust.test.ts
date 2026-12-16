import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, test } from "node:test";
import { betaSummary, summarize, TrustLedger, trustOf, type TrustEvent } from "../src/trust.ts";
import { tempDir } from "./helpers.ts";

const event = (over: Partial<TrustEvent>): TrustEvent => ({
  rule: "javascript:S1481",
  verdict: "success",
  issueKey: "K1",
  night: "2026-12-17",
  attempt: 1,
  source: "attempt",
  reason: "gate passed",
  at: "2026-12-17T01:00:00.000Z",
  ...over,
});

describe("trust arithmetic", () => {
  test("no evidence means an even chance; evidence moves the mean and narrows the interval", () => {
    assert.deepEqual(betaSummary(0, 0).mean, 0.5);
    const good = betaSummary(8, 0);
    assert.ok(good.mean > 0.85 && good.low > 0.7 && good.high <= 1);
    const wide = betaSummary(1, 1);
    const narrow = betaSummary(20, 20);
    assert.ok(narrow.high - narrow.low < wide.high - wide.low);
  });

  test("a rule is benched only after enough judged attempts with a poor record", () => {
    assert.equal(trustOf("r", 0, 2, 3, 0.35).benched, false);
    assert.equal(trustOf("r", 0, 3, 3, 0.35).benched, true);
    assert.equal(trustOf("r", 2, 3, 3, 0.35).benched, false);
  });

  test("each issue counts once a night: its latest verdict wins", () => {
    const rules = summarize(
      [
        event({ verdict: "failure", attempt: 1, at: "2026-12-17T01:00:00Z" }),
        event({ verdict: "success", attempt: 2, at: "2026-12-17T01:10:00Z" }),
        event({ verdict: "failure", source: "patrol", at: "2026-12-17T09:00:00Z", issueKey: "K2" }),
        event({ verdict: "success", at: "2026-12-17T02:00:00Z", issueKey: "K2" }),
      ],
      3,
      0.35,
    );
    const s1481 = rules.get("javascript:S1481");
    assert.equal(s1481?.successes, 1);
    assert.equal(s1481?.failures, 1);
  });
});

describe("TrustLedger on Omega memory", () => {
  test("records once, survives a new ledger on the same file, and summarizes", async () => {
    const file = join(tempDir(), "trust-memory.json");
    const ledger = new TrustLedger(file);
    const base = { rule: "javascript:S3776", verdict: "failure" as const, issueKey: "K9", night: "2026-12-16", attempt: 1, source: "history" as const, reason: "tests failed" };
    assert.equal(await ledger.record(base), true);
    assert.equal(await ledger.record(base), false, "the same verdict is never counted twice, even after a restart");
    await ledger.record({ ...base, issueKey: "K10" });
    await ledger.record({ ...base, issueKey: "K11" });
    const again = new TrustLedger(file);
    const events = await again.events();
    assert.equal(events.length, 3);
    const snapshot = await again.snapshot(3, 0.35);
    assert.equal(snapshot.get("javascript:S3776")?.benched, true);
  });
});
