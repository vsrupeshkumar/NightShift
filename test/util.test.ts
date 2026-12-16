import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  clockTime,
  errorMessage,
  execArgv,
  formatDuration,
  globToRegExp,
  localDate,
  localStamp,
  matchesAny,
  numberUnitPairs,
  plural,
  readJson,
  readJsonLines,
  resolveEnd,
  seededRandom,
  shortKey,
  sleep,
  toArgv,
  trimTrailingSlashes,
  writeJsonAtomic,
} from "../src/util.ts";
import { tempDir } from "./helpers.ts";

describe("files", () => {
  test("writeJsonAtomic writes whole JSON and leaves no temp file", () => {
    const dir = tempDir();
    const file = join(dir, "nested", "state.json");
    writeJsonAtomic(file, { a: 1, list: [1, 2] });
    assert.deepEqual(readJson(file), { a: 1, list: [1, 2] });
    writeJsonAtomic(file, { a: 2 });
    assert.deepEqual(readJson(file), { a: 2 });
    assert.equal(readJson(join(dir, "missing.json")), undefined);
  });

  test("readJsonLines skips a torn last line, as a SIGKILL mid-write leaves it", () => {
    const dir = tempDir();
    const file = join(dir, "events.jsonl");
    appendFileSync(file, '{"n":1}\n\n{"n":2}\n{"n":3, "tor');
    assert.deepEqual(readJsonLines(file), [{ n: 1 }, { n: 2 }]);
    assert.deepEqual(readJsonLines(join(dir, "none.jsonl")), []);
  });
});

describe("globs", () => {
  test("** spans folders, * and ? stay inside one", () => {
    assert.ok(globToRegExp("src/**").test("src/a/b/c.js"));
    assert.ok(globToRegExp("**/*.test.js").test("test/cart.test.js"));
    assert.ok(globToRegExp("**/*.test.js").test("cart.test.js"));
    assert.ok(!globToRegExp("src/*.js").test("src/a/b.js"));
    assert.ok(globToRegExp("src/?.js").test("src/a.js"));
    assert.ok(!globToRegExp("src/?.js").test("src/ab.js"));
    assert.ok(globToRegExp("a+b(c).js").test("a+b(c).js"));
    assert.ok(matchesAny("vendor/legacy.js", ["dist/**", "vendor/**"]));
    assert.ok(!matchesAny("src/cart.js", ["dist/**", "vendor/**"]));
  });
});

describe("time", () => {
  const from = new Date(2026, 11, 17, 22, 15, 0);

  test("resolveEnd reads durations from now", () => {
    assert.equal(resolveEnd("+6h30m", from).getTime() - from.getTime(), 6.5 * 3_600_000);
    assert.equal(resolveEnd("+90m", from).getTime() - from.getTime(), 90 * 60_000);
    assert.equal(resolveEnd("+45s", from).getTime() - from.getTime(), 45_000);
    assert.equal(resolveEnd("+6h 30m", from).getTime() - from.getTime(), 6.5 * 3_600_000);
  });

  test("resolveEnd reads a clock time as the next one, rolling over midnight", () => {
    const end = resolveEnd("06:30", from);
    assert.equal(end.getDate(), 18);
    assert.equal(end.getHours(), 6);
    assert.equal(end.getMinutes(), 30);
    assert.equal(resolveEnd("23:00", from).getDate(), 17);
  });

  test("resolveEnd refuses what it cannot read", () => {
    assert.throws(() => resolveEnd("+6x", from), /Cannot read the duration/);
    assert.throws(() => resolveEnd("+", from), /Cannot read the duration/);
    assert.throws(() => resolveEnd("+6", from), /Cannot read the duration/);
    assert.throws(() => resolveEnd("+5constructor", from), /Cannot read the duration/);
    assert.throws(() => resolveEnd("tomorrow", from), /Cannot read the end time/);
    assert.throws(() => resolveEnd("25:00", from), /not a time of day/);
  });

  test("formatting", () => {
    assert.equal(formatDuration(0), "0s");
    assert.equal(formatDuration(59_400), "59s");
    assert.equal(formatDuration(61_000), "1m01s");
    assert.equal(formatDuration(3_725_000), "1h02m");
    assert.equal(formatDuration(-5), "0s");
    assert.equal(clockTime(new Date(2026, 0, 2, 3, 4, 5)), "03:04:05");
    assert.equal(localDate(new Date(2026, 0, 2, 3, 4, 5)), "2026-01-02");
    assert.match(localStamp(new Date(2026, 0, 2, 3, 4, 5)), /^2026-01-02 03:04:05 [+-]\d{2}:\d{2}$/);
  });

  test("sleep resolves early when aborted", async () => {
    const controller = new AbortController();
    const started = Date.now();
    const waiting = sleep(10_000, controller.signal);
    controller.abort();
    await waiting;
    assert.ok(Date.now() - started < 1_000);
    await sleep(1, AbortSignal.abort());
  });
});

describe("small helpers", () => {
  test("seededRandom replays the same sequence for the same seed", () => {
    const a = seededRandom(7);
    const b = seededRandom(7);
    const c = seededRandom(8);
    const first = [a(), a(), a()];
    assert.deepEqual(first, [b(), b(), b()]);
    assert.notDeepEqual(first, [c(), c(), c()]);
    for (const x of first) assert.ok(x >= 0 && x < 1);
  });

  test("words and keys", () => {
    assert.equal(plural(1, "fix", "fixes"), "1 fix");
    assert.equal(plural(3, "fix", "fixes"), "3 fixes");
    assert.equal(plural(0, "drill"), "0 drills");
    assert.equal(shortKey("AZnsDemo01"), "AZnsDemo01");
    assert.equal(shortKey("AZns1234567890"), "AZns…7890");
    assert.equal(errorMessage(new Error("boom")), "boom");
    assert.equal(errorMessage("plain"), "plain");
    assert.deepEqual(toArgv("  npm   test -- --watch=false "), ["npm", "test", "--", "--watch=false"]);
    assert.deepEqual(toArgv(["node", "a b"]), ["node", "a b"]);
  });
});

describe("execArgv", () => {
  test("runs with no shell, feeds stdin and keeps output", async () => {
    const dir = tempDir();
    const result = await execArgv(process.execPath, ["-e", "process.stdin.pipe(process.stdout); console.error('to stderr')"], { cwd: dir, input: "$(echo not-expanded)" });
    assert.equal(result.code, 0);
    assert.equal(result.stdout, "$(echo not-expanded)");
    assert.match(result.stderr, /to stderr/);
    assert.equal(result.timedOut, false);
  });

  test("stops a program that runs past its time limit", async () => {
    const result = await execArgv(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], { cwd: tempDir(), timeoutMs: 200 });
    assert.equal(result.timedOut, true);
    assert.notEqual(result.code, 0);
  });

  test("rejects a program that does not exist", async () => {
    await assert.rejects(execArgv("definitely-not-a-program-nightshift", [], { cwd: tempDir() }), /ENOENT/);
  });

  test("keeps only the tail of long output", async () => {
    const result = await execArgv(process.execPath, ["-e", "process.stdout.write('x'.repeat(5000) + 'END')"], { cwd: tempDir(), keepChars: 100 });
    assert.equal(result.stdout.length, 100);
    assert.ok(result.stdout.endsWith("END"));
  });
});

test("readJson parses what writeJsonAtomic wrote, byte for byte", () => {
  const file = join(tempDir(), "x.json");
  writeJsonAtomic(file, { a: "é" });
  assert.equal(readFileSync(file, "utf8"), '{\n  "a": "é"\n}\n');
});

describe("parsing without backtracking", () => {
  test("numbers with units are read by a plain scan", () => {
    assert.deepEqual(numberUnitPairs("1h30min"), [[1, "h"], [30, "min"]]);
    assert.deepEqual(numberUnitPairs(" 6h 30m "), [[6, "h"], [30, "m"]]);
    assert.deepEqual(numberUnitPairs(""), []);
    assert.equal(numberUnitPairs("6"), null);
    assert.equal(numberUnitPairs("h"), null);
    assert.equal(numberUnitPairs("6H"), null);
    assert.equal(numberUnitPairs("1h-2m"), null);
  });

  test("trailing slashes come off a URL", () => {
    assert.equal(trimTrailingSlashes("https://sonarcloud.io//"), "https://sonarcloud.io");
    assert.equal(trimTrailingSlashes("https://api.github.com"), "https://api.github.com");
    assert.equal(trimTrailingSlashes("///"), "");
  });
});
