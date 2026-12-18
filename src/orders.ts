import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { NightShiftConfig } from "./config.ts";
import type { SonarIssue } from "./sonar.ts";
import type { NightState } from "./state.ts";
import { matchesAny, readJsonLines, spot } from "./util.ts";

/**
 * Night Orders: work a person hands the crew in plain words, with no SonarQube issue behind it ("add a test that pins
 * down refunds"). An order names the one file it may change. The Dispatcher plans orders ahead of SonarQube's issues, and
 * the crew checks an order's change like any fix: the scope guard, the tests, SonarSource's rules on this machine (the
 * change may bring in no new issue), then SonarQube's quality gate on the pull request. A person still merges.
 *
 * Orders live in an append-only ledger in the state folder, one event per line, like the crew's other ledgers. Adding
 * one never races the crew: whoever appends first comes first, and the orders are what the events add up to.
 */

/** The rule every Night Order carries in place of a SonarQube rule. The trust ledger learns nothing from it. */
export const ORDER_RULE = "nightshift:order";
/** The longest order the crew takes: a brief, not a specification. */
export const MAX_ORDER_TEXT = 500;
const KEY_PREFIX = "order-";

export type OrderStatus = "waiting" | "planned" | "cancelled";

export interface NightOrder {
  /** 1, 2, 3…: the order's place in the ledger. */
  readonly id: number;
  readonly text: string;
  readonly path: string;
  readonly line: number | null;
  readonly createdAt: string;
  status: OrderStatus;
  /** The night that took the order on, while it is planned. */
  night: string | null;
  /** Why the last night that looked at the order left it waiting. */
  lastSkip: { readonly night: string; readonly reason: string } | null;
}

export type OrderEvent =
  | { readonly op: "add"; readonly at: string; readonly ref: string; readonly text: string; readonly path: string; readonly line: number | null }
  | { readonly op: "cancel"; readonly at: string; readonly id: number }
  | { readonly op: "plan"; readonly at: string; readonly id: number; readonly night: string }
  | { readonly op: "skip" | "return"; readonly at: string; readonly id: number; readonly night: string; readonly reason: string };

export type OrderResult = { readonly ok: true; readonly order: NightOrder } | { readonly ok: false; readonly error: string };

export const ordersFile = (stateDir: string): string => join(stateDir, "orders.jsonl");

export const isOrder = (issue: { readonly rule: string }): boolean => issue.rule === ORDER_RULE;
export const orderKey = (id: number): string => `${KEY_PREFIX}${id}`;
export const orderNumber = (issue: { readonly key: string }): number => Number(issue.key.slice(KEY_PREFIX.length));

/** How the crew names anything it works on: `S1481 in src/cart.js:2`, or `Order 3 in test/report.test.js`. */
export function issueLabel(issue: Pick<SonarIssue, "key" | "rule" | "path" | "line">): string {
  return isOrder(issue) ? `Order ${orderNumber(issue)} in ${spot(issue)}` : `${issue.rule.split(":").pop()} in ${spot(issue)}`;
}

/** An order's branch: `night-shift/<night>/order-3`. */
export const orderBranch = (night: string, issue: { readonly key: string }): string => `night-shift/${night}/order-${orderNumber(issue)}`;

/** An order in the shape the crew plans and works: a SonarQube-style issue whose message is the person's words. */
export function orderIssue(order: NightOrder): SonarIssue {
  return {
    key: orderKey(order.id),
    rule: ORDER_RULE,
    severity: "MAJOR",
    type: "CODE_SMELL",
    path: order.path,
    line: order.line,
    message: order.text,
    effortMinutes: 15,
    tags: ["night-order"],
    createdAt: order.createdAt,
  };
}

/** The order's words on one line: control characters and runs of whitespace become single spaces. */
export function cleanOrderText(raw: string): string {
  const printable = [...raw].map((c) => {
    const code = c.codePointAt(0) ?? 0;
    return code < 32 || code === 127 ? " " : c;
  });
  return printable.join("").replace(/\s+/g, " ").trim();
}

/** A repository-relative path with forward slashes, or null for anything that could reach outside the repository. */
export function cleanOrderPath(raw: string): string | null {
  const path = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!path || path.startsWith("/") || /^[A-Za-z]:/.test(path)) return null;
  return path.split("/").some((part) => part === "" || part === "." || part === "..") ? null : path;
}

/** Replays the ledger. Events that no longer apply (a cancel after the order was planned, say) change nothing. */
export function foldOrders(events: readonly OrderEvent[]): NightOrder[] {
  const orders: NightOrder[] = [];
  for (const event of events) {
    if (event.op === "add") {
      orders.push({ id: orders.length + 1, text: event.text, path: event.path, line: event.line, createdAt: event.at, status: "waiting", night: null, lastSkip: null });
      continue;
    }
    const order = orders[event.id - 1];
    if (order) applyEvent(order, event);
  }
  return orders;
}

function applyEvent(order: NightOrder, event: Exclude<OrderEvent, { op: "add" }>): void {
  const plannedTonight = event.op !== "cancel" && order.status === "planned" && order.night === event.night;
  if (event.op === "cancel") {
    if (order.status === "waiting") order.status = "cancelled";
  } else if (event.op === "plan") {
    if (order.status === "waiting" || plannedTonight) {
      order.status = "planned";
      order.night = event.night;
    }
  } else if (event.op === "skip") {
    if (order.status === "waiting") order.lastSkip = { night: event.night, reason: event.reason };
  } else if (plannedTonight) {
    order.status = "waiting";
    order.night = null;
    order.lastSkip = { night: event.night, reason: event.reason };
  }
}

export function readOrders(stateDir: string): NightOrder[] {
  return foldOrders(readJsonLines<OrderEvent>(ordersFile(stateDir)));
}

function append(stateDir: string, event: OrderEvent): void {
  const file = ordersFile(stateDir);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(event)}\n`);
}

/** Puts an order on the ledger. The caller has checked that the file exists and that the crew may touch it. */
export function addOrder(stateDir: string, input: { readonly text: string; readonly path: string; readonly line?: number | null }): OrderResult {
  const text = cleanOrderText(input.text);
  const path = cleanOrderPath(input.path);
  const line = input.line ?? null;
  if (!text) return { ok: false, error: "An order needs words: say what the crew should do." };
  if (text.length > MAX_ORDER_TEXT) return { ok: false, error: `The order is ${text.length} characters; keep it under ${MAX_ORDER_TEXT}, like a note for a colleague.` };
  if (!path) return { ok: false, error: `"${input.path}" is not a path inside the repository.` };
  if (line !== null && (!Number.isInteger(line) || line < 1)) return { ok: false, error: `The line must be a whole number from 1 (got ${line}).` };
  const ref = randomUUID();
  append(stateDir, { op: "add", at: new Date().toISOString(), ref, text, path, line });
  // Another order appended at the same moment comes before or after this one; the ledger says which.
  const events = readJsonLines<OrderEvent>(ordersFile(stateDir));
  const adds = events.filter((e) => e.op === "add");
  const id = adds.findIndex((e) => e.ref === ref) + 1;
  const order = foldOrders(events)[id - 1];
  return order ? { ok: true, order } : { ok: false, error: "The order was written but could not be read back from the ledger." };
}

/** Why the crew would leave an order for this file, told when the order is left rather than in the morning report. */
export function orderRefusal(config: Pick<NightShiftConfig, "repo" | "rules" | "guard">, path: string): string | null {
  const file = resolve(config.repo.path, path);
  if (!existsSync(file) || !statSync(file).isFile()) return `${path} is not a file in ${config.repo.path}. An order changes one file that is already there.`;
  if (!matchesAny(path, config.rules.include) || matchesAny(path, config.rules.exclude)) return `${path} is outside the paths the crew may touch (rules.include and rules.exclude).`;
  if (matchesAny(path, config.guard.protectedPaths)) return `${path} is a protected path (guard.protectedPaths); the crew never changes it.`;
  return null;
}

/**
 * Leaves an order the way the command line and the control room both do: the path must stay inside the repository and
 * name a file the crew may change, and only then does the order reach the ledger.
 */
export function leaveOrder(
  config: Pick<NightShiftConfig, "repo" | "rules" | "guard" | "stateDir">,
  input: { readonly text: string; readonly file: string; readonly line: number | null },
): OrderResult {
  const path = cleanOrderPath(input.file);
  if (!path) return { ok: false, error: `"${input.file}" is not a path inside the repository.` };
  const refusal = orderRefusal(config, path);
  if (refusal) return { ok: false, error: refusal };
  return addOrder(config.stateDir, { text: input.text, path, line: input.line });
}

/** Takes back an order the crew has not taken on yet. */
export function cancelOrder(stateDir: string, id: number): OrderResult {
  const before = readOrders(stateDir)[id - 1];
  if (!before) return { ok: false, error: `There is no order ${id}.` };
  if (before.status === "cancelled") return { ok: false, error: `Order ${id} is already cancelled.` };
  if (before.status === "planned") return { ok: false, error: `Order ${id} was taken on by night ${before.night}; it can no longer be cancelled. Close its pull request instead.` };
  append(stateDir, { op: "cancel", at: new Date().toISOString(), id });
  const after = readOrders(stateDir)[id - 1];
  if (after?.status === "cancelled") return { ok: true, order: after };
  return { ok: false, error: `Order ${id} was taken on by night ${after?.night ?? "?"} while you were cancelling it; close its pull request instead.` };
}

/** An order's status in words: what the ledger says, and for one taken on, how its night went. */
export function orderStatus(order: NightOrder, nightOf: (id: string) => Pick<NightState, "items"> | undefined): string {
  if (order.status === "cancelled") return "cancelled";
  if (order.status === "waiting") return order.lastSkip ? `waiting (left on ${order.lastSkip.night}: ${order.lastSkip.reason})` : "waiting for the next night";
  const item = order.night ? nightOf(order.night)?.items.find((i) => i.key === orderKey(order.id)) : undefined;
  if (!item) return `taken on by night ${order.night ?? "?"}`;
  let where = "";
  if (item.pr) where = item.pr.local ? `, branch ${item.pr.branch}` : `, PR #${item.pr.number}`;
  return `${item.status} (night ${order.night}${where})`;
}

/** The orders a night plans with: those still waiting, and those it took on before a restart. */
export function ordersForNight(stateDir: string, night: string): NightOrder[] {
  return readOrders(stateDir).filter((o) => o.status === "waiting" || (o.status === "planned" && o.night === night));
}

/**
 * Writes the Dispatcher's plan into the ledger: the orders it picked are planned for this night, and the ones it left
 * carry the reason. Returns the keys of the orders this night holds once that is written; an order cancelled a moment
 * before the plan reached the ledger is not among them, and the crew leaves it.
 */
export function settleOrders(
  stateDir: string,
  night: string,
  plan: { readonly picked: readonly { readonly issue: SonarIssue }[]; readonly skipped: readonly { readonly issue: SonarIssue; readonly reason: string }[] },
): Set<string> {
  const now = new Date().toISOString();
  const orders = readOrders(stateDir);
  for (const { issue } of plan.picked.filter((p) => isOrder(p.issue))) {
    const order = orders[orderNumber(issue) - 1];
    if (order && !(order.status === "planned" && order.night === night)) append(stateDir, { op: "plan", at: now, id: order.id, night });
  }
  for (const { issue, reason } of plan.skipped.filter((s) => isOrder(s.issue))) {
    const order = orders[orderNumber(issue) - 1];
    const same = order?.lastSkip?.night === night && order.lastSkip.reason === reason;
    if (order?.status === "waiting" && !same) append(stateDir, { op: "skip", at: now, id: order.id, night, reason });
  }
  return new Set(readOrders(stateDir).filter((o) => o.status === "planned" && o.night === night).map((o) => orderKey(o.id)));
}

/** Item statuses that leave an order undone without a verdict on a change: the crew never started it, or hit an error. */
const UNFINISHED: ReadonlySet<string> = new Set(["not-started", "error"]);

/**
 * Orders a night took on but did not carry out go back to waiting, for the next night: those the crew never started,
 * and those it could not finish for a reason of its own (Tirion could not run, a step failed). A rejected or failed
 * change is a verdict, so that order stays with the night and the report hands it to a person. Returns how many went
 * back.
 */
export function returnUnfinished(
  stateDir: string,
  night: string,
  items: readonly { readonly status: string; readonly note: string; readonly issue: SonarIssue }[],
): number {
  const orders = readOrders(stateDir);
  let returned = 0;
  for (const item of items) {
    if (!isOrder(item.issue) || !UNFINISHED.has(item.status)) continue;
    const order = orders[orderNumber(item.issue) - 1];
    if (order?.status !== "planned" || order.night !== night) continue;
    append(stateDir, { op: "return", at: new Date().toISOString(), id: order.id, night, reason: item.note || "The night ended before the crew got to it." });
    returned++;
  }
  return returned;
}
