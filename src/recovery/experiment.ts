import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { capture, type Artifact } from "./capture.ts";
import { git, line, scratch } from "./git.ts";
import { readPackage, restore, type Strategy } from "./restore.ts";

export function fixture(dir: string, mask: number) {
  if (!Number.isInteger(mask) || mask < 0 || mask > 15) throw new Error("Choose a case number from 0 to 15.");
  mkdirSync(dir);
  git(dir, ["init", "--template=", "-q", "-b", "main"]);
  const price = join(dir, "price.txt");
  writeFileSync(price, "100\n");
  writeFileSync(join(dir, "retired.txt"), "retired\n");
  writeFileSync(join(dir, ".gitignore"), "ignored.txt\n");
  git(dir, ["add", "."]);
  const fixed = "2026-01-01T00:00:00Z"; // Stable synthetic commits make independent replays comparable.
  git(dir, ["-c", "user.name=StillGone fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Price catalog"],
    undefined, { GIT_AUTHOR_DATE: fixed, GIT_COMMITTER_DATE: fixed });
  if (mask & 1) {
    writeFileSync(price, "120\n");
    git(dir, ["add", "price.txt"]);
  }
  if (mask & 2) writeFileSync(price, "125\n");
  if (mask & 4) unlinkSync(join(dir, "retired.txt"));
  if (mask & 8) writeFileSync(join(dir, "draft.txt"), "unpublished note\n");
  writeFileSync(join(dir, "ignored.txt"), "never in the snapshot\n");
  return mask & 8 ? ["draft.txt"] : [];
}

export function makeCase(root: string, mask: number) {
  const dir = join(root, "source");
  const drafts = fixture(dir, mask);
  const contract = capture(dir, join(root, "snapshot"), drafts);
  const price = catalog(dir);
  if (line(dir, "write-tree") !== contract.tree) throw new Error("Reference index disagrees with Git.");
  // Only the disposable fixture is removed. Real capture never removes a source.
  rmSync(dir, { recursive: true });
  return price;
}

function catalog(dir: string) {
  const staged = Number(line(dir, "show", ":price.txt"));
  const visible = Number(readFileSync(join(dir, "price.txt"), "utf8"));
  return { staged, visible, retired: existsSync(join(dir, "retired.txt")), draft: existsSync(join(dir, "draft.txt")) };
}

export type Sample = ReturnType<typeof catalog>;
export type Result = ReturnType<typeof measure>;
export function measure(dir: string, strategy: Strategy, mask: number | null, expected: Sample | null, omit?: Artifact, base?: string) {
  return scratch(root => {
    const out = join(root, "trial");
    const started = performance.now();
    const verdict = restore(dir, out, strategy, omit);
    const durationMs = Math.round(performance.now() - started);
    const observed = expected ? catalog(out) : null;
    const smoke = observed ? Number.isInteger(observed.visible) && observed.visible > 0 : null;
    const contract = readPackage(dir);
    return {
      mask, strategy, omit: omit ?? null, expected, observed, verdict, smoke, durationMs,
      at: new Date().toISOString(), deleted: contract.deleted.length, drafts: contract.drafts.length,
      falseGreen: smoke === true && !verdict.exact,
    };
  }, base);
}

export function summarize(rows: Result[]) {
  const times = rows.map(r => r.durationMs).sort((a, b) => a - b);
  const quantile = (q: number) => times[Math.ceil(q * times.length) - 1] ?? null;
  const count = (test: (r: Result) => boolean) => rows.filter(test).length;
  return {
    total: rows.length, exact: count(r => r.verdict.exact), visible: count(r => r.verdict.checks.files),
    staged: count(r => r.verdict.checks.index), falseGreen: count(r => r.falseGreen),
    smoke: count(r => r.smoke === true), smokeTests: count(r => r.smoke !== null),
    returned: rows.reduce((n, r) => n + r.verdict.returned.length, 0),
    deletions: rows.reduce((n, r) => n + r.deleted, 0),
    draftsLost: rows.reduce((n, r) => n + r.verdict.draftsLost.length, 0),
    drafts: rows.reduce((n, r) => n + r.drafts, 0),
    medianMs: quantile(0.5), p95Ms: rows.length >= 20 ? quantile(0.95) : null,
  };
}
