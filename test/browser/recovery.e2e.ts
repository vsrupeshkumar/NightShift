import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { defaultConfig } from "../../src/config.ts";
import { startControlRoom } from "../../src/serve.ts";
import { RecoveryDesk } from "../../src/recovery/desk.ts";
import { tempDir } from "../helpers.ts";

const home = tempDir("stillgone-browser-");
test("compare, export, ask the inspector, and replay on a phone", async () => {
  const playwright = createRequire(import.meta.url)("playwright");
  const browser = await playwright.chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  const desk = new RecoveryDesk(home);
  const room = await startControlRoom({ config: defaultConfig(), labOnly: true, desk, port: 0 });
  try {
    const page = await browser.newPage({ viewport: { width: 1360, height: 860 } });
    const errors: string[] = [];
    page.on("pageerror", (e: Error) => errors.push(e.message));
    desk.start("case", 15);
    await page.goto(room.url);
    await page.locator("#phase").filter({ hasText: "Report ready" }).waitFor({ timeout: 120_000 });
    assert.match(await page.locator("#verdict").innerText(), /different next commit/);
    if (process.env.SCREENSHOTS) await page.screenshot({ path: join(process.env.SCREENSHOTS, "desktop.png"), fullPage: true });
    await page.getByRole("button", { name: /Layered restore/ }).click();
    assert.match(await page.locator("#verdict").innerText(), /Exact workspace/);
    await page.getByRole("link", { name: "Crew room" }).click();
    await page.getByRole("button", { name: "@inspector explain" }).click();
    assert.match(await page.locator("#messages").innerText(), /drafts and deletions match/);
    await page.getByRole("link", { name: "Evidence" }).click();
    const download = page.waitForEvent("download");
    await page.locator("#export").click();
    assert.match((await download).suggestedFilename(), /\.json$/);
    await page.getByRole("link", { name: "Recovery lab" }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(await page.evaluate("document.documentElement.scrollWidth <= innerWidth"));
    if (process.env.SCREENSHOTS) await page.screenshot({ path: join(process.env.SCREENSHOTS, "mobile.png"), fullPage: true });
    await page.selectOption("#mask", "0");
    await page.locator("#trial").click();
    await page.locator("#ref").filter({ hasText: "Case 00" }).waitFor({ timeout: 120_000 });
    await page.locator("#phase").filter({ hasText: "Report ready" }).waitFor({ timeout: 120_000 });
    assert.match(await page.locator("#verdict").innerText(), /Exact workspace/);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await room.close();
  }
});
