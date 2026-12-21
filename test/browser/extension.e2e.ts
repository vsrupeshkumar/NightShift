import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { test } from "node:test";
import { defaultConfig } from "../../src/config.ts";
import { startControlRoom } from "../../src/serve.ts";
import { GuardLab } from "../../src/guard/lab.ts";
import { checkpoint, init } from "../../src/guard/guard.ts";
import { newKey } from "../../src/vault/format.ts";
import { tempDir, makeRepo } from "../helpers.ts";

type Page = {
  url(): string;
  exposeFunction(name: string, callback: (message: object) => Promise<boolean>): Promise<void>;
  evaluate<T>(expression: string): Promise<T>;
};
type Listener = (message: object, sender: object, reply: (ok: boolean) => void) => void;

// Headless shell has no extension loader. Run the same scripts with only Chrome transport simulated.
async function transport(lab: Page, github: Page, extension: string) {
  let dispatch: Listener;
  let state = {};
  const code = (file: string) => readFileSync(join(extension,file),"utf8");
  const chrome = {
    runtime: { onMessage: { addListener: (listener: Listener) => { dispatch = listener; } } },
    storage: { session: { get: async () => state, set: async (value: object) => { state = value; } } },
    tabs: {
      update: async () => {},
      sendMessage: async (id: number, message: object, options: { documentId:string }) => {
        assert.equal(id,1);
        assert.equal(options.documentId,"doc1");
        return lab.evaluate("window.receive && new Promise(resolve => window.receive(" + JSON.stringify(message) + ", {id:'fixture'},resolve))");
      },
    },
  };
  runInNewContext(code("bridge.js"), { chrome, URL });
  for (const [i,page] of [lab,github].entries()) {
    await page.exposeFunction("sendToWorker", message => new Promise<boolean>(resolve => {
      dispatch(message, { frameId:0, tab:{id:i+1}, documentId:"doc"+(i+1), url:page.url() }, resolve);
    }));
  }
  return async (page: Page, file: string) => page.evaluate(`(() => {
    const chrome = {runtime:{id:"fixture",sendMessage:window.sendToWorker,onMessage:{addListener:fn=>window.receive=fn}}};
    ${code(file)}
  })()`);
}

const native = process.env.EXTENSION_CHROME;
test("GitHub to Python rehearsal · " + (native ? "installed MV3" : "simulated Chrome transport"), async () => {
  const root = tempDir(), key = join(root, "key.sgkey"), state = join(root, "state");
  const { dir: repo } = await makeRepo({ "shop.py": "def quote():\n    return 100\n" });
  newKey(key);
  init({ repo, key, state });
  checkpoint({ key, state }, { begin: "Editor" });
  writeFileSync(join(repo, "shop.py"), "def quote():\n    return 120\n");
  checkpoint({ key, state }, { end: "Editor" });
  const extension = resolve("extension");
  const chromium = createRequire(import.meta.url)("playwright").chromium;
  const browser = native ? await chromium.launchPersistentContext(join(root, "chrome"), {
    executablePath: native, headless: true, ignoreDefaultArgs: ["--disable-extensions"],
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension],
  }) : await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  const room = await startControlRoom({ config: defaultConfig(), guard: new GuardLab({ key, state }), labOnly: true, port: 0 });
  try {
    const lab = await browser.newPage(), github = await browser.newPage();
    const inject = native ? undefined : await transport(lab,github,extension);
    await lab.goto(room.url);
    await inject?.(lab,"local.js");
    await lab.getByRole("button", { name: "Pair GitHub" }).click();
    await lab.getByText(/Paired until reload/).waitFor();
    // Fixture is served in-process. No real account or GitHub network call is involved.
    await github.route("https://github.com/**", (route: { fulfill: (response: object) => Promise<void> }) =>
      route.fulfill({ contentType: "text/html", body: "<code>quote</code>" }));
    await github.goto("https://github.com/example/checkout/blob/main/shop.py");
    await inject?.(github,"github.js");
    await github.locator("code").dblclick();
    await github.getByRole("button", { name: "Open in StillGone" }).click();
    await lab.getByText(/From example\/checkout/).waitFor({ timeout: 8000 });
    assert.equal(await lab.locator("#source").inputValue(), "shop.py");
    assert.equal(await lab.locator("#symbol").inputValue(), "quote");
    assert.ok(await lab.locator("#play").isDisabled());
    await lab.getByRole("button", { name: "Remove checkpoint 2" }).click();
    await lab.locator("#play").click();
    await lab.getByText("Rollback verified").waitFor();
    const receipt = JSON.parse(await lab.locator("#raw").textContent());
    assert.equal(receipt.partial.symbol,"quote");
    assert.equal(receipt.result.exported,false);
    await lab.reload();
    await lab.getByText("Timeline loaded").waitFor();
    await github.reload();
    await inject?.(github,"github.js");
    await github.getByRole("button", { name: "Open in StillGone" }).click();
    await github.getByText("Pair your local Guard tab first").waitFor({ timeout: 8000 });
  } finally { await browser.close(); await room.close(); }
});
