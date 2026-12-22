import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join, resolve } from "node:path";
import { after, before, describe, mock, test } from "node:test";
import { main } from "../src/cli.ts";
import { DEMO_ORDER, prepareDemo, type PreparedDemo } from "../src/demo/demo.ts";
import { FONT_DIR } from "../src/fonts.ts";
import { readOrders } from "../src/orders.ts";
import { lastEvents, MAX_BODY, startControlRoom, type ControlRoom, type ControlRoomState } from "../src/serve.ts";
import { tempDir } from "./helpers.ts";

const CLI = resolve(import.meta.dirname, "..", "src", "cli.ts");

interface Answer {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

/** One request to the control room, with full control over the headers (fetch would not let a test set Host). */
function call(port: number, path: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Answer> {
  return new Promise((done, fail) => {
    // The test runs the crew and server in one process. A busy CLI can outlive a pooled socket's idle timeout.
    const req = request({ agent: false, host: "127.0.0.1", port, path, method: options.method ?? "GET", headers: options.headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => done({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", fail);
    req.end(options.body);
  });
}

/** Runs the CLI in this process with its console output captured. */
async function cli(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const log = mock.method(console, "log", (...args: unknown[]) => void out.push(args.join(" ")));
  const error = mock.method(console, "error", (...args: unknown[]) => void err.push(args.join(" ")));
  try {
    return { code: await main(argv), out: out.join("\n"), err: err.join("\n") };
  } finally {
    log.mock.restore();
    error.mock.restore();
  }
}

describe("the control room", () => {
  const base = tempDir("nightshift-serve-");
  const saved: NodeJS.ProcessEnv = {};
  let demo: PreparedDemo;
  let room: ControlRoom;
  let key: string;
  let signedIn: Record<string, string>;
  let page: Record<string, string>;

  const json = async (path: string) => JSON.parse((await call(room.port, path, { headers: signedIn })).body) as ControlRoomState;
  const post = (path: string, body: unknown, headers: Record<string, string> = page) =>
    call(room.port, path, { method: "POST", headers: { ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });

  before(async () => {
    for (const name of Object.keys(process.env)) {
      if (/^(SONAR_|NIGHTSHIFT_|TIRION_|GITHUB_TOKEN$|GH_TOKEN$|SLACK_|DISCORD_|NODE_TEST_CONTEXT$)/.test(name)) {
        saved[name] = process.env[name];
        delete process.env[name];
      }
    }
    demo = await prepareDemo({ seed: 7, baseDir: base, fixDelayMs: 100, analysisDelayMs: 300, order: false });
    room = await startControlRoom({ config: demo.config, port: 0 });
    key = new URL(room.url).searchParams.get("key") ?? "";
    signedIn = { Host: `127.0.0.1:${room.port}`, Cookie: `night_shift_key=${key}` };
  });
  after(async () => {
    Object.assign(process.env, saved);
    await room?.close();
    await demo?.simulator.close();
  });

  test("only a browser with the key gets in, and the key becomes a strict cookie that leaves the address bar", async () => {
    assert.match(room.url, /^http:\/\/127\.0\.0\.1:\d+\/\?key=[\w-]{32}$/);
    const host = { Host: `127.0.0.1:${room.port}` };
    const shut = await call(room.port, "/", { headers: host });
    assert.equal(shut.status, 401);
    assert.match(shut.body, /Open the link that <code>night-shift serve<\/code> printed/);
    for (const [header, value] of Object.entries({
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
      "cross-origin-opener-policy": "same-origin",
    })) {
      assert.equal(shut.headers[header], value, header);
    }
    assert.equal((await call(room.port, "/?key=not-the-key", { headers: host })).status, 401);
    const trade = await call(room.port, `/?key=${key}`, { headers: host });
    assert.equal(trade.status, 303);
    assert.equal(trade.headers.location, "/");
    assert.deepEqual(trade.headers["set-cookie"], [`night_shift_key=${key}; HttpOnly; SameSite=Strict; Path=/`]);

    const open = await call(room.port, "/", { headers: signedIn });
    assert.equal(open.status, 200);
    assert.equal(open.headers["content-type"], "text/html; charset=utf-8");
    const csp = String(open.headers["content-security-policy"]);
    assert.match(csp, /default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'/);
    assert.match(csp, /font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'/);
    assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
    const token = /<meta name="night-shift-token" content="([\w-]+)">/.exec(open.body)?.[1];
    assert.ok(token && token !== key, "the page carries its own token, not the key");
    assert.doesNotMatch(open.body, /https?:\/\/|<script>|\son\w+=/, "no other origin, no inline script, no inline handlers");
    page = { ...signedIn, "Content-Type": "application/json", "X-Night-Shift-Token": token };

    assert.equal((await call(room.port, "/api/recovery", { headers: host })).status, 401);
    assert.equal((await call(room.port, "/recovery", { headers: signedIn })).status, 200);
    assert.equal((await post("/api/recovery", { kind: "suite" }, { ...page, "X-Night-Shift-Token": "invalid" })).status, 403);
    assert.equal((await post("/api/recovery", { kind: "case", mask: 16 })).status, 400);
    assert.equal((await post("/api/recovery", { kind: "package", path: "/not-allowed" })).status, 409);
    const api = await call(room.port, "/api/state", { headers: host });
    assert.equal(api.status, 401);
    assert.match(JSON.parse(api.body).error, /Open the link night-shift serve printed/);
    // A page elsewhere that points its own name at 127.0.0.1 still sends that name as the Host.
    const rebound = await call(room.port, "/api/state", { headers: { ...signedIn, Host: `attacker.example:${room.port}` } });
    assert.equal(rebound.status, 421);
    assert.equal((await call(room.port, "/api/state", { headers: { ...signedIn, Host: `localhost:${room.port}` } })).status, 200);
  });

  test("its own script and styles, and nothing else", async () => {
    const js = await call(room.port, "/app.js", { headers: { Host: `127.0.0.1:${room.port}` } });
    assert.equal(js.status, 200);
    assert.equal(js.headers["content-type"], "text/javascript; charset=utf-8");
    assert.doesNotMatch(js.body, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/, "the page writes text, never HTML");
    assert.match(js.body, /textContent/);
    const css = await call(room.port, "/app.css", { headers: { Host: `127.0.0.1:${room.port}` } });
    assert.equal(css.headers["content-type"], "text/css; charset=utf-8");
    assert.match(css.body, /^:root\{color-scheme:light;--cream:#ece5d6/, "the morning report's palette comes first");
    assert.match(css.body, /@font-face\{font-family:"EB Garamond";font-style:normal;[^}]*src:url\(\/fonts\/eb-garamond\.woff2\) format\("woff2"\)\}/);
    // The fonts load without the key, like the stylesheet, so the locked page has them too: they hold nothing of the night.
    const font = await call(room.port, "/fonts/eb-garamond.woff2", { headers: { Host: `127.0.0.1:${room.port}` } });
    assert.equal(font.status, 200);
    assert.equal(font.headers["content-type"], "font/woff2");
    assert.equal(font.headers["content-length"], String(statSync(join(FONT_DIR, "eb-garamond.woff2")).size));
    assert.equal(font.headers["cache-control"], "max-age=86400");
    assert.equal((await call(room.port, "/fonts/nope.woff2", { headers: signedIn })).status, 404);
    assert.equal((await call(room.port, "/fonts/..%2Fapp.js", { headers: signedIn })).status, 404);
    assert.equal((await call(room.port, "/nope", { headers: signedIn })).status, 404);
    const put = await call(room.port, "/api/state", { method: "PUT", headers: signedIn });
    assert.equal(put.status, 405);
    assert.equal(put.headers.allow, "GET, HEAD");
    const head = await call(room.port, "/api/state", { method: "HEAD", headers: signedIn });
    assert.equal(head.status, 200);
    assert.equal(head.body, "");
  });

  test("before any night: the project, no night, and the files an order may name", async () => {
    const state = await json("/api/state");
    assert.equal(state.project, "patient");
    assert.equal(state.night, null);
    assert.deepEqual(state.orders, []);
    assert.deepEqual(state.events, []);
    const { files } = JSON.parse((await call(room.port, "/api/files", { headers: signedIn })).body) as { files: string[] };
    assert.ok(files.includes("src/cart.js") && files.includes("test/report.test.js"), files.join(", "));
    assert.ok(!files.includes("vendor/legacy.js"), "outside rules.include and rules.exclude");
    for (const path of ["/report", "/log", "/receipts/AZnsDemo01-a1.md"]) assert.equal((await call(room.port, path, { headers: signedIn })).status, 404, path);
  });

  test("guard preview requires the local page and refuses destinations, commands and implicit path inputs", async () => {
    const path = "/api/guard";
    assert.equal((await call(room.port, path)).status, 401);
    assert.equal((await call(room.port, "/guard")).status, 401);
    const selection = { through: 3, skip: [2], keep: [] };
    assert.equal((await post(path, selection, { ...signedIn, "Content-Type": "application/json" })).status, 403);
    for (const extra of [{ to: "checkout" }, { key: "file" }, { test: ["git"] }, { skip: ["2"] }, { keep: [false] }]) {
      assert.equal((await post(path, { ...selection, ...extra })).status, 400);
    }
  });

  test("vault reads need the room key and a rehearsal accepts only the scenario and roles", async () => {
    const path = "/api/vault";
    assert.equal((await call(room.port, path)).status, 401);
    const action = { mask: 7, scenario: "clean" };
    assert.equal((await post(path, action, { ...signedIn, "Content-Type": "application/json" })).status, 403);
    assert.equal((await post(path, { ...action, to: "other" })).status, 400);
    assert.equal((await post(path, { ...action, mask: 9 })).status, 400);
    assert.equal((await post(path, { ...action, scenario: "restore" })).status, 400);
  });

  test("the rescue lab accepts only source numbers chosen from its local configuration", async () => {
    const path = "/api/salvage";
    assert.equal((await call(room.port, path)).status, 401);
    assert.equal((await post(path, { mask: 1 }, { ...signedIn, "Content-Type": "application/json" })).status, 403);
    assert.equal((await post(path, { mask: 1, path: "/other" })).status, 400);
    assert.equal((await post(path, { mask: 16 })).status, 400);
    assert.equal((await post(path, { mask: -1 })).status, 400);
    assert.equal((await post(path, { mask: 1.5 })).status, 400);
  });

  test("an order from the page: only the page's own JSON request, with its token, reaches the ledger", async () => {
    // The order the demo's scripted Tirion stand-in knows how to carry out, so the night below can ship it.
    const order = { text: DEMO_ORDER.text, file: DEMO_ORDER.path };
    assert.equal((await post("/api/orders", order, { "Content-Type": "application/json", Host: `127.0.0.1:${room.port}` })).status, 401, "no cookie");
    const noToken = await post("/api/orders", order, { ...signedIn, "Content-Type": "application/json" });
    assert.equal(noToken.status, 403);
    assert.match(JSON.parse(noToken.body).error, /Only the control room's own page/);
    assert.equal((await post("/api/orders", order, { ...page, "X-Night-Shift-Token": "forged" })).status, 403, "wrong token");
    assert.equal((await post("/api/orders", order, { ...page, "Content-Type": "text/plain" })).status, 415, "a form post cannot pass for JSON");
    assert.equal((await post("/api/orders", order, { ...page, Origin: "https://attacker.example" })).status, 403, "another origin");
    assert.equal((await post("/api/orders", order, { ...page, "Sec-Fetch-Site": "cross-site" })).status, 403, "another site");
    assert.equal((await post("/api/orders", order, { ...page, Origin: `http://127.0.0.1:${room.port}`, "Sec-Fetch-Site": "same-origin" })).status, 201);
    assert.equal(readOrders(demo.config.stateDir).length, 1);

    const refusals: [unknown, number, RegExp][] = [
      [{ text: "x".repeat(MAX_BODY), file: "src/cart.js" }, 413, /Keep the request under 4096 bytes/],
      ["not json", 400, /The body must be a JSON object/],
      [[1, 2], 400, /The body must be a JSON object/],
      [{ text: "Do it" }, 400, /An order names the one file it may change/],
      [{ text: "Do it", file: "src/cart.js", line: 0 }, 400, /The line must be a whole number from 1/],
      [{ text: "Do it", file: "src/cart.js", line: "3" }, 400, /The line must be a whole number from 1/],
      [{ text: "Do it", file: "src/nope.js" }, 400, /src\/nope\.js is not a file in .*An order changes one file that is already there/],
      [{ text: "Do it", file: "vendor/legacy.js" }, 400, /outside the paths the crew may touch/],
      [{ text: "Do it", file: "../outside.js" }, 400, /is not a path inside the repository/],
      [{ text: "   ", file: "src/cart.js" }, 400, /An order needs words/],
      [{ text: "y".repeat(501), file: "src/cart.js" }, 400, /keep it under 500/],
    ];
    for (const [body, status, message] of refusals) {
      const answer = await post("/api/orders", body);
      assert.equal(answer.status, status, JSON.stringify(body).slice(0, 60));
      assert.match(JSON.parse(answer.body).error, message);
    }
    assert.equal(readOrders(demo.config.stateDir).length, 1, "nothing refused reached the ledger");

    const state = await json("/api/state");
    assert.deepEqual(
      state.orders.map(({ id, text, path, line, status, statusText, cancellable }) => ({ id, text, path, line, status, statusText, cancellable })),
      [{ id: 1, text: DEMO_ORDER.text, path: "test/report.test.js", line: null, status: "waiting", statusText: "waiting for the next night", cancellable: true }],
    );
  });

  test("taking an order back: once, from the page, and never one that is not there", async () => {
    const left = await post("/api/orders", { text: "Add a test for an empty cart", file: "test/cart.test.js", line: 1 });
    assert.equal(left.status, 201);
    assert.deepEqual([JSON.parse(left.body).order.id, JSON.parse(left.body).order.line], [2, 1]);
    assert.equal((await post("/api/orders/2/cancel", {}, { ...signedIn, "Content-Type": "application/json" })).status, 403, "no token");
    const cancelled = await post("/api/orders/2/cancel", {});
    assert.equal(cancelled.status, 200);
    assert.equal(JSON.parse(cancelled.body).order.status, "cancelled");
    const again = await post("/api/orders/2/cancel", {});
    assert.equal(again.status, 409);
    assert.match(JSON.parse(again.body).error, /Order 2 is already cancelled/);
    assert.equal((await post("/api/orders/9/cancel", {})).status, 404);
    assert.equal((await call(room.port, "/api/orders/1/cancel", { headers: signedIn })).status, 405, "a link cannot cancel an order");
  });

  test("a night as the crew works it: the page follows it live, then serves the report, the receipts and the log", async () => {
    const out = mock.method(console, "log", () => undefined);
    const phases = new Set<string>();
    let night: Promise<number> | undefined;
    try {
      night = main(["start", "--no-supervisor", "--quiet", "--config", demo.configPath]);
      let finished = false;
      night.then(
        () => (finished = true),
        () => (finished = true),
      );
      while (!finished) {
        const state = await json("/api/state");
        if (state.night) phases.add(state.night.phase);
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(await night, 0);
    } finally {
      out.mock.restore();
    }
    assert.ok(phases.has("working"), `the page saw the night at work (saw ${[...phases].join(", ")})`);

    const state = await json("/api/state");
    const view = state.night;
    assert.ok(view);
    assert.equal(view.phase, "done");
    assert.equal(view.simulated, true);
    assert.equal(view.report, true);
    assert.deepEqual(view.crew, { processes: 1, restarts: 0, running: false });
    assert.deepEqual(view.line, { down: false, since: null, outages: 0, reason: null });
    assert.equal(view.plan?.orders, 1);
    assert.match(view.plan?.source ?? "", /SonarQube/);
    // The same sentence as the morning report: the order is not counted as something SonarQube reported.
    assert.match(view.plan?.sentence ?? "", /^The Dispatcher read \d+ open issues from SonarQube and 1 Night Order, and picked \d+ within the risk budget/);
    const first = view.items[0];
    assert.ok(first);
    assert.deepEqual([first.label, first.rule, first.order, first.status], ["Order 1 in test/report.test.js", "Night Order 1", 1, "shipped"]);
    assert.match(first.statusText, /ready for review/);
    assert.match(first.pr?.label ?? "", /^branch night-shift\/\S+\/order-1$/);
    assert.equal(first.pr?.url, null);
    assert.ok(state.events.length > 0 && state.events.length <= 40);
    assert.ok(state.events.some((e) => e.actor === "Dispatcher"));
    assert.deepEqual(Object.keys(state.events[0] ?? {}).sort(), ["actor", "at", "kind", "message"], "log lines, without their data");
    const taken = state.orders[0];
    assert.match(taken?.statusText ?? "", /^shipped \(night \S+, branch night-shift\/\S+\/order-1\)$/);
    assert.equal(taken?.cancellable, false);

    const report = await call(room.port, "/report", { headers: signedIn });
    assert.equal(report.status, 200);
    assert.equal(report.headers["content-type"], "text/html; charset=utf-8");
    assert.match(String(report.headers["content-security-policy"]), /^default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:;/);
    assert.match(report.body, /<html/);
    assert.match(report.body, /@font-face\{font-family:"EB Garamond";[^}]*src:url\(data:font\/woff2;base64,/, "the report carries its fonts");
    const receipt = await call(room.port, `/receipts/${encodeURIComponent(first.receipt ?? "none")}`, { headers: signedIn });
    assert.equal(receipt.status, 200);
    assert.equal(receipt.headers["content-type"], "text/plain; charset=utf-8");
    assert.match(receipt.body, /Night Order 1/);
    for (const path of ["/receipts/..%2F..%2F..%2F.nightshift%2Fcurrent-night.md", "/receipts/%2e%2e%2fstate.md", "/receipts/.hidden.md", "/receipts/../state.json"]) {
      assert.equal((await call(room.port, path, { headers: signedIn })).status, 404, path);
    }
    const log = await call(room.port, "/log", { headers: signedIn });
    assert.equal(log.status, 200);
    assert.match(log.body, /Dispatcher/);
  });

  test("a port already taken is named, not a crash", async () => {
    await assert.rejects(startControlRoom({ config: demo.config, port: room.port }), new RegExp(`Port ${room.port} is taken\\. Pick another with --port <n>, or --port 0 for any free port\\.`));
  });

  test("night-shift serve: a bad --port is a usage error, and --port without --serve is one for the demo", async () => {
    const bad = await cli("serve", "--port", "x", "--config", demo.configPath);
    assert.equal(bad.code, 2);
    assert.match(bad.err, /--port must be a whole number from 0 to 65535 \(got "x"\)/);
    assert.equal((await cli("serve", "--port", "70000", "--config", demo.configPath)).code, 2);
    const demoPort = await cli("demo", "--port", "4800");
    assert.equal(demoPort.code, 2);
    assert.match(demoPort.err, /--port is for the control room: night-shift demo --serve --port <n>/);
  });

  test("night-shift serve prints the link, answers on it, and closes on Ctrl+C", async () => {
    const child = spawn(process.execPath, [CLI, "serve", "--port", "0", "--config", demo.configPath], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.setEncoding("utf8");
    const link = await new Promise<string>((done, fail) => {
      child.stdout.on("data", (chunk: string) => {
        out += chunk;
        const found = /: (http:\/\/127\.0\.0\.1:\d+\/\?key=[\w-]+)/.exec(out);
        if (found?.[1]) done(found[1]);
      });
      child.once("exit", (code) => fail(new Error(`serve exited with ${code} before printing its link: ${out}`)));
    });
    assert.match(out, /^Night Shift control room for patient: http:/);
    const url = new URL(link);
    const trade = await call(Number(url.port), `/?${url.searchParams}`, { headers: { Host: url.host } });
    assert.equal(trade.status, 303);
    const exited = new Promise<number | null>((done) => child.once("exit", (code) => done(code)));
    if (process.platform === "win32") {
      // Node's child.kill("SIGINT") maps to TerminateProcess on Windows, so the Ctrl+C handler never runs.
      child.kill();
      await exited;
      return;
    }
    child.kill("SIGINT");
    assert.equal(await exited, 0);
    assert.match(out, /Control room closed\./);
  });
});

test("log keeps the requested valid events in order across interrupted writes", () => {
  const file = join(tempDir("shift-events-"), "events.jsonl");
  const event = (message: string) => JSON.stringify({ at: "2026-01-01T00:00:00Z", actor: "Crew", kind: "info", message });
  writeFileSync(file, [event("old"), event("first"), "{", "{}", event("second"), "{", ""].join("\n"));
  assert.deepEqual(lastEvents(file, 2).map((row) => row.message), ["first", "second"]);
  assert.deepEqual(lastEvents(file, 0), []);
});
