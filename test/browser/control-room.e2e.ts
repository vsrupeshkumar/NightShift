/**
 * The control room in a real browser: Chromium opens the link, leaves a Night Order through the form, and follows a demo
 * night to its end. Any script error, and anything the Content-Security-Policy blocks, fails the test.
 *
 * Run it with `npm run test:browser`. It needs Playwright and its Chromium installed on this machine; it is not part of
 * `npm test`, so CI, which has no browser, runs the HTTP-level tests in test/serve.test.ts instead. Set SCREENSHOTS to a
 * folder to keep a screenshot of the page before, during and after the night.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { main } from "../../src/cli.ts";
import { DEMO_ORDER, prepareDemo, type PreparedDemo } from "../../src/demo/demo.ts";
import { startControlRoom, type ControlRoom } from "../../src/serve.ts";
import { tempDir } from "../helpers.ts";

/** Playwright, from wherever this machine has it; the project does not depend on it. */
function playwright(): any {
  try {
    return createRequire(import.meta.url)("playwright");
  } catch {
    throw new Error("The browser test needs Playwright and its Chromium on this machine (npm install -g playwright, then npx playwright install chromium).");
  }
}

const shots = process.env.SCREENSHOTS;
// Made here, not in before(): tempDir's clean-up belongs to the file, and would otherwise run as soon as before() ends.
const base = tempDir("nightshift-browser-");
let demo: PreparedDemo;
let room: ControlRoom;
let browser: any;

before(async () => {
  for (const name of Object.keys(process.env)) if (/^(SONAR_|NIGHTSHIFT_|TIRION_|GITHUB_TOKEN$|GH_TOKEN$|SLACK_|DISCORD_)/.test(name)) delete process.env[name];
  demo = await prepareDemo({ seed: 7, baseDir: base, fixDelayMs: 700, analysisDelayMs: 1_200, order: false });
  room = await startControlRoom({ config: demo.config, port: 0 });
  browser = await playwright().chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
});
after(async () => {
  await browser?.close();
  await room?.close();
  await demo?.simulator.close();
});

test("a person opens the link, leaves a Night Order, and watches the night through to the morning report", async () => {
  if (shots) mkdirSync(shots, { recursive: true });
  // Reduced motion: no smooth scrolling caught half-way in a screenshot.
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: shots ? 2 : 1, reducedMotion: "reduce" });
  const problems: string[] = [];
  page.on("pageerror", (error: Error) => problems.push(`script error: ${error.message}`));
  // Whatever the Content-Security-Policy blocks becomes a script error, and so a problem. The page's CSP allows no eval,
  // so the waits below use selectors rather than JavaScript predicates; this project type-checks without the DOM's types,
  // so the one script here is a string.
  await page.addInitScript({
    content: `document.addEventListener("securitypolicyviolation", (e) => { throw new Error("the CSP blocked " + e.blockedURI + " (" + e.violatedDirective + ")"); });`,
  });
  const phase = (name: string, timeout: number) => page.waitForSelector(`#phases li.now[data-phase="${name}"]`, { timeout });
  const shot = async (name: string) => {
    if (shots) await page.screenshot({ path: join(shots, name) });
  };

  await page.goto(room.url);
  assert.equal(page.url(), `http://127.0.0.1:${room.port}/`, "the key leaves the address bar");
  await page.waitForSelector("#live.on");
  assert.match(await page.textContent("#subtitle"), /^patient · no night on record yet/);

  assert.ok(await page.isDisabled("#ask-query"));
  await page.fill("#order-text", "Do it");
  await page.fill("#order-file", "vendor/legacy.js");
  await page.click("#order-submit");
  await page.waitForSelector("#order-msg.bad");
  assert.match(await page.textContent("#order-msg"), /vendor\/legacy\.js is outside the paths the crew may touch/);

  await page.fill("#order-text", DEMO_ORDER.text);
  await page.fill("#order-file", DEMO_ORDER.path);
  await page.click("#order-submit");
  await page.waitForSelector("#order-msg.good");
  assert.equal(await page.textContent("#order-msg"), "Order 1 is in. The crew takes it first at the next night.");
  await page.locator("#orders li .state", { hasText: /^waiting for the next night/ }).waitFor();
  assert.equal(await page.inputValue("#order-text"), "", "the form is ready for the next order");
  await shot("control-room-before.png");

  const log = console.log;
  console.log = () => undefined;
  let night: Promise<number> | undefined;
  try {
    night = main(["start", "--no-supervisor", "--quiet", "--config", demo.configPath]);
    await phase("working", 60_000);
    await page.waitForSelector("#items tr:nth-child(5)", { timeout: 60_000 });
    await page.waitForSelector("#items tr .pill.good", { timeout: 60_000 });
    await shot("control-room-working.png");
    assert.equal(await night, 0);
  } finally {
    console.log = log;
  }
  await phase("done", 30_000);
  await page.waitForSelector("#links a[href='/report']", { timeout: 10_000 });
  await shot("control-room-done.png");

  assert.match(await page.textContent("#plan"), /^The Dispatcher read 7 open issues from SonarQube and 1 Night Order, and picked 5 within the risk budget \(14 of 20 points\)\.$/);
  const rows: string[] = await page.$$eval("#items tr", (trs: any[]) => trs.map((tr) => tr.innerText.replace(/\s+/g, " ")));
  assert.match(rows[0] ?? "", /^Order 1 in test\/report\.test\.js .*ready for review 1 order-1 receipt$/);
  assert.equal(rows.filter((r) => /ready for review/.test(r)).length, 4);
  assert.match(rows[4] ?? "", /^S2486 in src\/settings\.js:9 .*rejected by Inspector/);
  const kpis: string[] = await page.$$eval(".kpi", (cards: any[]) => cards.map((c) => c.innerText.replace(/\s+/g, " ")));
  assert.ok(kpis.includes("Ready for review 4 of 5 items taken on"), kpis.join(" / "));
  assert.ok(kpis.includes("Crew off shift no restarts"), kpis.join(" / "));
  assert.match(await page.textContent("#orders li .state"), /^shipped \(night \S+, branch night-shift\/\S+\/order-1\)/);
  assert.equal(await page.$$eval("#orders button", (b: unknown[]) => b.length), 0, "an order the crew took on cannot be taken back");

  const ask = async (question: string) => {
    await page.fill("#ask-query", question);
    await page.press("#ask-query", "Enter");
    return page.textContent("#ask-title");
  };
  await page.click("#ask-prompts button:first-child");
  assert.match(await page.textContent("#ask-title"), /4 of 5 ready/);
  assert.equal(await page.locator("#ask-sources li").count(), 5);
  assert.match(await ask("What failed?"), /1 item needing attention/);
  assert.match(await page.textContent("#ask-sources"), /S2486/);
  await page.click("#ask-sources button");
  assert.equal(await page.inputValue("#order-file"), "src/settings.js");
  assert.equal(await page.inputValue("#order-line"), "9");
  assert.match(await page.inputValue("#order-text"), /S2486/);
  await page.fill("#order-text", "Keep this draft");
  await page.click("#ask-sources button");
  assert.equal(await page.inputValue("#order-text"), "Keep this draft");
  assert.equal(await page.locator("#orders li").count(), 1);
  assert.match(await ask("Why was settings.js rejected?"), /1 matching item/);
  assert.match(await page.getAttribute("#ask-sources a", "href"), /^\/receipts\//);
  assert.match(await ask("What was skipped?"), /3 skipped items/);
  assert.match(await ask("Show me revenue forecasts"), /No matching evidence/);
  assert.match(await ask("Which fixes needed retries?"), /1 ready fix after multiple attempts/);
  assert.equal(await page.getAttribute("#ask-jump", "href"), "#replay");
  const answerFile = page.waitForEvent("download");
  await page.click("#ask-save");
  const answer = readFileSync(await (await answerFile).path(), "utf8");
  assert.match(answer, /DEMO/);
  assert.match(answer, /Which fixes needed retries/);
  assert.doesNotMatch(answer, /night-shift-token/);
  if (shots) await page.locator("#ask").screenshot({ path: join(shots, "ask.png") });
  await page.waitForSelector("#replay");
  assert.match(await page.textContent("#replay-a"), /4 ready/);
  assert.match(await page.textContent("#replay-summary"), /ready fix.*lost/);
  if (shots) await page.locator("#replay").screenshot({ path: join(shots, "comparison.png") });
  await page.locator("#sweep button").first().click();
  assert.match(await page.textContent("#replay-b"), /0 ready/);
  await page.click("#replay-best");
  assert.match(await page.textContent("#replay-b"), /4 ready/);
  await page.locator("#risk-limit").press("Home");
  assert.match(await page.textContent("#replay-summary"), /lost/);
  const download = page.waitForEvent("download");
  await page.click("#replay-save");
  const comparison = JSON.parse(readFileSync(await (await download).path(), "utf8"));
  assert.equal(comparison.baseline.ready, 4);
  assert.equal(comparison.candidate.budget, 1);
  assert.equal(comparison.simulated, true);
  assert.equal(comparison.policies.length, 28);
  for (const policy of comparison.policies) {
    assert.ok(policy.risk <= policy.budget);
    assert.ok(policy.ready <= comparison.baseline.ready);
    assert.ok(policy.attempts <= comparison.baseline.attempts);
  }
  await page.click("#replay-reset");
  assert.match(await page.textContent("#replay-summary"), /same attempt count/);
  await page.setViewportSize({ width: 375, height: 812 });
  assert.ok(await page.locator("#ask").evaluate((panel: any) => panel.scrollWidth <= panel.clientWidth));
  if (shots) {
    await page.setViewportSize({ width: 375, height: 1200 });
    await page.locator("#ask").evaluate((panel: any) => panel.scrollIntoView({ block: "start" }));
    await page.locator("#ask").screenshot({ path: join(shots, "ask-mobile.png") });
    await page.setViewportSize({ width: 375, height: 812 });
  }
  if (shots) await page.locator("#replay").screenshot({ path: join(shots, "comparison-mobile.png") });
  assert.ok(await page.locator("#replay").evaluate((panel: any) => panel.scrollWidth <= panel.clientWidth));
  await page.setViewportSize({ width: 1280, height: 900 });

  const entries = page.locator("#log li");
  const total = await entries.count();
  assert.ok(total > 0);
  await page.click("#log-pause");
  assert.match(await page.textContent("#log-note"), /Paused/);
  await page.fill("#log-search", "no-match-0123456789");
  await page.waitForSelector("#log-empty");
  await page.click("#log-reset");
  assert.equal(await entries.count(), total);
  await page.selectOption("#log-filter", "attention");
  assert.equal(await entries.count(), await page.locator("#log .warn, #log .bad").count());
  await page.click("#log-pause");
  await page.click("#log-reset");
  assert.equal(await page.getAttribute("#log-pause", "aria-pressed"), "false");

  const report = await browser.newPage();
  report.on("pageerror", (error: Error) => problems.push(`report script error: ${error.message}`));
  await report.context().addCookies(await page.context().cookies());
  await report.goto(`http://127.0.0.1:${room.port}/report`);
  assert.match(await report.title(), /^Night Shift handover: /);
  assert.deepEqual(problems, []);
});
