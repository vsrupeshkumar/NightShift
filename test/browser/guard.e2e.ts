import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { defaultConfig } from "../../src/config.ts";
import { startControlRoom } from "../../src/serve.ts";
import { GuardLab } from "../../src/guard/lab.ts";
import { sampleTimeline } from "../../src/guard/demo.ts";
import { tempDir } from "../helpers.ts";

const launch = () => createRequire(import.meta.url)("playwright").chromium.launch({ executablePath: process.env.CHROMIUM_PATH });

test("agent timeline, overlap, conflict resolution, mobile and JSON evidence use real restores", async () => {
  const browser = await launch();
  const room = await startControlRoom({ config: defaultConfig(), guard: new GuardLab(), labOnly: true, port: 0 });
  try {
    const page = await browser.newPage({ viewport: { width: 1380, height: 950 } });
    const errors: string[] = [];
    page.on("pageerror", (e: Error) => errors.push(e.message));
    const ready = async (hasText: string) => page.locator("#status").filter({ hasText }).waitFor({ timeout: 200000 });
    await page.goto(room.url);
    await ready("Rollback verified");
    assert.match(await page.locator("#trace").innerText(), /Codex merged/);
    assert.equal(await page.locator("#through").inputValue(), "3");
    if (process.env.SCREENSHOTS) await page.screenshot({ path: join(process.env.SCREENSHOTS, "guard.png"), fullPage: true });
    await page.locator("#through").selectOption("4");
    assert.equal(await page.locator("#save").isVisible(), false);
    await page.locator("#play").click();
    await ready("Review required");
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(await page.evaluate("document.documentElement.scrollWidth <= innerWidth"));
    assert.match(await page.locator("#conflicts").innerText(), /price.txt/);
    await page.locator("#search").click();
    await page.locator("#searchState").filter({ hasText: "2 verified" }).waitFor({ timeout: 240000 });
    assert.match(await page.locator("#routes").innerText(), /Also remove #4/);
    assert.match(await page.locator("#routes").innerText(), /Keep all edits to price.txt/);
    assert.ok(await page.evaluate("document.documentElement.scrollWidth <= innerWidth"));
    if (process.env.SCREENSHOTS) await page.screenshot({ path: join(process.env.SCREENSHOTS, "guard-mobile.png"), fullPage: true });
    await page.getByRole("button", { name: "Review this plan" }).first().click();
    await ready("Rollback verified");
    const receipt = page.waitForEvent("download");
    await page.locator("#save").click();
    const proof = JSON.parse(readFileSync(await (await receipt).path(), "utf8"));
    assert.deepEqual(proof.keep, ["price.txt"]);
    assert.equal(proof.result.exported, false);
    await page.getByRole("button", { name: "Claude", exact: true }).click();
    assert.equal(await page.locator("#play").isDisabled(), true);
    assert.deepEqual(errors, []);
  } finally { await room.close(); await browser.close(); }
});

test("real archive has no default rollback and never exposes storage paths", async () => {
  const input = sampleTimeline(tempDir("guard-real-lab-"));
  const browser = await launch();
  const room = await startControlRoom({ config: defaultConfig(), guard: new GuardLab(input), labOnly: true, port: 0 });
  try {
    const page = await browser.newPage();
    await page.goto(room.url);
    await page.getByText("Timeline loaded").waitFor({ timeout: 60000 });
    assert.equal(await page.locator("#play").isDisabled(), true);
    assert.equal(await page.locator("#through").inputValue(), "4");
    const json = await page.evaluate("fetch('/api/guard').then(r=>r.text())");
    for (const path of [input.key, input.state, input.repo]) assert.ok(!json.includes(path));
    await page.getByRole("button", { name: "Remove checkpoint 4" }).click();
    await page.locator("#play").click();
    await page.getByText("Rollback verified").waitFor({ timeout: 150000 });
    assert.ok(!(await page.locator("#raw").innerText()).includes(input.repo));
  } finally { await room.close(); await browser.close(); }
});

test("mobile syntax rehearsal narrows one checkpoint and invalidates a changed selection", async () => {
  const { scenario } = await import("../../scripts/causal-drill.ts");
  const input = scenario(tempDir("causal-browser-"));
  const browser = await launch();
  const room = await startControlRoom({ config: defaultConfig(), guard: new GuardLab(input), labOnly: true, port: 0 });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.goto(room.url);
    await page.getByText("Timeline loaded").waitFor({ timeout: 60000 });
    await page.getByRole("button", { name: "Remove checkpoint 2" }).click();
    await page.locator("#depth").selectOption("statement");
    assert.ok(await page.locator("#play").isDisabled());
    await page.locator("#source").fill("quote.cjs");
    await page.locator("#symbol").fill("quote");
    await page.locator("#play").click();
    await page.getByText("Rollback verified").waitFor({ timeout: 90000 });
    const receipt = JSON.parse(await page.locator("#raw").textContent());
    assert.equal(receipt.partial.statement, 1);
    assert.equal(receipt.result.exported, false);
    assert.match(await page.locator("#trace").innerText(), /partially undone/);
    assert.ok(await page.evaluate("document.documentElement.scrollWidth <= innerWidth"));
    await page.locator("#statement").fill("2");
    assert.ok(await page.locator("#save").isHidden());
  } finally { await room.close(); await browser.close(); }
});
