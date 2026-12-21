import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { isAlive, readJson, writeJsonAtomic } from "../util.ts";
import { digest } from "./git.ts";
import { makeCase, measure, summarize, type Result, type Sample } from "./experiment.ts";
import { readPackage, strategies, type Strategy } from "./restore.ts";
import type { Artifact } from "./capture.ts";

type Plan = { strategy: Strategy; omit?: Artifact };
export interface Run {
  id: string;
  kind: "suite" | "case" | "omissions" | "package";
  cases: (number | null)[];
  plans: Plan[];
  status: "waiting" | "running" | "complete" | "failed";
  started: string;
  finished?: string;
  phase: string;
  results: Result[];
  resumes: number;
  previousResults: number;
  git?: string;
  bytes?: number;
  captureAt?: string;
  error?: string;
}

export interface Request {
  kind: Run["kind"];
  mask?: number;
  snapshot?: string;
}

const now = () => new Date().toISOString();
export const stateFile = (dir: string) => join(dir, "run.json");
export function loadRun(dir: string) {
  const result = readJson<Run>(stateFile(dir));
  if (!result) throw new Error("Unknown recovery run.");
  return result;
}

export function createRun(home: string, request: Request): string {
  const mask = request.mask ?? 15;
  if (!Number.isInteger(mask) || mask < 0 || mask > 15) throw new Error("Case must be an integer between 0 and 15.");
  const kind = request.kind;
  const cases = kind === "suite" ? Array.from({ length: 16 }, (_, i) => 15 - i) : [request.snapshot ? null : mask];
  const plans: Plan[] = kind === "omissions"
    ? [{ strategy: "layered" }, ...(["index.json", "work.json", "drafts.json"] as const).map(omit => ({ strategy: "layered" as const, omit }))]
    : strategies.map(strategy => ({ strategy }));
  const id = randomUUID();
  const dir = join(home, id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (request.snapshot) {
    const path = realpathSync(request.snapshot);
    readPackage(path);
    writeJsonAtomic(join(dir, "input.json"), { path, fingerprint: digest(readFileSync(join(path, "contract.json"))) });
  } else if (kind === "package") throw new Error("A package is required.");
  const run: Run = { id, kind, cases, plans, status: "waiting", phase: "Queued", started: now(), results: [], resumes: 0, previousResults: 0 };
  writeJsonAtomic(stateFile(dir), run);
  return dir;
}

function describe(plan: Plan) {
  return plan.omit ? "without " + plan.omit : plan.strategy;
}

/** The full four-bit suite is small enough to search exhaustively for a minimal witness. */
function witnesses(run: Run) {
  if (run.kind !== "suite" || run.status !== "complete") return [];
  const size = (n: number) => n.toString(2).replaceAll("0", "").length;
  const failures = run.results.filter(r => r.mask !== null && !r.verdict.exact);
  const seen = new Set<string>();
  const examples = [];
  for (const row of failures.sort((a, b) => size(a.mask!) - size(b.mask!) || a.mask! - b.mask!)) {
    for (const [field, passes] of Object.entries(row.verdict.checks)) {
      const key = row.strategy + "/" + field;
      if (passes || seen.has(key)) continue;
      seen.add(key);
      examples.push({ strategy: row.strategy, field, mask: row.mask, command: "npm run recovery -- case --mask " + row.mask });
    }
  }
  return examples;
}

export function handover(run: Run) {
  const examples = witnesses(run);
  const rows = run.plans.map(plan => {
    const summary = summarize(run.results.filter(r => r.strategy === plan.strategy && r.omit === (plan.omit ?? null)));
    return { ...summary, label: describe(plan) };
  });
  const all = summarize(run.results);
  const candidate = rows.find(r => r.label === "layered");
  let verdict = "No complete verdict yet.";
  if (run.status === "complete" && candidate) {
    verdict = candidate.exact === run.cases.length ? "Layered restore matched every tested workspace." : "Layered restore differs from the selected workspace. Review the evidence before relying on it.";
  }
  const report = [
    "# StillGone recovery report", "", verdict, "",
    (run.cases[0] === null ? "Selected local package" : "Synthetic Git experiment") + " · " + run.id,
    run.started + " → " + (run.finished ?? run.status), "",
    "| Method | Exact | Visible | Staged | Deletions reversed | Lost drafts | False greens | Median |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ...rows.map(r => "| " + [r.label, r.exact + "/" + r.total, r.visible, r.staged, r.returned + "/" + r.deletions, r.draftsLost + "/" + r.drafts,
      r.smokeTests ? r.falseGreen : "n/a", r.medianMs === null ? "—" : r.medianMs + " ms"].join(" | ") + " |"),
    "", all.smokeTests ? all.falseGreen + " restores passed the positive-price smoke check despite differing from the source." : "No code from your package was executed.",
    "Exact covers HEAD, current branch, index, working files, selected drafts and deletions. Other branches, stashes and hosted metadata are outside this check.",
    ...(examples.length ? ["", "## Smallest failing cases in this suite", "",
      ...examples.map(item => "- " + item.strategy + " / " + item.field + " · `" + item.command + "`"), ""] : []),
    "Resumes: " + run.resumes + ". Results already saved at last restart: " + run.previousResults + ".", "",
  ].join("\n");
  return { rows, report, verdict, examples };
}

async function runCase(dir: string, run: Run, mask: number | null, save: (phase: string) => void) {
  const root = join(dir, "case-" + (mask ?? "selected"));
  const external = readJson<{ path: string; fingerprint: string }>(join(dir, "input.json"));
  const pkg = external?.path ?? join(root, "snapshot");
  const samplePath = join(root, "sample.json");
  const label = mask === null ? "Selected package" : "Case " + mask;
  const resultsForCase = () => run.results.filter(r => r.mask === mask);
  if (resultsForCase().length === run.plans.length) return;
  const { AgentWorkflowRunner, FileOmegaDurableTaskJournalStore, OmegaRuntime, ProviderRegistry,
  ToolRegistry, defineWorkflow, inputStep, outputStep, tool, toolStep } = await import("@future-agi/omega-core");
  const tools = new ToolRegistry();
  const actions = [
    () => {
      save(label + " · preparing recovery contract");
      if (mask !== null && !existsSync(samplePath)) {
        rmSync(root, { recursive: true, force: true });
        mkdirSync(root);
        writeJsonAtomic(samplePath, makeCase(root, mask));
      }
      const contract = readPackage(pkg);
      run.git = contract.git;
      run.bytes = Object.values(contract.artifacts).reduce((n, a) => n + a.bytes, 0);
      run.captureAt = contract.at;
    },
    ...run.plans.map(plan => () => {
      if (resultsForCase().some(r => r.strategy === plan.strategy && r.omit === (plan.omit ?? null))) return;
      save(label + " · testing " + describe(plan));
      const expected = readJson<Sample>(samplePath) ?? null;
      if (mask !== null && !expected) throw new Error("Missing synthetic reference.");
      if (external && digest(readFileSync(join(pkg, "contract.json"))) !== external.fingerprint) throw new Error("Selected package changed.");
      const result = measure(pkg, plan.strategy, mask, expected, plan.omit, join(dir, "scratch"));
      run.results.push(result);
      save(label + " · verified " + describe(plan));
    }),
  ];
  const steps = actions.map((action, i) => {
    const name = "recovery_" + i;
    tools.register(tool({
      name, description: i === 0 ? "Prepare the sealed snapshot" : "Restore in isolation and verify the resulting checkout",
      annotations: { idempotent: true }, inputSchema: {},
      execute: async () => { action(); return { finished: i }; },
    }));
    return toolStep("step" + i, name, { arguments: {} });
  });
  const { workflow } = defineWorkflow({ id: "stillgone-rehearsal", name: "Rehearse a workspace restore",
    steps: [inputStep(), ...steps, outputStep("final", { inputFrom: "nodes.step" + (steps.length - 1) + ".content" })] });
  const journal = { store: new FileOmegaDurableTaskJournalStore(join(dir, "journal")), runId: run.id + "-" + (mask ?? "selected") };
  const runtime = new OmegaRuntime({ tools, providers: new ProviderRegistry() });
  const runner = new AgentWorkflowRunner({ runtime, agents: [], journal });
  const result = await runner.run(workflow, { input: { caseId: String(mask) } });
  if (result.status !== "succeeded" || resultsForCase().length !== run.plans.length) {
    throw new Error("Recovery step failed. " + (result.statusReason ?? "Inspect the selected package and Git installation."));
  }
}

/** A closed process cannot own a live rehearsal. Reuse atomic on-disk results, never a partial checkout. */
export async function executeRun(dir: string) {
  const lock = join(dir, "worker.lock");
  const scratch = join(dir, "scratch");
  if (existsSync(lock)) {
    const owner = Number(readFileSync(lock, "utf8"));
    if (!Number.isSafeInteger(owner) || owner < 1 || isAlive(owner)) throw new Error("Another recovery worker owns this run.");
    rmSync(lock);
  }
  writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
  try {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
    mkdirSync(scratch, { mode: 0o700 });
    return await work(dir);
  } finally {
    rmSync(lock, { force: true });
  }
}

async function work(dir: string) {
  const run = loadRun(dir);
  if (run.status === "complete") return run;
  if (run.status !== "waiting") {
    run.resumes++;
    run.previousResults = run.results.length;
  }
  run.status = "running";
  delete run.error;
  const save = (phase: string) => {
    run.phase = phase;
    writeJsonAtomic(stateFile(dir), run);
    process.send?.({ completed: run.results.length, phase });
  };
  try {
    save("Starting Omega workflow");
    for (const mask of run.cases) await runCase(dir, run, mask, save);
    run.finished = now();
    run.status = "complete";
    writeFileSync(join(dir, "report.md"), handover(run).report);
    save("Report ready");
    return run;
  } catch (error) {
    run.status = "failed";
    run.error = error instanceof Error ? error.message : "Recovery failed.";
    save("Recovery interrupted");
    throw error;
  }
}
