import { frameAt, readCatalog, type Location } from "./catalog.ts";
import { validateTarget, type Target } from "./causal.ts";
import { rollback, type Replay } from "./replay.ts";

// Rebuild each original as well as each candidate. A test may alter either disposable checkout.
export function trials(loc: Location, id: number, target: Target, test: string[], through?: number) {
  if (!test[0]) throw new Error("Supply a trusted check for the experiment.");
  validateTarget(target);
  const book = readCatalog(loc);
  const end = frameAt(book, through);
  if (frameAt(book, id).id < 2 || id > end.id) throw new Error("Choose a checkpoint inside the replay interval.");
  const cases: { scope: string; target?: Target }[] = [];
  if (target.statement !== undefined) cases.push({ scope: "statement", target });
  cases.push({ scope: "function", target: { path: target.path, symbol: target.symbol } }, { scope: "checkpoint" });
  const rows = cases.map(item => {
    let proof: Replay;
    try { proof = rollback(loc, { skip: [id], through: end.id, target: item.target, test }); }
    catch (e) { return { scope: item.scope, status: "error", reason: (e as Error).message }; }
    return { scope: item.scope, status: proof.status, conflicts: proof.conflicts, checks: proof.result?.checks,
      signature: proof.result?.signature, changed: proof.result ? proof.result.signature !== end.signature : false };
  });
  const baselines = new Set(rows.flatMap(row => row.checks ? [row.checks.original.passed] : []));
  const comparable = baselines.size === 1 && rows.every(r => !r.checks?.original.error && !r.checks?.original.signal);
  const preferred = comparable ? rows.find(row => row.changed && row.checks?.candidate.passed)?.scope : undefined;
  return { through: end.id, checkpoint: id, rows, comparable, preferred: preferred ?? null };
}
