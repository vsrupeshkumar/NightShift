/** Archive-owner review. No external accounts, delegated privileges or network notifications. */
import { existsSync, realpathSync } from "node:fs";
import { inspect } from "../recovery/capture.ts";
import { digest, git, paths } from "../recovery/git.ts";
import { exclusive, frameAt, readCatalog, save, type Catalog, type Location } from "./catalog.ts";
import { now, safeDestination, signature } from "./guard.ts";
import { validateTarget, type Target } from "./causal.ts";
import { normalize, type Plan } from "./options.ts";
import { rollback } from "./replay.ts";

type ReviewPlan = Plan & { target?: Target };
type Phase = "open" | "approved" | "publishing" | "delivered" | "cancelled";
type Event = { at: string; action: string; text?: string; reply?: number };
type Review = {
  code: string; request: string; generation: string; plan: ReviewPlan; revision: number; phase: Phase; watched: boolean;
  signature: string; tree: string; flags: string[]; expires?: number; destination?: string; events: Event[];
};
export interface Ledger { items: Review[]; notices?: { code: string; id: number; from: string; to: string; at: string }[] }
type Action = { code: string; revision: number; op: "approve" | "cancel" | "watch" | "mute" | "note";
  text?: string; reply?: number; minutes?: number };

function find(book: Catalog, code: string, revision?: number) {
  const item = book.reviews?.items.find(row => row.code === code);
  if (!item) throw new Error("Unknown review.");
  if (revision !== undefined && item.revision !== revision) throw new Error("Stale revision. Reload the review.");
  return item;
}

function usable(book: Catalog, item: Review) {
  if (book.active || book.issue || frameAt(book).generation !== item.generation) {
    throw new Error("The timeline changed or capture is incomplete. Finish editing and review the latest checkpoint.");
  }
}

function append(item: Review, action: string, text?: string, reply?: number) {
  item.revision++;
  item.events.push({ at: now(), action, text, reply });
}

function present(book: Catalog, item: Review) {
  const { destination, ...rest } = item;
  const stale = frameAt(book).generation !== item.generation;
  const expired = item.expires !== undefined && Date.now() >= item.expires;
  return { ...rest, stale, expired, ready: !stale && !expired && item.phase === "approved" && !book.active && !book.issue };
}

function existing(book: Catalog, plan: Plan, request: string) {
  const row = book.reviews?.items.find(r => r.request === request);
  if (row && JSON.stringify(row.plan) !== JSON.stringify(plan)) throw new Error("Request ID already used with another plan.");
  return row && present(book, row);
}

export function openReview(loc: Location, input: ReviewPlan, request: string) {
  if (!/^[\w.-]{1,64}$/.test(request)) throw new Error("Use a request ID of 1–64 letters, numbers, dots, underscores or dashes.");
  const plan: ReviewPlan = normalize(input);
  if (input.target) {
    validateTarget(input.target);
    const { path, symbol, statement } = input.target;
    plan.target = { path, symbol, statement };
  }
  const book = readCatalog(loc);
  const cached = existing(book, plan, request);
  if (cached) return cached;
  if (book.frames.length !== plan.through || book.active || book.issue) throw new Error("Review the latest stable checkpoint.");
  const proof = rollback(loc, plan);
  if (proof.status !== "verified" || !proof.result) throw new Error("Resolve all conflicts before opening review.");
  const { tree, signature } = proof.result;
  if (signature === frameAt(book).signature) throw new Error("This plan leaves the workspace unchanged.");
  const generation = frameAt(book).generation;
  const flags: string[] = [];
  if (plan.target) flags.push("Syntax projection needs behavior checks");
  if (proof.keep.length) flags.push("Whole-file exceptions");
  if (proof.shared.length) flags.push("Shared edits");
  if (proof.commits.length) flags.push("Rewritten history");
  if (book.frames.slice(proof.anchor - 1).some(f => f.health.status !== "healthy")) flags.push("Storage warning");
  return exclusive(loc, () => {
    const current = readCatalog(loc);
    const other = existing(current, plan, request);
    if (other) return other;
    const ledger = current.reviews ??= { items: [] };
    if (ledger.items.length >= 512) throw new Error("Review history is full.");
    let code: string;
    let counter = 0;
    do { code = digest(JSON.stringify([generation, request, counter++])).slice(0, 12); }
    while (ledger.items.some(row => row.code === code));
    const item: Review = { code, request, generation, plan, revision: 0, phase: "open", watched: true,
      signature, tree, flags, events: [] };
    usable(current, item);
    append(item, "opened");
    ledger.items.push(item);
    save(loc, current);
    return present(current, item);
  });
}

function apply(book: Catalog, a: Action) {
  if (!Number.isSafeInteger(a.revision) || typeof a.code !== "string") throw new Error("Supply code and integer revision.");
  const keys = ["code","revision","op", ...(a.op === "note" ? ["text","reply"] : a.op === "approve" ? ["minutes"] : [])];
  if (Object.keys(a).some(k => !keys.includes(k))) throw new Error("Unexpected review field.");
  const item = find(book, a.code, a.revision);
  if (item.events.length >= 128 || item.phase === "publishing") throw new Error("Review cannot accept changes.");
  switch (a.op) {
    case "watch": case "mute": item.watched = a.op === "watch"; break;
    case "note": {
      if (typeof a.text !== "string" || !a.text.trim() || a.text.length > 500 || /[\x00-\x1f\x7f]/.test(a.text) ||
          /-----BEGIN .*PRIVATE KEY|\b(?:password|authorization|api[_-]?key)\s*[:=]/i.test(a.text)) throw new Error("Invalid or sensitive note.");
      if (a.reply !== undefined && (!Number.isSafeInteger(a.reply) || item.events[a.reply - 1]?.action !== "note")) throw new Error("Reply to an existing note revision.");
      if (item.phase === "approved") { item.phase = "open"; delete item.expires; }
      break;
    }
    case "approve": {
      usable(book, item);
      const minutes = a.minutes === undefined ? 15 : a.minutes;
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > 60) throw new Error("Choose 1–60 minutes.");
      if (item.phase !== "open" && !(item.phase === "approved" && Date.now() >= item.expires!)) throw new Error("Review is not open.");
      item.expires = Date.now() + minutes * 60000;
      item.phase = "approved";
      break;
    }
    case "cancel":
      if (item.phase !== "open" && item.phase !== "approved") throw new Error("Review already closed.");
      item.phase = "cancelled";
      break;
    default: throw new Error("Invalid operation.");
  }
  append(item, a.op, a.text?.trim(), a.reply);
}

// Flat scalar JSON only. Reject duplicate keys, including escaped aliases, before applying any change.
function parse(line: string): Action {
  if (line.length > 4096) throw new Error("Line too long.");
  const row = JSON.parse(line);
  if (!row || typeof row !== "object" || Array.isArray(row) ||
      Object.values(row).some(v => !["string","number"].includes(typeof v))) throw new Error("Expected a flat JSON object.");
  const keys = line.match(/"(?:[^"\\]|\\.)*"\s*:/g) ?? [];
  if (keys.length !== Object.keys(row).length) throw new Error("Duplicate or invalid key.");
  return row;
}

export function editReviews(loc: Location, lines: string[]) {
  if (lines.length < 1 || lines.length > 64) throw new Error("Supply 1–64 actions.");
  return exclusive(loc, () => {
    const book = readCatalog(loc);
    const changed = new Set<string>();
    for (const [i, line] of lines.entries()) {
      try {
        const a = parse(line);
        apply(book, a);
        changed.add(a.code);
      } catch (e) {
        const reason = e instanceof SyntaxError ? "Invalid JSON." : (e as Error).message;
        throw new Error("Line " + (i + 1) + " rejected. No changes saved. " + reason);
      }
    }
    save(loc, book);
    return [...changed].map(code => present(book, find(book, code)));
  });
}

export function listReviews(loc: Location, code?: string, watched = false, offset = 0, count = 20) {
  if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(count) || count < 1 || count > 100) throw new Error("Invalid page.");
  const book = readCatalog(loc);
  const all = code ? [find(book, code)] : book.reviews?.items ?? [];
  return all.filter(i => !watched || i.watched).slice(offset, offset + count).map(i => present(book, i));
}

export function deliver(loc: Location, code: string, revision: number, to: string, test?: string[]) {
  function approved(book: Catalog) {
    const item = find(book, code, revision);
    usable(book, item);
    if (!present(book, item).ready) throw new Error("A current, unconsumed approval is required.");
    return item;
  }
  const book = readCatalog(loc), item = approved(book);
  const out = safeDestination(loc, book, to);
  const result = rollback(loc, { ...item.plan, to: out, test, release: (candidate, publish) => exclusive(loc, () => {
    const latest = readCatalog(loc), current = approved(latest);
    if (current.signature !== candidate || current.generation !== item.generation) throw new Error("Candidate differs from approval.");
    current.phase = "publishing";
    current.destination = out;
    append(current, "publishing");
    save(loc, latest);
    publish();
    current.phase = "delivered";
    append(current, "delivered");
    save(loc, latest);
  }) });
  if (result.status === "test-failed") exclusive(loc, () => {
    const latest = readCatalog(loc), current = find(latest, code);
    if (current.revision !== revision || current.phase !== "approved") return;
    current.phase = "open";
    delete current.expires;
    append(current, "test-failed");
    save(loc, latest);
  });
  return result;
}

export function reconcile(loc: Location, code: string, revision: number) {
  return exclusive(loc, () => {
    const book = readCatalog(loc), item = find(book, code, revision);
    if (item.phase !== "publishing" || !item.destination) throw new Error("No interrupted delivery.");
    const path = item.destination;
    if (existsSync(path)) {
      if (realpathSync(path) !== path) throw new Error("Destination moved.");
      const drafts = paths(git(path, ["ls-files", "--others", "-z"])).sort();
      const actual = inspect(path, drafts, false);
      if (signature({ ...actual, ...actual.base }) !== item.signature) throw new Error("Destination differs. Inspect the incomplete checkout.");
      item.phase = "delivered";
    } else {
      item.phase = "open";
      delete item.destination;
      delete item.expires;
    }
    append(item, "reconciled-" + item.phase);
    save(loc, book);
    return present(book, item);
  });
}
