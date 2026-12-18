import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { defaultConfig } from "../src/config.ts";
import { applyBrief, parseBrief } from "../src/demo/tirion-standin.ts";
import { writePrOffline, type PrFacts } from "../src/model.ts";
import {
  addOrder,
  cancelOrder,
  cleanOrderPath,
  cleanOrderText,
  issueLabel,
  MAX_ORDER_TEXT,
  orderBranch,
  orderIssue,
  ordersFile,
  ordersForNight,
  readOrders,
  returnUnfinished,
  settleOrders,
  type NightOrder,
} from "../src/orders.ts";
import { plan } from "../src/planner.ts";
import { issueRow, renderReceipt, type ReceiptInput } from "../src/receipt.ts";
import type { SonarIssue } from "../src/sonar.ts";
import { TrustLedger, trustOf } from "../src/trust.ts";
import { renderBrief, type Job } from "../src/workflow.ts";
import { tempDir, writeFiles } from "./helpers.ts";

const order = (over: Partial<NightOrder> = {}): NightOrder => ({
  id: 1,
  text: "Add a test for refunds",
  path: "test/report.test.js",
  line: null,
  createdAt: "2026-12-17T22:40:00.000Z",
  status: "waiting",
  night: null,
  lastSkip: null,
  ...over,
});

const issue = (key: string, over: Partial<SonarIssue> = {}): SonarIssue => ({
  key,
  rule: "javascript:S1481",
  severity: "MINOR",
  type: "CODE_SMELL",
  path: `src/${key}.js`,
  line: 1,
  message: "m",
  effortMinutes: 5,
  tags: [],
  createdAt: "2026-12-01T00:00:00Z",
  ...over,
});

describe("the orders ledger", () => {
  test("orders are numbered in the order they were left, and read back as the ledger adds them up", () => {
    const dir = tempDir();
    const first = addOrder(dir, { text: "  Add a test\nfor refunds  ", path: "./test/report.test.js" });
    const second = addOrder(dir, { text: "Name the magic number in cart.js", path: "src/cart.js", line: 7 });
    assert.ok(first.ok && second.ok);
    assert.deepEqual(
      readOrders(dir).map((o) => [o.id, o.status, o.text, o.path, o.line]),
      [
        [1, "waiting", "Add a test for refunds", "test/report.test.js", null],
        [2, "waiting", "Name the magic number in cart.js", "src/cart.js", 7],
      ],
    );
    assert.equal(readFileSync(ordersFile(dir), "utf8").trim().split("\n").length, 2, "one line per event");
  });

  test("an order with no words, too many words, a bad line or a path outside the repository is refused", () => {
    const dir = tempDir();
    const refused = [
      addOrder(dir, { text: " \t\n", path: "src/a.js" }),
      addOrder(dir, { text: "x".repeat(MAX_ORDER_TEXT + 1), path: "src/a.js" }),
      addOrder(dir, { text: "ok", path: "../outside.js" }),
      addOrder(dir, { text: "ok", path: "/etc/passwd" }),
      addOrder(dir, { text: "ok", path: "src/a.js", line: 0 }),
    ];
    assert.deepEqual(
      refused.map((r) => r.ok),
      [false, false, false, false, false],
    );
    assert.deepEqual(readOrders(dir), [], "nothing reached the ledger");
  });

  test("words are cleaned to one line, and only plain repository paths pass", () => {
    assert.equal(cleanOrderText("Add\u0000 a\ttest\r\n  please\u007f"), "Add a test please");
    assert.equal(cleanOrderPath("src\\cart.js"), "src/cart.js");
    for (const bad of ["", "C:/x.js", "src/../x.js", "src//x.js", "src/./x.js", "src/"]) assert.equal(cleanOrderPath(bad), null, bad);
  });

  test("a waiting order can be cancelled once; a planned one cannot", () => {
    const dir = tempDir();
    addOrder(dir, { text: "one", path: "src/a.js" });
    addOrder(dir, { text: "two", path: "src/b.js" });
    assert.ok(cancelOrder(dir, 1).ok);
    const again = cancelOrder(dir, 1);
    assert.ok(!again.ok && /already cancelled/.test(again.error));
    settleOrders(dir, "2026-12-18", { picked: [{ issue: orderIssue(order({ id: 2 })) }], skipped: [] });
    const planned = cancelOrder(dir, 2);
    assert.ok(!planned.ok && /taken on by night 2026-12-18/.test(planned.error));
    const missing = cancelOrder(dir, 9);
    assert.ok(!missing.ok && /no order 9/.test(missing.error));
  });

  test("planning writes each order once, keeps the reason it left one, and a restart re-plans the same orders", () => {
    const dir = tempDir();
    addOrder(dir, { text: "one", path: "src/a.js" });
    addOrder(dir, { text: "two", path: "src/b.js" });
    const [one, two] = readOrders(dir).map(orderIssue) as [SonarIssue, SonarIssue];
    const tonight = { picked: [{ issue: one }], skipped: [{ issue: two, reason: "costs 4 risk points; 2 of 20 left" }] };
    assert.deepEqual([...settleOrders(dir, "2026-12-18", tonight)], ["order-1"]);
    const lines = readFileSync(ordersFile(dir), "utf8").trim().split("\n").length;
    // The crew was killed after planning and plans again: the same orders, nothing new in the ledger.
    assert.deepEqual(
      ordersForNight(dir, "2026-12-18").map((o) => o.id),
      [1, 2],
    );
    assert.deepEqual([...settleOrders(dir, "2026-12-18", tonight)], ["order-1"]);
    assert.equal(readFileSync(ordersFile(dir), "utf8").trim().split("\n").length, lines);
    const [first, second] = readOrders(dir);
    assert.equal(first?.status, "planned");
    assert.equal(first?.night, "2026-12-18");
    assert.deepEqual(second?.lastSkip, { night: "2026-12-18", reason: "costs 4 risk points; 2 of 20 left" });
    assert.deepEqual(
      ordersForNight(dir, "2026-12-19").map((o) => o.id),
      [2],
      "another night sees only the order still waiting",
    );
  });

  test("an order cancelled just before the plan reached the ledger is left out", () => {
    const dir = tempDir();
    addOrder(dir, { text: "one", path: "src/a.js" });
    const [one] = readOrders(dir).map(orderIssue) as [SonarIssue];
    // The Dispatcher read the order as waiting; then the person's cancel landed before its plan did.
    appendFileSync(ordersFile(dir), `${JSON.stringify({ op: "cancel", at: new Date().toISOString(), id: 1 })}\n`);
    assert.deepEqual([...settleOrders(dir, "2026-12-18", { picked: [{ issue: one }], skipped: [] })], []);
    assert.equal(readOrders(dir)[0]?.status, "cancelled");
  });

  test("orders a night did not carry out go back to waiting, once; a verdict on a change keeps the order with its night", () => {
    const dir = tempDir();
    for (const text of ["one", "two", "three", "four"]) addOrder(dir, { text, path: `src/${text}.js` });
    const [one, two, three, four] = readOrders(dir).map(orderIssue) as [SonarIssue, SonarIssue, SonarIssue, SonarIssue];
    settleOrders(dir, "2026-12-18", { picked: [{ issue: one }, { issue: two }, { issue: three }, { issue: four }], skipped: [] });
    const items = [
      { status: "shipped", note: "", issue: one },
      { status: "not-started", note: "", issue: two },
      { status: "error", note: "Tirion could not run (no_model).", issue: three },
      { status: "rejected", note: "", issue: four },
      { status: "not-started", note: "", issue: issue("plain") },
    ];
    assert.equal(returnUnfinished(dir, "2026-12-18", items), 2);
    assert.equal(returnUnfinished(dir, "2026-12-18", items), 0, "a second report changes nothing");
    const statuses = readOrders(dir).map((o) => o.status);
    assert.deepEqual(statuses, ["planned", "waiting", "waiting", "planned"]);
    const [, second, third] = readOrders(dir);
    assert.deepEqual(second?.lastSkip, { night: "2026-12-18", reason: "The night ended before the crew got to it." });
    assert.deepEqual(third?.lastSkip, { night: "2026-12-18", reason: "Tirion could not run (no_model)." });
    assert.deepEqual(
      ordersForNight(dir, "2026-12-19").map((o) => o.text),
      ["two", "three"],
      "the next night sees both again",
    );
  });

  test("a torn last line, as after a kill mid-write, loses only that line", () => {
    const dir = tempDir();
    addOrder(dir, { text: "one", path: "src/a.js" });
    appendFileSync(ordersFile(dir), '{"op":"add","at":"2026');
    assert.equal(readOrders(dir).length, 1);
  });

  test("an order is named by its number, and gets its own branch", () => {
    const asIssue = orderIssue(order({ id: 3, line: 12 }));
    assert.equal(issueLabel(asIssue), "Order 3 in test/report.test.js:12");
    assert.equal(issueLabel(issue("a")), "S1481 in src/a.js:1");
    assert.equal(orderBranch("2026-12-18", asIssue), "night-shift/2026-12-18/order-3");
  });
});

describe("planning with orders", () => {
  const config = (over: { rules?: object; budget?: object } = {}) => {
    const base = defaultConfig();
    return { rules: { ...base.rules, ...over.rules }, guard: base.guard, budget: { ...base.budget, ...over.budget } };
  };

  test("orders come first, oldest first, whatever the rule filters and trust say", () => {
    const orders = [orderIssue(order({ id: 1, path: "src/b.js" })), orderIssue(order({ id: 2, path: "src/c.js" }))];
    const benched = new Map([["javascript:S1481", trustOf("javascript:S1481", 0, 5, 3, 0.35)]]);
    const result = plan({
      issues: [issue("a", { rule: "javascript:S2000", severity: "CRITICAL" })],
      orders,
      config: config({ rules: { severities: ["MINOR"], allow: ["javascript:S1481"] } }),
      trust: benched,
      fileExists: () => true,
    });
    assert.deepEqual(
      result.picked.map((p) => p.issue.key),
      ["order-1", "order-2"],
    );
    assert.equal(result.orders, 2);
    assert.equal(result.considered, 1);
  });

  test("an order still keeps to the paths the crew may touch, and wins its file over an issue", () => {
    const orders = [
      orderIssue(order({ id: 1, path: ".github/workflows/ci.yml" })),
      orderIssue(order({ id: 2, path: "vendor/lib.js" })),
      orderIssue(order({ id: 3, path: "src/gone.js" })),
      orderIssue(order({ id: 4, path: "src/a.js" })),
    ];
    const result = plan({ issues: [issue("a")], orders, config: config(), trust: new Map(), fileExists: (p) => p !== "src/gone.js" });
    assert.deepEqual(
      result.picked.map((p) => p.issue.key),
      ["order-4"],
    );
    assert.deepEqual(Object.fromEntries(result.skipped.map((s) => [s.issue.key, s.code])), {
      "order-1": "path-protected",
      "order-2": "path-excluded",
      "order-3": "missing-file",
      a: "per-file",
    });
  });

  test("orders count against the night's budget and fix limit", () => {
    const orders = [1, 2, 3].map((id) => orderIssue(order({ id, path: `src/o${id}.js` })));
    const skips = (result: ReturnType<typeof plan>) => Object.fromEntries(result.skipped.map((s) => [s.issue.key, s.code]));
    // An order costs 4 risk points: the third no longer fits in 10, but the cheap issue after it still does.
    const tight = plan({ issues: [issue("a")], orders, config: config({ budget: { riskPoints: 10, maxFixes: 3 } }), trust: new Map(), fileExists: () => true });
    assert.deepEqual(
      tight.picked.map((p) => [p.issue.key, p.risk]),
      [
        ["order-1", 4],
        ["order-2", 4],
        ["a", 2],
      ],
    );
    assert.deepEqual(skips(tight), { "order-3": "budget" });
    assert.deepEqual(tight.budget, { total: 10, used: 10 });
    const few = plan({ issues: [issue("a")], orders, config: config({ budget: { riskPoints: 20, maxFixes: 1 } }), trust: new Map(), fileExists: () => true });
    assert.deepEqual(
      few.picked.map((p) => p.issue.key),
      ["order-1"],
    );
    assert.deepEqual(skips(few), { "order-2": "max-fixes", "order-3": "max-fixes", a: "max-fixes" });
  });
});

describe("an order through the crew's other parts", () => {
  test("the trust ledger learns nothing from an order", async () => {
    const ledger = new TrustLedger(`${tempDir()}/trust.json`);
    const event = { verdict: "failure", issueKey: "order-1", night: "2026-12-18", attempt: 1, source: "patrol", reason: "a person closed the PR" } as const;
    assert.equal(await ledger.record({ ...event, rule: "nightshift:order" }), false);
    assert.deepEqual(await ledger.events(), []);
  });

  const job = (over: Partial<Job> = {}): Job => ({
    night: "2026-12-18",
    runId: "2026-12-18/order-1/a1",
    attempt: 1,
    issue: orderIssue(order()),
    branch: "night-shift/2026-12-18/order-1",
    worktree: "/tmp/w",
    baseSha: "abc1234",
    startSha: "abc1234",
    repairOf: [],
    pr: null,
    ...over,
  });

  test("Tirion's brief for an order carries the person's words, and lets it change the test file it names", () => {
    const brief = renderBrief(job(), { name: "Night Order", description: "" }, "  1 | import test", defaultConfig());
    assert.match(brief, /^<!-- nightshift-brief .*"order":"Add a test for refunds".* -->/);
    assert.match(brief, /# Carry out one Night Order/);
    assert.match(brief, /- Order 1, written 2026-12-17T22:40:00\.000Z: Add a test for refunds/);
    assert.match(brief, /Change only `test\/report\.test\.js`\. Do not edit other tests, lockfiles, CI or SonarQube settings\./);
    assert.match(brief, /how it carries out the order\./);
    assert.doesNotMatch(brief, /SonarQube issue|What the rule says/);
    const repair = renderBrief(job({ attempt: 2, repairOf: [{ rule: "javascript:S3504", path: "test/report.test.js", line: 4, message: "Unexpected var" }] }), { name: "Night Order", description: "" }, "", defaultConfig());
    assert.match(repair, /Carry out the order again without them:/);
  });

  test("the stand-in carries out the demo's order, and only orders it has a script for", () => {
    const dir = tempDir();
    writeFiles(dir, { "test/report.test.js": 'import { summarize } from "../src/report.js";\n\ntest("x", () => summarize([]));\n' });
    const brief = renderBrief(job(), { name: "Night Order", description: "" }, "", defaultConfig());
    const meta = parseBrief(brief);
    assert.ok(meta);
    const done = applyBrief(dir, meta);
    assert.ok(!("error" in done), JSON.stringify(done));
    assert.match(readFileSync(`${dir}/test/report.test.js`, "utf8"), /counts a refund without listing it[\s\S]*assert\.equal\(result\.refunds, 1\);\n\}\);\n$/);
    const unknown = applyBrief(dir, { ...meta, order: "Rewrite the whole module in Rust" });
    assert.ok("error" in unknown && /no script for this order/.test(unknown.error));
  });

  test("the receipt and the PR body name the order, with no SonarQube link", () => {
    const asIssue = orderIssue(order({ text: "Add a test | for refunds" }));
    assert.equal(issueRow(asIssue, null), "| Night Order | 1 at `test/report.test.js`: Add a test \\| for refunds |");
    assert.equal(issueRow(issue("a"), "https://sonar.example/issue?a"), "| SonarQube issue | [a](https://sonar.example/issue?a) `javascript:S1481` at `src/a.js:1` |");
    const receipt = renderReceipt({
      night: "2026-12-18",
      simulated: false,
      issue: asIssue,
      issueUrl: "",
      ruleName: "Night Order",
      attempt: 1,
      repairOf: [],
      branch: "night-shift/2026-12-18/order-1",
      baseSha: "abc1234",
      tirion: { status: "completed", exitCode: 0, outcome: "completed", seconds: 3, sessionId: null, note: "", commandLine: ["tirion"] },
      inspection: {
        accepted: true,
        reasons: [],
        files: [{ path: "test/report.test.js", added: 6, removed: 0 }],
        linesChanged: 6,
        testsBefore: { command: "npm test", code: 0, passed: true, timedOut: false, durationMs: 10, summary: "8 passed", tail: "" },
        testsAfter: null,
        limits: { files: 1, lines: 40, testFile: "test/report.test.js" },
      },
      explanation: "",
      scribeModel: "offline",
      commitSha: null,
      pr: null,
      gate: null,
      newIssues: [],
      verdict: "awaiting-gate",
      summary: "",
      diff: "",
    } satisfies ReceiptInput);
    assert.match(receipt, /^# Receipt: Night Order 1 in `test\/report\.test\.js` \(attempt 1\)/);
    assert.match(receipt, /\| Night Order \| 1, written 2026-12-17T22:40:00\.000Z: Add a test \\\| for refunds \|/);
    assert.doesNotMatch(receipt, /SonarQube issue|\| Rule \|/);
    assert.match(receipt, /- Scope: `test\/report\.test\.js` \+6 −0; 6 lines in all \(limits: 1 file, 40 lines, tests only in `test\/report\.test\.js`, no protected paths\)/);
  });

  test("Scribe's offline writer explains an order in the order's terms", () => {
    const facts = (accepted: boolean): PrFacts => ({
      kind: "pr",
      simulated: false,
      issue: { ...orderIssue(order()), ruleName: "Night Order" },
      attempt: 1,
      repairOf: [],
      tirion: { status: "completed", outcome: "completed", seconds: 3, note: "" },
      change: { files: [{ path: "test/report.test.js", added: 6, removed: 0 }], lines: 6 },
      inspection: { accepted, reasons: accepted ? [] : ["the tests went from green to red (8 passed, 1 failed)"], testCommand: "npm test", testsBefore: "passed", testsAfter: accepted ? "passed" : "failing" },
    });
    assert.match(writePrOffline(facts(true)), /\*\*What was ordered\.\*\* Night Order 1 at `test\/report\.test\.js`: Add a test for refunds/);
    const rejected = writePrOffline(facts(false));
    assert.match(rejected, /\*\*The order\.\*\* Night Order 1/);
    assert.match(rejected, /reword it and order it again/);
    assert.doesNotMatch(rejected, /trust in this rule/);
  });
});
