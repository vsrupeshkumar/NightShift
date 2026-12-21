import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { defaultConfig } from "../../src/config.ts";
import { startControlRoom } from "../../src/serve.ts";
import { VaultLab } from "../../src/vault/lab.ts";
import { demoVault } from "../../src/vault/drill.ts";
import { tempDir } from "../helpers.ts";

const home = tempDir("vault-browser-");
const launch = () => createRequire(import.meta.url)("playwright").chromium.launch({ executablePath: process.env.CHROMIUM_PATH });

test("one generation across disjoint damage, two-part restore, overlapping loss and mobile receipt", async () => {
  const browser = await launch();
  const room = await startControlRoom({ config: defaultConfig(), vault: new VaultLab(), labOnly: true, port: 0 });
  try {
    const page = await browser.newPage({ viewport: { width: 1380, height: 990 } });
    const errors: string[] = [];
    page.on("pageerror", (e: Error) => errors.push(e.message));
    const ready = async (hasText: string) => page.locator("#status").filter({ hasText }).waitFor({ timeout: 150_000 });
    await page.goto(room.url);
    await ready("Git restore verified");
    assert.match(await page.locator("#facts").innerText(), /0 \/ 3/);
    const id = await page.locator("#setId").innerText();
    if (process.env.SCREENSHOTS) await page.screenshot({ path: join(process.env.SCREENSHOTS, "vault.png"), fullPage: true });
    await page.getByRole("button", { name: "Intact" }).click();
    await ready("Git restore verified");
    await page.getByRole("button", { name: "Test A + C" }).click();
    await ready("Git restore verified");
    assert.equal(await page.locator("#setId").innerText(), id);
    assert.match(await page.locator("#facts").innerText(), /2 \/ 3/);
    await page.getByRole("button", { name: "Part A" }).click();
    assert.equal(await page.locator("#receipt").isVisible(), false);
    await page.locator("#run").click();
    await ready("Recovery blocked");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "Overlap" }).click();
    await ready("Recovery blocked");
    assert.match(await page.locator("#advice").innerText(), /131072–262143/);
    assert.match(await page.locator("#next").innerText(), /drafts.json/);
    assert.equal(await page.locator("#setId").innerText(), id);
    assert.ok(await page.evaluate("document.documentElement.scrollWidth <= innerWidth"));
    if (process.env.SCREENSHOTS) await page.screenshot({ path: join(process.env.SCREENSHOTS, "vault-mobile.png"), fullPage: true });
    const download = page.waitForEvent("download");
    await page.locator("#receipt").click();
    const proof = JSON.parse(readFileSync(await (await download).path(), "utf8")).proof;
    assert.equal(proof.missing, 1);
    assert.equal(proof.tree, null);
    await page.getByRole("button", { name: "Try the editor export" }).click();
    await ready("Git restore verified");
    assert.equal(await page.locator("#setId").innerText(), id);
    assert.match(await page.locator("#next").innerText(), /extra evidence/);
    assert.match(await page.locator("#map").innerText(), /Rescued/);
    assert.ok(await page.evaluate("document.documentElement.scrollWidth <= innerWidth"));
    await page.getByRole("link", { name: "Recovery lab" }).click();
    assert.ok(await page.locator("#trial").isVisible());
    assert.ok(await page.evaluate("document.documentElement.scrollWidth <= innerWidth"));
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await room.close(); }
});

test("real part mode has no damage controls, no key paths, and reports a Git tree", async () => {
  const v = demoVault(home);
  const browser = await launch();
  const room = await startControlRoom({ config: defaultConfig(), labOnly: true, vault: new VaultLab({ key: v.key, parts: v.parts.slice(1) }), port: 0 });
  try {
    const page = await browser.newPage();
    await page.goto(room.url);
    await page.locator("#status").filter({ hasText: "Git restore verified" }).waitFor({ timeout: 120_000 });
    assert.equal(await page.locator("#tree").innerText(), v.receipt.tree.slice(0, 12));
    assert.equal(await page.locator("#scenarios").isVisible(), false);
    const payload = await page.locator("#raw").textContent();
    assert.ok(!payload.includes(home) && !payload.includes(".sgkey"));
  } finally { await browser.close(); await room.close(); }
});
