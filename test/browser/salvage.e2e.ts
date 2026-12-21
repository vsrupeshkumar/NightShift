import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { defaultConfig } from "../../src/config.ts";
import { startControlRoom } from "../../src/serve.ts";
import { RescueLab } from "../../src/recovery/rescue-lab.ts";
import { example } from "../../src/recovery/rescue-example.ts";
import { tempDir } from "../helpers.ts";

const home = tempDir("stillgone-salvage-");
test("rehearse a minimum set, withdraw a crucial copy, inspect the blocked receipt on mobile", async () => {
  const browser = await createRequire(import.meta.url)("playwright").chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  const room = await startControlRoom({ config: defaultConfig(), labOnly: true, rescue: new RescueLab(undefined, true), port: 0 });
  try {
    const page = await browser.newPage({ viewport: { width: 1360, height: 880 } });
    const errors: string[] = [];
    page.on("pageerror", (e: Error) => errors.push(e.message));
    await page.goto(room.url);
    const status = (hasText: string) => page.locator("#rescueStatus").filter({ hasText }).waitFor({ timeout: 120_000 });
    await status("Verified");
    assert.match(await page.locator("#stats").innerText(), /6 \/ 16/);
    assert.match(await page.locator("#trail").innerText(), /approved.txt/);
    assert.doesNotMatch(await page.locator("#trail").innerText(), /decoy/);
    if (process.env.SCREENSHOTS) await page.screenshot({ path: join(process.env.SCREENSHOTS, "rescue.png"), fullPage: true });
    await page.getByRole("button", { name: "Review copy + Editor export" }).click();
    await status("Verified");
    assert.match(await page.locator("#stats").innerText(), /1 \/ 4/);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "Review copy", exact: true }).click();
    assert.equal(await page.locator("#saveProof").isVisible(), false);
    await page.locator("#recheck").click();
    await status("Rescue blocked");
    assert.match(await page.locator("#trail").innerText(), /Unresolved/);
    assert.ok(await page.evaluate("document.documentElement.scrollWidth <= innerWidth"));
    if (process.env.SCREENSHOTS) await page.screenshot({ path: join(process.env.SCREENSHOTS, "rescue-mobile.png"), fullPage: true });
    const download = page.waitForEvent("download");
    await page.locator("#saveProof").click();
    assert.match((await download).suggestedFilename(), /^stillgone-rescue-.*\.json$/);
    await page.getByRole("link", { name: "Crew room" }).click();
    await page.getByRole("button", { name: "@inspector gaps" }).click();
    assert.match(await page.locator("#messages").innerText(), /Staged · price.txt/);
    await page.getByRole("link", { name: "Evidence" }).click();
    assert.match(await page.locator("#rescueNote").innerText(), /2 unresolved/);
    await page.getByRole("link", { name: "Recovery lab" }).click();
    await page.locator("#trial").waitFor({ state: "visible", timeout: 10000 });
    assert.ok(await page.locator("#trial").isVisible());
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await room.close();
  }
});

test("a selected damaged package gets its own private rehearsal without disclosing absolute paths", async () => {
  const rescue = new RescueLab(example(home), true);
  const browser = await createRequire(import.meta.url)("playwright").chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  const room = await startControlRoom({ config: defaultConfig(), labOnly: true, rescue, port: 0 });
  try {
    const page = await browser.newPage();
    await page.goto(room.url);
    await page.locator("#rescueStatus").filter({ hasText: "Verified" }).waitFor({ timeout: 120_000 });
    assert.match(await page.locator("#rescueOrigin").innerText(), /Private local rescue/i);
    assert.match(await page.locator("#copies").innerText(), /Snapshot 1/);
    assert.doesNotMatch(await page.locator("body").innerText(), /stillgone-salvage-/);
  } finally {
    await browser.close();
    await room.close();
  }
});
