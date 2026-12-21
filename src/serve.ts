/**
 * The control room: a page on this machine that shows the night while the crew works it, and takes Night Orders.
 *
 * Everything it shows comes from the files the crew writes as it goes (the night's state, its log, the receipts, the
 * order ledger), so it needs no network and no service beyond this process. It keeps up while the crew is killed and
 * restarted, and it shows a night the same way whether SonarQube was reachable or not.
 *
 * It listens on 127.0.0.1 only and answers only a browser that opened the link it printed. The link carries a random
 * key, and the page trades it for a cookie that the browser sends to this page alone (HttpOnly, SameSite=Strict).
 * Leaving or taking back an order also takes JSON, a token from the page, and a request from the page itself, so
 * another site open in the same browser can neither read the night nor leave an order. The page's HTML carries no data:
 * its script asks for the night as JSON and writes it with textContent, so nothing a log line or an order says can run
 * as code, and the Content-Security-Policy runs no script but the page's own.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Busy } from "./guard/admission.ts";
import { GuardLab, parseQuery } from "./guard/lab.ts";
import { VaultLab } from "./vault/lab.ts";
import type { Scenario } from "./vault/drill.ts";
import { RescueLab } from "./recovery/rescue-lab.ts";
import { RecoveryDesk } from "./recovery/desk.ts";
import type { NightShiftConfig } from "./config.ts";
import { fontFaces, loadFonts } from "./fonts.ts";
import { git } from "./git.ts";
import type { LogEvent } from "./log.ts";
import { cancelOrder, issueLabel, isOrder, leaveOrder, orderNumber, orderStatus, readOrders, type NightOrder } from "./orders.ts";
import { PALETTE } from "./report-html.ts";
import { itemLabel, planSentence, ruleText, sourceWords, statusWord } from "./report.ts";
import { currentNightId, loadNight, nightPaths, nightReader, readDrills, type NightItem, type NightPaths, type NightState, type PrRef } from "./state.ts";
import { errorMessage, isAlive, matchesAny } from "./util.ts";

export const DEFAULT_PORT = 4747;
const ASSETS = join(dirname(fileURLToPath(import.meta.url)), "control-room");
const COOKIE = "night_shift_key";
/** The largest request body the control room reads: an order is at most 500 characters. */
export const MAX_BODY = 4096;
const EVENTS_SHOWN = 40;
/** How much of the end of a file the control room reads: the night log, or the event lines. */
const LOG_TAIL = 512 * 1024;
const EVENTS_TAIL = 64 * 1024;
const FILES_FOR = 30_000;
const MAX_FILES = 2_000;
const HTML = "text/html; charset=utf-8";
const TEXT = "text/plain; charset=utf-8";
const JSON_TYPE = "application/json; charset=utf-8";

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Cache-Control": "no-store",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
} as const;
/** Everything but the page and the report: nothing loads, nothing runs. */
const STRICT_CSP = "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
/** The page: its own script, stylesheet and fonts, and requests back to this control room; no inline script, no other origin. */
const PAGE_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
/** The morning report is one self-contained page with its styles and fonts inline and no script. */
const REPORT_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** One thing the crew took on tonight, as the page shows it. */
export interface ItemView {
  readonly key: string;
  readonly label: string;
  readonly rule: string;
  readonly order: number | null;
  readonly status: string;
  readonly statusText: string;
  readonly attempts: number;
  readonly risk: number;
  readonly file: string;
  readonly line: number | null;
  readonly attemptSeconds: readonly (number | null)[];
  readonly note: string;
  /** A pull request, with its link; or the local branch the fix is on, in publish mode local. */
  readonly pr: { readonly label: string; readonly url: string | null; readonly branch: string } | null;
  readonly gate: string | null;
  /** The receipt of the last finished attempt, served at /receipts/<name>. */
  readonly receipt: string | null;
}

export interface NightView {
  readonly id: string;
  readonly phase: string;
  readonly simulated: boolean;
  readonly startedAt: string;
  readonly endAt: string;
  readonly finishedAt: string | null;
  readonly line: { readonly down: boolean; readonly since: string | null; readonly outages: number; readonly reason: string | null };
  readonly crew: { readonly processes: number; readonly restarts: number; readonly running: boolean };
  readonly drills: number;
  readonly plan: {
    /** What the Dispatcher read and picked, in the morning report's own words. */
    readonly sentence: string;
    readonly considered: number;
    readonly orders: number;
    readonly budget: { readonly total: number; readonly used: number };
    readonly source: string;
    readonly skipped: readonly { readonly label: string; readonly reason: string }[];
  } | null;
  readonly items: readonly ItemView[];
  readonly report: boolean;
}

export interface OrderView {
  readonly id: number;
  readonly text: string;
  readonly path: string;
  readonly line: number | null;
  readonly createdAt: string;
  readonly status: string;
  readonly statusText: string;
  readonly cancellable: boolean;
}

export interface EventView {
  readonly at: string;
  readonly actor: string;
  readonly kind: string;
  readonly message: string;
}

/** What GET /api/state answers: the current night, the Night Orders, and the last lines of the night's log. */
export interface ControlRoomState {
  readonly project: string;
  readonly now: string;
  readonly night: NightView | null;
  readonly orders: readonly OrderView[];
  readonly events: readonly EventView[];
}

/** The last `bytes` of a file, without the line the cut fell in. */
function tail(file: string, bytes: number): { readonly text: string; readonly cut: boolean } {
  if (!existsSync(file)) return { text: "", cut: false };
  const size = statSync(file).size;
  const length = Math.min(size, bytes);
  const buffer = Buffer.alloc(length);
  const fd = openSync(file, "r");
  try {
    readSync(fd, buffer, 0, length, size - length);
  } finally {
    closeSync(fd);
  }
  const text = buffer.toString("utf8");
  if (length === size) return { text, cut: false };
  return { text: text.slice(text.indexOf("\n") + 1), cut: true };
}

/** The night's last log lines, read from the end of the event file so a long night costs no more than a short one. */
export function lastEvents(file: string, count: number): EventView[] {
  const out: EventView[] = [];
  if (count <= 0) return out;
  const lines = tail(file, EVENTS_TAIL).text.split("\n");
  while (lines.length && out.length < count) {
    const line = lines.pop()!;
    if (!line.trim()) continue;
    try {
      const { at, actor, kind, message } = JSON.parse(line) as LogEvent;
      if ([at, actor, kind, message].every((field) => typeof field === "string")) {
        out.push({ at, actor, kind, message });
      }
    } catch {
      // The crew may be writing this line right now, or was killed while writing it; the rest are intact.
    }
  }
  return out.reverse();
}

const httpsOnly = (url: string | null): string | null => (url?.startsWith("https://") ? url : null);

function prView(pr: PrRef | null): ItemView["pr"] {
  if (!pr) return null;
  if (pr.local) return { label: `branch ${pr.branch}`, url: null, branch: pr.branch };
  return { label: pr.number === null ? "pull request" : `PR #${pr.number}`, url: httpsOnly(pr.url), branch: pr.branch };
}

function receiptOf(item: NightItem, paths: NightPaths): string | null {
  const finished = item.attempts.filter((a) => a.outcome !== null).at(-1);
  if (!finished) return null;
  const file = paths.receipt(item.key, finished.n);
  return existsSync(file) ? basename(file) : null;
}

function itemView(item: NightItem, paths: NightPaths): ItemView {
  return {
    key: item.key,
    label: itemLabel(item),
    rule: ruleText(item),
    order: isOrder(item.issue) ? orderNumber(item.issue) : null,
    status: item.status,
    statusText: statusWord(item.status),
    attempts: item.attempts.length,
    risk: item.risk,
    file: item.issue.path,
    line: item.issue.line,
    attemptSeconds: item.attempts.map((attempt) => attempt.outcome?.tirion.seconds ?? null),
    note: item.note,
    pr: prView(item.pr),
    gate: item.gate?.state ?? null,
    receipt: receiptOf(item, paths),
  };
}

function planView(night: NightState): NightView["plan"] {
  const plan = night.plan;
  if (!plan) return null;
  const source = sourceWords(plan.source);
  return {
    sentence: planSentence(night, source),
    considered: plan.considered,
    orders: plan.orders ?? 0,
    budget: plan.budget,
    source,
    skipped: plan.skipped.map((s) => ({ label: issueLabel(s), reason: s.reason })),
  };
}

export function nightView(night: NightState, paths: NightPaths): NightView {
  const outages = night.outages ?? [];
  const latest = outages.at(-1);
  const open = latest?.to === null ? latest : null;
  const last = night.processes.at(-1);
  return {
    id: night.id,
    phase: night.phase,
    simulated: night.simulated,
    startedAt: night.startedAt,
    endAt: night.endAt,
    finishedAt: night.finishedAt,
    line: { down: open !== null, since: open?.from ?? null, outages: outages.length, reason: open?.reason ?? null },
    crew: {
      processes: night.processes.length,
      restarts: Math.max(0, night.processes.length - 1),
      running: Boolean(last && last.endedAt === null && isAlive(last.pid)),
    },
    drills: readDrills(paths.drills).length,
    plan: planView(night),
    items: night.items.map((item) => itemView(item, paths)),
    report: existsSync(paths.reportHtml),
  };
}

function orderView(order: NightOrder, nightOf: (id: string) => NightState | undefined): OrderView {
  return {
    id: order.id,
    text: order.text,
    path: order.path,
    line: order.line,
    createdAt: order.createdAt,
    status: order.status,
    statusText: orderStatus(order, nightOf),
    cancellable: order.status === "waiting",
  };
}

/** The current night's paths, when there is one on record. */
function currentPaths(config: NightShiftConfig): NightPaths | null {
  const id = currentNightId(config);
  return id ? nightPaths(config, id) : null;
}

/** Everything the page shows, read fresh from the crew's files. */
export function controlRoomState(config: NightShiftConfig, now = new Date()): ControlRoomState {
  const paths = currentPaths(config);
  const night = paths ? loadNight(paths.state) : undefined;
  const nightOf = nightReader(config);
  return {
    project: config.sonar.projectKey,
    now: now.toISOString(),
    night: night && paths ? nightView(night, paths) : null,
    orders: readOrders(config.stateDir).map((order) => orderView(order, nightOf)),
    events: paths ? lastEvents(paths.events, EVENTS_SHOWN) : [],
  };
}

/** The files an order may name, for the page to suggest: in the repository, inside the crew's paths, not protected. */
async function orderableFiles(config: NightShiftConfig): Promise<string[]> {
  try {
    const listed = await git(config.repo.path, ["ls-files", "-z"], { allowFail: true, timeoutMs: 10_000 });
    if (listed.code !== 0) return [];
    const allowed = (path: string) =>
      path !== "" && matchesAny(path, config.rules.include) && !matchesAny(path, config.rules.exclude) && !matchesAny(path, config.guard.protectedPaths);
    return listed.stdout.split("\0").filter(allowed).slice(0, MAX_FILES);
  } catch {
    return [];
  }
}

interface Reply {
  readonly status: number;
  readonly type: string;
  readonly body: string | Buffer;
  readonly headers?: Readonly<Record<string, string>>;
}

const json = (status: number, value: unknown): Reply => ({ status, type: JSON_TYPE, body: JSON.stringify(value) });
const text = (status: number, body: string): Reply => ({ status, type: TEXT, body: `${body}\n` });

interface Assets {
  readonly page: string;
  readonly locked: string;
  readonly js: string;
  readonly css: string;
  readonly fonts: ReadonlyMap<string, Buffer>;
}

function loadAssets(): Assets {
  const read = (name: string) => readFileSync(join(ASSETS, name), "utf8");
  const fonts = loadFonts();
  const css = `${PALETTE}\n${fontFaces("served", fonts)}\n${read("app.css")}`;
  return { page: read("index.html"), locked: read("locked.html"), js: read("app.js") + "\n" + read("ask.js"), css, fonts };
}

interface Context {
  readonly guard: GuardLab;
  readonly guardFocus: boolean;
  readonly vault: VaultLab;
  readonly vaultFocus: boolean;
  readonly rescue: RescueLab;
  readonly desk: RecoveryDesk;
  readonly labOnly: boolean;
  readonly config: NightShiftConfig;
  readonly key: string;
  /** What the page sends back with every change, from its meta tag. */
  readonly token: string;
  readonly hosts: Set<string>;
  readonly origins: Set<string>;
  readonly assets: Assets;
  files(): Promise<string[]>;
}

const digest = (value: string): Buffer => createHash("sha256").update(value).digest();
/** Compares two secrets in constant time, whatever their lengths. */
const same = (a: string, b: string): boolean => timingSafeEqual(digest(a), digest(b));

function cookie(header: string | undefined, name: string): string | null {
  for (const part of (header ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return null;
}

function signedIn(req: IncomingMessage, ctx: Context): boolean {
  const sent = cookie(req.headers.cookie, COOKIE);
  return sent !== null && same(sent, ctx.key);
}

function locked(ctx: Context, api: boolean): Reply {
  if (api) return json(401, { error: "Open the link night-shift serve printed: it carries the key to the control room." });
  return { status: 401, type: HTML, body: ctx.assets.locked, headers: { "Content-Security-Policy": PAGE_CSP } };
}

/** The page, or the key trade: GET /?key=<key> sets the cookie and sends the browser on to a clean address. */
function home(req: IncomingMessage, ctx: Context, url: URL): Reply {
  const offered = url.searchParams.get("key");
  if (offered !== null) {
    if (!same(offered, ctx.key)) return locked(ctx, false);
    return {
      status: 303,
      type: TEXT,
      body: "Signed in. On to the control room.\n",
      headers: { Location: ctx.guardFocus ? "/guard" : ctx.vaultFocus ? "/vault" : ctx.rescue.focus ? "/recovery#salvage" : ctx.labOnly ? "/recovery" : "/", "Set-Cookie": `${COOKIE}=${ctx.key}; HttpOnly; SameSite=Strict; Path=/` },
    };
  }
  if (!signedIn(req, ctx)) return locked(ctx, false);
  if (ctx.labOnly) return { ...text(303, "Recovery lab"), headers: { Location: "/recovery" } };
  return { status: 200, type: HTML, body: ctx.assets.page.replace("__TOKEN__", ctx.token), headers: { "Content-Security-Policy": PAGE_CSP } };
}

/** Why a change to the orders is refused before it is read: only the control room's own page may make one. */
function writeRefusal(req: IncomingMessage, ctx: Context): Reply | null {
  if (!/^application\/json\s*(;|$)/i.test(req.headers["content-type"] ?? "")) return json(415, { error: "Send the request as JSON (Content-Type: application/json)." });
  const fromPage = json(403, { error: "Only the control room's own page may change the Night Orders." });
  const site = req.headers["sec-fetch-site"];
  if (site !== undefined && site !== "same-origin" && site !== "none") return fromPage;
  const origin = req.headers.origin;
  if (origin !== undefined && !ctx.origins.has(origin)) return fromPage;
  const token = req.headers["x-night-shift-token"];
  return typeof token === "string" && same(token, ctx.token) ? null : fromPage;
}

/** The request body, or null when it is larger than an order can be. */
async function readBody(req: IncomingMessage): Promise<string | null> {
  if (Number(req.headers["content-length"] ?? 0) > MAX_BODY) return null;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function bodyObject(req: IncomingMessage): Promise<{ readonly value: Record<string, unknown> } | { readonly reply: Reply }> {
  const raw = await readBody(req);
  if (raw === null) return { reply: { ...json(413, { error: `Keep the request under ${MAX_BODY} bytes: an order is a note, not a document.` }), headers: { Connection: "close" } } };
  try {
    const value: unknown = JSON.parse(raw || "{}");
    if (value !== null && typeof value === "object" && !Array.isArray(value)) return { value: value as Record<string, unknown> };
  } catch {
    // Not JSON at all; the refusal below says what the control room wants.
  }
  return { reply: json(400, { error: "The body must be a JSON object." }) };
}

/** An order's line from JSON: a whole number from 1, or none at all. Undefined when it is neither. */
function orderLine(value: unknown): number | null | undefined {
  if (value === undefined || value === null || value === "") return null;
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : undefined;
}

/** POST /api/orders: the same checks as `night-shift order`, then the ledger. */
async function postOrder(req: IncomingMessage, ctx: Context): Promise<Reply> {
  const body = await bodyObject(req);
  if ("reply" in body) return body.reply;
  const { text: words, file, line } = body.value;
  if (typeof file !== "string" || file.trim() === "") return json(400, { error: "An order names the one file it may change, such as test/report.test.js." });
  const at = orderLine(line);
  if (at === undefined) return json(400, { error: "The line must be a whole number from 1." });
  const result = leaveOrder(ctx.config, { text: typeof words === "string" ? words : "", file: file.trim(), line: at });
  return result.ok ? json(201, { order: orderView(result.order, () => undefined) }) : json(400, { error: result.error });
}

/** POST /api/orders/<id>/cancel: takes back an order the crew has not taken on yet. */
function postCancel(ctx: Context, id: number): Reply {
  if (!readOrders(ctx.config.stateDir)[id - 1]) return json(404, { error: `There is no order ${id}.` });
  const result = cancelOrder(ctx.config.stateDir, id);
  return result.ok ? json(200, { order: orderView(result.order, () => undefined) }) : json(409, { error: result.error });
}

function report(ctx: Context): Reply {
  const paths = currentPaths(ctx.config);
  if (!paths || !existsSync(paths.reportHtml)) return text(404, "No morning report yet: the Scribe writes it when the night ends.");
  return { status: 200, type: HTML, body: readFileSync(paths.reportHtml, "utf8"), headers: { "Content-Security-Policy": REPORT_CSP } };
}

function receipt(ctx: Context, name: string): Reply {
  const paths = currentPaths(ctx.config);
  // The name is one safe file name (the route allows no slash and no leading dot), so it cannot leave the receipts folder.
  const file = paths ? join(paths.runDir, "receipts", name) : null;
  if (!file || !existsSync(file)) return text(404, `No receipt ${name} for the current night.`);
  return { status: 200, type: TEXT, body: readFileSync(file, "utf8") };
}

function nightLog(ctx: Context): Reply {
  const paths = currentPaths(ctx.config);
  if (!paths || !existsSync(paths.humanLog)) return text(404, "No night log yet.");
  const { text: lines, cut } = tail(paths.humanLog, LOG_TAIL);
  return { status: 200, type: TEXT, body: cut ? `[the first lines are left out; the whole log is ${paths.humanLog}]\n${lines}` : lines };
}

type Handler = (req: IncomingMessage, ctx: Context, url: URL, match: RegExpExecArray) => Reply | Promise<Reply>;

interface Route {
  readonly path: RegExp;
  readonly methods: readonly string[];
  /** open: anyone on this machine; read: the signed-in page; write: the signed-in page, changing the orders. */
  readonly access: "open" | "read" | "write";
  readonly handle: Handler;
}

const READ = ["GET", "HEAD"] as const;

async function postRecovery(req: IncomingMessage, ctx: Context): Promise<Reply> {
  const body = await bodyObject(req);
  if ("reply" in body) return body.reply;
  const { kind, mask = 15 } = body.value;
  if (kind === "stop") {
    ctx.desk.stop();
    return json(202, ctx.desk.view());
  }
  if ((kind !== "case" && kind !== "suite" && kind !== "omissions" && kind !== "package" && kind !== "resume") ||
      typeof mask !== "number" || !Number.isInteger(mask) || mask < 0 || mask > 15) return json(400, { error: "Unknown experiment or case." });
  try {
    return json(202, ctx.desk.start(kind, mask));
  } catch (error) {
    return json(409, { error: errorMessage(error) });
  }
}

async function rescue(req: IncomingMessage, ctx: Context): Promise<Reply> {
  if (req.method === "GET") return json(200, ctx.rescue.info());
  const refusal = writeRefusal(req, ctx);
  if (refusal) return refusal;
  const body = await bodyObject(req);
  if ("reply" in body) return body.reply;
  const { mask } = body.value;
  if (Object.keys(body.value).length !== 1 || typeof mask !== "number" ||
      !Number.isInteger(mask) || mask < 0 || mask >= (1 << ctx.rescue.labels.length)) {
    return json(400, { error: "Choose from the displayed sources." });
  }
  try {
    return json(200, await ctx.rescue.check(mask));
  } catch {
    return json(409, { error: "Rescue unavailable. Check the selected copies and contract, then retry after any active run." });
  }
}

async function vaultRequest(req: IncomingMessage, ctx: Context): Promise<Reply> {
  const info = ctx.vault.info();
  if (req.method === "GET") return json(200, info);
  const refusal = writeRefusal(req, ctx);
  if (refusal) return refusal;
  const body = await bodyObject(req);
  if ("reply" in body) return body.reply;
  const { scenario, mask } = body.value;
  if (Object.keys(body.value).length !== 2 || typeof scenario !== "string" || !info.scenarios.includes(scenario as Scenario) ||
      typeof mask !== "number" || !Number.isInteger(mask) || mask < 0 || mask > 7) return json(400, { error: "Invalid scenario or role selection." });
  try {
    return json(200, await ctx.vault.run(scenario as Scenario, mask));
  } catch {
    return json(409, { error: "Unable to verify this set. Check the key, generation and distinct parts. Retry after any active rehearsal." });
  }
}

async function guardRequest(req: IncomingMessage, ctx: Context, url: URL): Promise<Reply> {
  try {
    if (req.method === "GET") return json(200, await ctx.guard.info());
    const refusal = writeRefusal(req, ctx);
    if (refusal) return refusal;
    const body = await bodyObject(req);
    if ("reply" in body) return body.reply;
    const query = parseQuery(body.value);
    if (!query) return json(400, { error: "Select checkpoints and paths from the timeline." });
    const preference = url.searchParams.get("compare") ?? undefined;
    if (preference !== undefined && (query.target || (preference !== "preserve-turns" && preference !== "remove-edits"))) {
      return json(400, { error: "Choose a supported comparison." });
    }
    return json(200, await ctx.guard.preview(query, preference));
  } catch (e) {
    if (e instanceof Busy) return { ...json(429, { error: e.message, retryMs: e.retryMs }),
      headers: { "Retry-After": String(Math.ceil(e.retryMs / 1000)) } };
    return json(409, { error: "Cannot replay this selection. Check the archive and selection, then retry when idle." });
  }
}

const ROUTES: readonly Route[] = [
  { path: /^\/api\/guard$/, methods: ["GET", "POST"], access: "read", handle: guardRequest },
  { path: /^\/guard$/, methods: READ, access: "read", handle: (_req, ctx) => ({
    status: 200, type: HTML, headers: { "Content-Security-Policy": PAGE_CSP },
    body: readFileSync(join(ASSETS, "guard.html"), "utf8").replace("__TOKEN__", ctx.token),
  }) },
  { path: /^\/guard\.(js|css)$/, methods: READ, access: "read", handle: (_req, _ctx, _url, m) => ({
    status: 200, type: m[1] === "js" ? "text/javascript; charset=utf-8" : "text/css; charset=utf-8",
    body: readFileSync(join(ASSETS, "guard." + m[1]), "utf8"),
  }) },
  { path: /^\/api\/vault$/, methods: ["GET", "POST"], access: "read", handle: vaultRequest },
  { path: /^\/vault$/, methods: READ, access: "read", handle: (_req, ctx) => ({
    status: 200, type: HTML, headers: { "Content-Security-Policy": PAGE_CSP },
    body: readFileSync(join(ASSETS, "vault.html"), "utf8").replace("__TOKEN__", ctx.token),
  }) },
  { path: /^\/vault\.(js|css)$/, methods: READ, access: "read", handle: (_req, _ctx, _url, m) => ({
    status: 200, type: m[1] === "js" ? "text/javascript; charset=utf-8" : "text/css; charset=utf-8",
    body: readFileSync(join(ASSETS, "vault." + m[1]), "utf8"),
  }) },
  { path: /^\/api\/salvage$/, methods: ["GET", "POST"], access: "read", handle: rescue },
  { path: /^\/recovery$/, methods: READ, access: "read", handle: (_req, ctx) => ({
    status: 200, type: HTML, headers: { "Content-Security-Policy": PAGE_CSP },
    body: readFileSync(join(ASSETS, "lab.html"), "utf8").replace("__TOKEN__", ctx.token).replace("__ROOM__", ctx.labOnly ? "hidden" : ""),
  }) },
  { path: /^\/rescue\.js$/, methods: READ, access: "read", handle: () => ({
    status: 200, type: "text/javascript; charset=utf-8", body: readFileSync(join(ASSETS, "rescue.js"), "utf8"),
  }) },
  { path: /^\/lab\.(js|css)$/, methods: READ, access: "read", handle: (_req, ctx, _url, m) => ({
    status: 200, type: m[1] === "js" ? "text/javascript; charset=utf-8" : "text/css; charset=utf-8",
    body: m[1] === "js" ? readFileSync(join(ASSETS, "lab.js"), "utf8") : fontFaces("served", ctx.assets.fonts) + readFileSync(join(ASSETS, "lab.css"), "utf8"),
  }) },
  { path: /^\/api\/recovery$/, methods: ["GET", "POST"], access: "read", handle: (req, ctx) =>
    req.method === "GET" ? json(200, ctx.desk.view()) : writeRefusal(req, ctx) ?? postRecovery(req, ctx) },
  { path: /^\/$/, methods: READ, access: "open", handle: home },
  { path: /^\/app\.(js|css)$/, methods: READ, access: "open", handle: (_req, ctx, _url, m) => asset(ctx, m[1]) },
  { path: /^\/fonts\/([\w-]+\.woff2)$/, methods: READ, access: "open", handle: (_req, ctx, _url, m) => font(ctx, m[1] ?? "") },
  { path: /^\/api\/state$/, methods: READ, access: "read", handle: (_req, ctx) => json(200, controlRoomState(ctx.config)) },
  { path: /^\/api\/files$/, methods: READ, access: "read", handle: async (_req, ctx) => json(200, { files: await ctx.files() }) },
  { path: /^\/api\/orders$/, methods: ["POST"], access: "write", handle: postOrder },
  { path: /^\/api\/orders\/(\d{1,9})\/cancel$/, methods: ["POST"], access: "write", handle: (_req, ctx, _url, m) => postCancel(ctx, Number(m[1])) },
  { path: /^\/report$/, methods: READ, access: "read", handle: (_req, ctx) => report(ctx) },
  { path: /^\/receipts\/([\w-][\w.-]*\.md)$/, methods: READ, access: "read", handle: (_req, ctx, _url, m) => receipt(ctx, m[1] ?? "") },
  { path: /^\/log$/, methods: READ, access: "read", handle: (_req, ctx) => nightLog(ctx) },
];

function asset(ctx: Context, kind: string | undefined): Reply {
  if (kind === "js") return { status: 200, type: "text/javascript; charset=utf-8", body: ctx.assets.js };
  return { status: 200, type: "text/css; charset=utf-8", body: ctx.assets.css };
}

/** A font of the page's look. Fonts hold nothing of the night, so the locked page may have them too, and the browser may keep them. */
function font(ctx: Context, name: string): Reply {
  const body = ctx.assets.fonts.get(name);
  if (!body) return text(404, "There is no such font here.");
  return { status: 200, type: "font/woff2", body, headers: { "Cache-Control": "max-age=86400" } };
}

async function dispatch(req: IncomingMessage, ctx: Context): Promise<Reply> {
  // A page elsewhere that points its own name at 127.0.0.1 (DNS rebinding) still sends its own name as the Host.
  if (!ctx.hosts.has(req.headers.host ?? "")) return text(421, "This control room answers only at 127.0.0.1 and localhost, on its own port.");
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (ctx.labOnly && url.pathname.startsWith("/api/") && url.pathname !== "/api/recovery" && url.pathname !== "/api/salvage" && url.pathname !== "/api/vault" && url.pathname !== "/api/guard") return text(404, "Recovery lab only.");
  if (ctx.labOnly && /^\/(report|receipts|log)/.test(url.pathname)) return text(404, "Recovery lab only.");
  for (const route of ROUTES) {
    const match = route.path.exec(url.pathname);
    if (!match) continue;
    if (!route.methods.includes(req.method ?? "")) return { ...text(405, `Use ${route.methods.join(" or ")} here.`), headers: { Allow: route.methods.join(", ") } };
    if (route.access !== "open" && !signedIn(req, ctx)) return locked(ctx, url.pathname.startsWith("/api/"));
    const refusal = route.access === "write" ? writeRefusal(req, ctx) : null;
    return refusal ?? route.handle(req, ctx, url, match);
  }
  return text(404, "There is nothing here. The control room is at /.");
}

function send(res: ServerResponse, reply: Reply): void {
  const body = typeof reply.body === "string" ? Buffer.from(reply.body, "utf8") : reply.body;
  res.writeHead(reply.status, {
    ...SECURITY_HEADERS,
    "Content-Security-Policy": STRICT_CSP,
    "Content-Type": reply.type,
    "Content-Length": body.length,
    ...reply.headers,
  });
  res.end(body);
}

export interface ControlRoom {
  /** The link to open: it carries the key. */
  readonly url: string;
  readonly port: number;
  close(): Promise<void>;
}

export interface ControlRoomOptions {
  readonly guard?: GuardLab;
  readonly vault?: VaultLab;
  readonly rescue?: RescueLab;
  readonly desk?: RecoveryDesk;
  readonly labOnly?: boolean;
  readonly config: NightShiftConfig;
  /** Default 4747; 0 picks any free port. */
  readonly port?: number;
  /** The page's key. Default: 24 random bytes. */
  readonly key?: string;
}

/** Opens the control room on 127.0.0.1. It reads the crew's files on every request, so it can open before a night starts. */
export async function startControlRoom(options: ControlRoomOptions): Promise<ControlRoom> {
  const key = options.key ?? randomBytes(24).toString("base64url");
  let listed: { readonly at: number; readonly files: Promise<string[]> } | null = null;
  const ctx: Context = {
    config: options.config,
    guard: options.guard ?? new GuardLab(),
    guardFocus: !!options.guard,
    vault: options.vault ?? new VaultLab(),
    vaultFocus: !!options.vault,
    rescue: options.rescue ?? new RescueLab(),
    desk: options.desk ?? new RecoveryDesk(join(options.config.stateDir, "recovery")),
    labOnly: options.labOnly ?? false,
    key,
    token: createHash("sha256").update(`night-shift order token:${key}`).digest("base64url"),
    hosts: new Set(),
    origins: new Set(),
    assets: loadAssets(),
    files: () => {
      if (!listed || Date.now() - listed.at > FILES_FOR) listed = { at: Date.now(), files: orderableFiles(options.config) };
      return listed.files;
    },
  };
  const server = createServer((req, res) => {
    dispatch(req, ctx).then(
      (reply) => send(res, reply),
      (error: unknown) => send(res, text(500, `The control room could not answer: ${errorMessage(error)}`)),
    );
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  server.keepAliveTimeout = 5_000;
  const wanted = options.port ?? DEFAULT_PORT;
  await new Promise<void>((resolve, reject) => {
    server.once("error", (error: NodeJS.ErrnoException) =>
      reject(error.code === "EADDRINUSE" ? new Error(`Port ${wanted} is taken. Pick another with --port <n>, or --port 0 for any free port.`) : error),
    );
    server.listen(wanted, "127.0.0.1", () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  for (const host of [`127.0.0.1:${port}`, `localhost:${port}`]) {
    ctx.hosts.add(host);
    ctx.origins.add(`http://${host}`);
  }
  return {
    url: `http://127.0.0.1:${port}/?key=${key}`,
    port,
    close: () =>
      new Promise<void>((resolve) => {
        ctx.desk.stop();
        ctx.guard.close();
        ctx.vault.close();
        server.close(() => resolve());
        // The page polls over keep-alive connections; closing waits for none of them.
        server.closeAllConnections();
      }),
  };
}

/** Waits for Ctrl+C (or a stop signal), for a control room that stays open until then. */
export function stopSignal(): Promise<NodeJS.Signals> {
  return new Promise((resolve) => {
    const stop = (signal: NodeJS.Signals) => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      resolve(signal);
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  });
}
