import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { capture, inspect, sensitiveFilename, type Contract } from "../recovery/capture.ts";
import { digest, git, inside, newDirectory, paths, safePath, scratch } from "../recovery/git.ts";
import { restore } from "../recovery/restore.ts";
import { decode } from "../vault/decode.ts";
import { consume, validatePolicy, type AgentLimit, type Policy } from "./admission.ts";
import { readKey } from "../vault/format.ts";
import { protect } from "../vault/vault.ts";
import { exclusive, frameAt, partsFor, readCatalog, save, view, type Catalog, type Frame, type Health, type Location } from "./catalog.ts";

export type Setup = Location & { repo: string; stores?: string[]; drafts?: string[]; limit?: number };
export const now = () => new Date().toISOString();
type Identity = Pick<Contract, "head" | "ref" | "index" | "files" | "drafts">;
export const signature = (c: Identity) => digest(JSON.stringify([c.head, c.ref, c.index, c.files, c.drafts]));

function selected(book: Catalog) {
  if (!book.drafts.length) return [];
  const available = new Set(paths(git(book.repo, ["ls-files", "--others", "--exclude-standard", "-z"])));
  const tracked = new Set(paths(git(book.repo, ["ls-files", "-z"])));
  return book.drafts.filter(p => {
    if (tracked.has(p)) return false;
    if (existsSync(join(book.repo, p)) && !available.has(p)) throw new Error("An approved draft is now ignored or unavailable.");
    return available.has(p);
  });
}

function record(loc: Location, book: Catalog) {
  if (realpathSync(book.repo) !== book.repo || book.stores.some(d => realpathSync(d) !== d)) throw new Error("A configured root moved.");
  const drafts = selected(book);
  const last = book.frames.at(-1);
  if (last) {
    const scan = inspect(book.repo, drafts, false);
    if (signature({ ...scan, ...scan.base }) === last.signature) return false;
  }
  if (book.frames.length >= book.limit) throw new Error("Checkpoint limit reached. Raise it with extend or start a new timeline. No previous generation was deleted.");
  return scratch(root => {
    const snapshot = join(root, "snapshot");
    const c = capture(book.repo, snapshot, drafts);
    const mark = signature(c);
    if (mark === last?.signature) return false;
    const proof = protect({ snapshot, key: loc.key, stores: book.stores });
    book.devices = proof.devices;
    book.frames.push({
      id: book.frames.length + 1, agent: last ? book.active ?? "unassigned" : "baseline",
      turn: book.active ? book.turn : 0, at: c.at, head: c.head, ref: c.ref, tree: c.tree, signature: mark,
      generation: proof.generation, bytes: proof.storedBytes, paths: c.files.length,
      health: { at: now(), status: "healthy", intact: proof.completeParts, missing: 0, fragile: 0 },
    });
    return true;
  });
}

export function init(loc: Setup) {
  const repo = realpathSync(loc.repo);
  readKey(loc.key);
  const key = realpathSync(loc.key);
  if (inside(repo, key)) throw new Error("Choose a key outside the workspace.");
  const limit = loc.limit ?? 64;
  if (!Number.isInteger(limit) || limit < 2 || limit > 4096) throw new Error("Choose a limit from 2 to 4096.");
  const drafts = [...new Set(loc.drafts ?? [])].map(safePath);
  if (drafts.some(sensitiveFilename)) throw new Error("Sensitive draft names are refused.");
  const given = loc.stores?.map(dir => realpathSync(dir));
  if (given && (given.length !== 3 || new Set(given).size !== 3 || given.some(d => inside(repo, d) || inside(d, key)))) {
    throw new Error("Choose three distinct storage directories outside the workspace and keep the key separate.");
  }
  const state = newDirectory(loc.state, repo);
  const stores = given ?? ["a", "b", "c"].map(name => {
    const d = join(state, name);
    mkdirSync(d, { mode: 0o700 });
    return d;
  });
  const book: Catalog = { version: 1, repo, stores, devices: 0, drafts, limit, frames: [],
    active: null, turn: 0, observed: "", issue: null };
  return exclusive(loc, () => {
    record(loc, book);
    book.observed = now();
    save(loc, book);
    return view(book);
  });
}

export function extend(loc: Location, limit: number) {
  return exclusive(loc, () => {
    const book = readCatalog(loc);
    if (!Number.isSafeInteger(limit) || limit <= book.limit || limit > 4096) throw new Error("Choose a larger limit, up to 4096.");
    book.limit = limit;
    save(loc, book);
    return { limit, used: book.frames.length };
  });
}

function validateAgent(name: string) {
  if (!/^[A-Za-z][A-Za-z0-9_.-]{0,47}$/.test(name) || /^(baseline|unassigned)$/i.test(name)) throw new Error("Choose a short, distinct agent name.");
}

export function effectiveCapacity(rule: AgentLimit) {
  if (rule.policy === "blocked") return 0;
  const history = rule.outcomes ?? [];
  const failures = history.filter(value => !value).length;
  // Two successful prior observations soften cold start. One turn is always available after refill.
  return Math.max(1, Math.floor(rule.policy.capacity * (history.length + 2 - failures) / (history.length + 2)));
}

export function configure(loc: Location, agent: string, policy?: Policy | "blocked" | "off", adaptive = false) {
  validateAgent(agent);
  return exclusive(loc, () => {
    const book = readCatalog(loc);
    const existing = book.limits?.find(rule => rule.agent === agent);
    if (!policy) return existing?.outcomes ? { ...existing, effectiveCapacity: effectiveCapacity(existing) } : existing ?? { agent, policy: "off" };
    if (adaptive && (typeof policy !== "object" || policy.kind !== "bucket")) throw new Error("Adaptive limits require a bucket.");
    if (typeof policy === "object") validatePolicy(policy);
    if (JSON.stringify(existing?.policy) === JSON.stringify(policy) && !!existing?.outcomes === adaptive) return existing;
    book.limits = (book.limits ?? []).filter(rule => rule.agent !== agent);
    if (policy !== "off") book.limits.push({ agent, policy, ...(adaptive ? { outcomes: [] } : {}) });
    if (book.limits.length > 64) throw new Error("Too many agent policies.");
    save(loc, book);
    return { agent, policy, ...(adaptive ? { outcomes: [] } : {}) };
  });
}

export type Boundary = { begin: string } | { end: string; passed?: boolean } | undefined;
export function checkpoint(loc: Location, change?: Boundary) {
  return exclusive(loc, () => {
    const book = readCatalog(loc);
    let permit;
    const rule = change && "begin" in change ? book.limits?.find(r => r.agent === change.begin) : undefined;
    if (change && "begin" in change) {
      validateAgent(change.begin);
      if (book.active) throw new Error("End the current agent turn first.");
      if (rule) {
        if (rule.policy === "blocked") throw new Error("This agent is blocked from starting turns.");
        permit = consume({ ...rule.policy, capacity: effectiveCapacity(rule) }, Date.now(), rule.state);
        if (!permit.decision.allowed) {
          rule.state = permit.state;
          save(loc, book);
          throw new Error("Agent turn limit reached. Retry in " + permit.decision.retryMs + " ms.");
        }
      }
    }
    if (change && "end" in change && (book.active === null || change.end !== book.active)) throw new Error("Agent does not own the active turn.");
    const hadIssue = !!book.issue;
    let captured;
    try {
      // Always close the preceding interval before changing attribution.
      captured = record(loc, book);
      if (change && "begin" in change && book.frames.length >= book.limit) throw new Error("Timeline full. Use extend or start a new archive first.");
    } catch (e) {
      book.issue = book.frames.length >= book.limit ? "Timeline full" : "Capture failed";
      save(loc, book);
      throw e;
    }
    if (rule && permit) rule.state = permit.state;
    if (change && "begin" in change) { book.turn++; book.active = change.begin; }
    if (change && "end" in change) {
      book.active = null;
      const owner = book.limits?.find(r => r.agent === change.end);
      if (owner?.outcomes && typeof change.passed === "boolean") {
        owner.outcomes = [...owner.outcomes, change.passed].slice(-8);
        if (owner.state && owner.policy !== "blocked") {
          owner.state.credits = Math.min(owner.state.credits, effectiveCapacity(owner) * owner.policy.intervalMs);
        }
      }
    }
    book.issue = null;
    book.observed = now();
    if (change || captured || hadIssue) save(loc, book);
    return { captured, quota: permit?.decision, id: book.frames.length, active: book.active, observed: book.observed };
  });
}

export function safeDestination(loc: Location, book: Catalog, to: string) {
  const path = join(realpathSync(dirname(resolve(to))), basename(resolve(to)));
  if (existsSync(path) || [book.repo, realpathSync(loc.state), ...book.stores].some(root => inside(root, path))) {
    throw new Error("Choose a new destination outside the workspace, timeline and storage directories.");
  }
  return path;
}

export function openFrame(loc: Location, book: Catalog, frame: Frame, root: string, mask = 7) {
  const proof = decode(root, partsFor(book, frame), readKey(loc.key), mask);
  if (proof.generation !== frame.generation ||
      (proof.status === "verified" && (proof.tree !== frame.tree || proof.head !== frame.head))) {
    throw new Error("Storage does not match the recorded generation.");
  }
  return proof;
}

export function restoreFrame(loc: Location, to: string, id?: number) {
  const book = readCatalog(loc), frame = frameAt(book, id);
  const out = safeDestination(loc, book, to);
  return scratch(root => {
    const proof = openFrame(loc, book, frame, root);
    if (proof.status !== "verified") throw new Error("Checkpoint cannot be restored with the surviving parts.");
    const result = restore(join(root, "package"), out);
    if (!result.exact) throw new Error("Restored destination differs from the checkpoint.");
    return { id: frame.id, ...result };
  });
}

export function audit(loc: Location, scope: "all" | "rotate" | number = "all") {
  const book = readCatalog(loc);
  const older = book.frames.slice(0, -1).sort((a, b) => a.health.at.localeCompare(b.health.at));
  const targets = scope === "all" ? book.frames : scope === "rotate"
    ? [frameAt(book), ...older.slice(0, 1)] : [frameAt(book, scope)];
  const results = targets.map(frame => {
    let health: Health;
    try {
      const proof = scratch(dir => openFrame(loc, book, frame, dir));
      health = { at: now(), intact: proof.completeParts, missing: proof.missing, fragile: proof.fragile,
        status: proof.status === "blocked" ? "blocked" : proof.completeParts.length === 3 ? "healthy" : "degraded" };
    } catch {
      health = { at: now(), status: "unavailable", intact: [], missing: null, fragile: null };
    }
    return { id: frame.id, generation: frame.generation, health };
  });
  // Do the expensive Git rehearsals outside the writer lock. Never lose a concurrent checkpoint.
  exclusive(loc, () => {
    const current = readCatalog(loc);
    for (const result of results) {
      const f = frameAt(current, result.id);
      if (f.generation !== result.generation) throw new Error("Timeline changed. Retry verification.");
      if (result.health.at < f.health.at) continue;
      if (current.reviews && f.health.status !== result.health.status) {
        const ledger = current.reviews;
        const notices = ledger.notices ??= [];
        for (const item of ledger.items) {
          if (!item.watched || item.phase === "cancelled" || item.phase === "delivered" ||
              f.id > item.plan.through || f.id < Math.min(...item.plan.skip) - 1) continue;
          notices.push({ code: item.code, id: f.id, from: f.health.status, to: result.health.status, at: result.health.at });
          if (notices.length > 256) notices.shift();
        }
      }
      f.health = result.health;
    }
    save(loc, current);
  });
  return results;
}

// Omit one role logically. The three physical volumes remain untouched.
export function resilience(loc: Location, id?: number) {
  const book = readCatalog(loc);
  const frame = id === undefined ? [...book.frames].sort((a, b) =>
    (a.resilience?.at ?? "").localeCompare(b.resilience?.at ?? "") || b.id - a.id)[0]! : frameAt(book, id);
  const scenarios = ["A", "B", "C"].map((missing, index) => {
    try {
      const proof = scratch(dir => openFrame(loc, book, frame, dir, 7 ^ (1 << index)));
      return { missing, status: proof.status };
    } catch { return { missing, status: "unavailable" }; }
  });
  const result = { at: now(), scenarios, survives: scenarios.every(s => s.status === "verified") };
  exclusive(loc, () => {
    const latest = readCatalog(loc), row = frameAt(latest, frame.id);
    if (row.generation !== frame.generation) throw new Error("Checkpoint changed during rehearsal.");
    if (!row.resilience || row.resilience.at <= result.at) row.resilience = result;
    save(loc, latest);
  });
  return { id: frame.id, ...result };
}

export type Monitor = { every: number; verifyEvery: number; signal: AbortSignal; report: (event: Record<string, unknown>) => void };
export async function watch(loc: Location, options: Monitor) {
  const { every, verifyEvery, signal, report } = options;
  if (![every, verifyEvery].every(n => Number.isSafeInteger(n) && n >= 1 && n <= 86400)) throw new Error("Intervals must be 1–86400 seconds.");
  readCatalog(loc);
  let due = 0;
  while (!signal.aborted) {
    let sample;
    try { sample = checkpoint(loc); }
    catch (e) { report({ event: "capture-error", message: e instanceof Error ? e.message : "Capture failed" }); }
    if (sample) report({ event: sample.captured ? "protected" : "unchanged", ...sample });
    // Check the archive even if the original has disappeared or is mid-merge.
    if (performance.now() >= due && !signal.aborted) {
      try {
        const checks = audit(loc, "rotate");
        let loss;
        try { loss = resilience(loc); }
        catch { loss = { error: "Loss rehearsal unavailable" }; }
        report({ event: "verification", checks, resilience: loss });
      }
      catch { report({ event: "verification-error" }); }
      due = performance.now() + verifyEvery * 1000;
    }
    if (!signal.aborted) await sleep(every * 1000, undefined, { signal }).catch(e => { if (!signal.aborted) throw e; });
  }
}
