import { digest, safePath } from "../recovery/git.ts";
import { frameAt, readCatalog, type Catalog, type Location } from "./catalog.ts";
import { rollback, type Replay } from "./replay.ts";

export type Plan = { through: number; skip: number[]; keep: string[] };
export type Preference = "preserve-turns" | "remove-edits";
const unique = (ids: number[]) => [...new Set(ids)].sort((a, b) => a - b);
export function normalize(plan: Plan): Plan {
  if (!Number.isSafeInteger(plan.through) || plan.through <= 1 || !Array.isArray(plan.skip) || !plan.skip.length ||
      plan.skip.some(id => !Number.isSafeInteger(id) || id < 2 || id > plan.through) ||
      !Array.isArray(plan.keep) || plan.keep.some(p => typeof p !== "string")) throw new Error("Invalid replay plan.");
  return { through: plan.through, skip: unique(plan.skip), keep: [...new Set(plan.keep.map(safePath))].sort() };
}

// Assignment changes the order of exploration only. It never approves or applies anything.
export function cohort(generation: string, percent: number): Preference {
  if (!Number.isInteger(percent) || percent < 0 || percent > 100) throw new Error("Expected an integer percentage.");
  return parseInt(digest("guard-options-v1/" + generation).slice(0, 8), 16) % 100 < percent ? "preserve-turns" : "remove-edits";
}

export function impact(proof: Replay, book: Catalog, original: Plan) {
  const extra = proof.removed.filter(id => !original.skip.includes(id));
  const agents = [...new Set(extra.map(id => frameAt(book, id).agent))];
  const retained = proof.keep.filter(p => !original.keep.includes(p));
  const degraded = book.frames.slice(proof.anchor - 1, proof.through).filter(f => f.health.status !== "healthy").map(f => f.id);
  const flags = [
    ...(proof.keep.length ? ["Restores excluded edits on whole paths"] : []),
    ...(extra.length ? ["Drops additional checkpoints"] : []),
    ...(proof.commits.length ? ["Rewrites committed history in the copy"] : []),
    ...(degraded.length ? ["Archive health needs attention"] : []),
  ];
  return { extra, agents, retained, degraded, flags };
}

function summary(plan: Plan, result: Replay, book: Catalog, original: Plan, cost: number) {
  const changes = impact(result, book, original);
  return { plan, cost, ...changes, tree: result.result?.tree, signature: result.result?.signature,
    shared: result.shared.length, files: result.result?.files, commits: result.commits.length };
}

export type Candidate = ReturnType<typeof summary>;
export type Search = { preference: Preference; tried: number; pending: number; candidates: Candidate[];
  trace: { plan: Plan; outcome: string; paths: string[]; ms: number }[] };

/** Best-first traversal over observed conflicts. All edge weights are non-negative integers. */
export function explore(book: Catalog, input: Plan, preference: Preference, budget: number, run: (plan: Plan) => Replay): Search {
  const start = normalize(input);
  frameAt(book, start.through);
  if (!Number.isInteger(budget) || budget < 1 || budget > 8 || !["preserve-turns","remove-edits"].includes(preference)) {
    throw new Error("Choose a preference and a budget of 1–8 replays.");
  }
  const queue: { plan: Plan; cost: number }[] = [];
  const seen = new Set<string>();
  const trace: Search["trace"] = [], candidates: Candidate[] = [];
  function enqueue(p: Plan) {
    const plan = normalize(p);
    const key = JSON.stringify(plan);
    if (seen.has(key)) return;
    seen.add(key);
    const turns = plan.skip.length - start.skip.length, files = plan.keep.length - start.keep.length;
    const cost = preference === "preserve-turns" ? turns * 4 + files : turns + files * 4;
    queue.push({ plan, cost });
  }
  enqueue(start);
  while (queue.length && trace.length < budget) {
    queue.sort((a, b) => a.cost - b.cost);
    const { plan, cost } = queue.shift()!;
    const t = performance.now();
    let result: Replay;
    try { result = run(plan); }
    catch (error) {
      if (!trace.length) throw error;
      trace.push({ plan, outcome: "failed", paths: [], ms: Math.round(performance.now() - t) });
      continue;
    }
    const paths = [...new Set(result.conflicts.map(c => c.path))];
    trace.push({ plan, outcome: result.status, paths: paths.slice(0, 24), ms: Math.round(performance.now() - t) });
    if (result.status === "verified") {
      if (result.result?.signature === frameAt(book, plan.through).signature) {
        trace.at(-1)!.outcome = "unchanged";
        continue;
      }
      candidates.push(summary(plan, result, book, start, cost));
      continue;
    }
    const first = result.conflicts[0];
    if (!first || first.layer === "history") continue;
    enqueue({ ...plan, skip: [...plan.skip, first.id] });
    if (paths.length <= 64) enqueue({ ...plan, keep: [...plan.keep, ...paths] });
  }
  return { preference, tried: trace.length, pending: queue.length, trace, candidates };
}

export function options(loc: Location, plan: Plan, budget = 5, preference?: Preference, percent = 50) {
  const book = readCatalog(loc);
  const chosen = preference ?? cohort(frameAt(book, plan.through).generation, percent);
  return explore(book, plan, chosen, budget, p => rollback(loc, p));
}
