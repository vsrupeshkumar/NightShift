import assert from "node:assert/strict";
import { after, before, describe, mock, test } from "node:test";
import { runDemo } from "../src/demo/demo.ts";
import type { ControlRoomState } from "../src/serve.ts";
import { tempDir } from "./helpers.ts";

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

describe("npm run demo", () => {
  const base = tempDir("nightshift-demo-");
  let saved: string | undefined;

  before(() => {
    // The patient project's tests must run as their own test run, not as part of this one.
    saved = process.env.NODE_TEST_CONTEXT;
    delete process.env.NODE_TEST_CONTEXT;
  });
  after(() => {
    if (saved !== undefined) process.env.NODE_TEST_CONTEXT = saved;
  });

  test("runs a supervised night and prints the outcome and the ledger's proof", async () => {
    const out: string[] = [];
    const log = mock.method(console, "log", (...args: unknown[]) => void out.push(args.join(" ")));
    const error = mock.method(console, "error", (...args: unknown[]) => void out.push(`ERR ${args.join(" ")}`));
    let code: number;
    try {
      code = await runDemo({ pullThePlug: false, quiet: true, seed: 7, baseDir: base, fixDelayMs: 100, analysisDelayMs: 300 });
    } finally {
      log.mock.restore();
      error.mock.restore();
    }
    const text = out.join("\n");
    assert.equal(code, 0, text);
    assert.match(text, /^Night Shift demo \(SIMULATED\)/m);
    assert.match(text, /^Demo night \S+ finished in .+ with phase "done" \(exit 0\)\.$/m);
    assert.match(text, /^ {2}shipped {7}S1481 in src\/cart\.js:\d+ +1 attempt: /m);
    assert.match(text, /^ {2}rejected {6}S2486 in /m);
    assert.match(text, /Left for people: .*S3776 .*\(benched\)/);
    assert.match(text, /Crew processes: 1; plugs pulled: 0\./);
    assert.match(text, /finished steps repeated: 0$/m);
    assert.match(text, /cut off mid-way and run again: 0$/m);
    assert.doesNotMatch(text, /^ERR /m);
  });

  test("cut-the-cable: the crew works on with the line down, holds what it cannot send, and ends the night as usual", async () => {
    const out: string[] = [];
    const log = mock.method(console, "log", (...args: unknown[]) => void out.push(args.join(" ")));
    const error = mock.method(console, "error", (...args: unknown[]) => void out.push(`ERR ${args.join(" ")}`));
    let code: number;
    try {
      code = await runDemo({ pullThePlug: false, cutTheCable: true, quiet: true, seed: 7, baseDir: base, fixDelayMs: 100, analysisDelayMs: 300 });
    } finally {
      log.mock.restore();
      error.mock.restore();
    }
    const text = out.join("\n");
    assert.equal(code, 0, text);
    // The same outcomes as a night with the line up, S3358's repair included.
    assert.match(text, /^ {2}shipped {7}S1481 in src\/cart\.js:\d+ +1 attempt: /m);
    assert.match(text, /^ {2}shipped {7}S1126 in src\/discounts\.js:\d+ +1 attempt: /m);
    assert.match(text, /^ {2}shipped {7}S3358 in src\/shipping\.js:\d+ +2 attempts: /m);
    assert.match(text, /^ {2}rejected {6}S2486 in /m);
    assert.match(text, /^ {2}Cable: cut .+ in, restored .+ later\.$/m);
    const held = /fixes held: (\d+); released: (\d+)\./.exec(text);
    assert.ok(held, text);
    assert.ok(Number(held[1]) >= 1, "at least the fix made while the line was cut was held");
    assert.equal(held[2], held[1], "everything held was released");
    assert.match(text, /The crew's view: 1 outage on record/);
    assert.match(text, /finished steps repeated: 0$/m);
    assert.doesNotMatch(text, /^ERR /m);
  });

  test("--serve: the control room opens before the crew starts, stays open after the night, and closes when told", async () => {
    const out: string[] = [];
    const log = mock.method(console, "log", (...args: unknown[]) => void out.push(args.join(" ")));
    const error = mock.method(console, "error", (...args: unknown[]) => void out.push(`ERR ${args.join(" ")}`));
    const text = () => out.join("\n");
    let close = () => {};
    const until = new Promise<void>((done) => (close = done));
    const ended: { done: boolean; code?: number; error?: unknown } = { done: false };
    const night = runDemo({ pullThePlug: false, quiet: true, seed: 7, baseDir: base, fixDelayMs: 100, analysisDelayMs: 300, serve: { port: 0, until } }).then(
      (code) => void Object.assign(ended, { done: true, code }),
      (failure: unknown) => void Object.assign(ended, { done: true, error: failure }),
    );
    const waitFor = async <T>(what: string, check: () => T | null | undefined | false): Promise<T> => {
      const deadline = Date.now() + 90_000;
      while (Date.now() < deadline) {
        const value = check();
        if (value) return value;
        if (ended.done) throw new Error(`The demo ended before ${what} (exit ${ended.code}, ${String(ended.error)}):\n${text()}`);
        await sleep(50);
      }
      throw new Error(`Timed out waiting for ${what}:\n${text()}`);
    };
    try {
      const link = await waitFor("the control room's link", () => /^Control room: (http:\/\/127\.0\.0\.1:\d+\/\?key=[\w-]+)$/m.exec(text())?.[1]);
      const trade = await fetch(link, { redirect: "manual" });
      assert.equal(trade.status, 303);
      const cookie = (trade.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
      const room = new URL(link).origin;
      const state = async () => (await (await fetch(`${room}/api/state`, { headers: { cookie } })).json()) as ControlRoomState;

      await waitFor("the night's end", () => /^The control room is still open at http:/m.test(text()));
      assert.ok(text().indexOf("Control room: ") < text().search(/^Demo night /m), "the room opened before the night ran");
      const shown = (await state()).night;
      assert.deepEqual([shown?.phase, shown?.simulated, shown?.report, shown?.crew.running], ["done", true, true, false]);
      assert.equal(shown?.items.filter((item) => item.status === "shipped").length, 4);
      assert.equal((await fetch(`${room}/report`, { headers: { cookie } })).status, 200);
      assert.equal(ended.done, false, "the demo waits with the room open");

      close();
      await night;
      assert.equal(ended.code, 0, text());
      await assert.rejects(fetch(`${room}/api/state`, { headers: { cookie } }), "the room is closed once the demo returns");
      assert.doesNotMatch(text(), /^ERR /m);
    } finally {
      close();
      await night;
      log.mock.restore();
      error.mock.restore();
    }
  });
});
