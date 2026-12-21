import { spawn } from "node:child_process";
import { parseArgs } from "node:util";
import { setTimeout as wait } from "node:timers/promises";
import { defaultConfig } from "../config.ts";
import { readCatalog, view, type Location } from "./catalog.ts";
import { audit, checkpoint, extend, init, restoreFrame, watch, type Boundary } from "./guard.ts";
import { commands, reviewCommand } from "./commands.ts";
import { GuardLab } from "./lab.ts";
import { rollback } from "./replay.ts";

const help = `StillGone Guard · run with npm run guard -- COMMAND [options]
  lab                                         Rehearse a demo (default) or open an archive
  init --repo ROOT --include-history          Start a timeline, optionally --draft PATH, --limit N
       [--store A --store B --store C]         Default stores share the timeline disk
  watch [--every 15] [--verify-every 300]      Monitor in foreground, intervals in seconds
  begin --agent NAME / end --agent NAME       Delimit an exclusive editing turn
  run --agent NAME -- PROGRAM [ARGS...]       Delimit a trusted foreground command
  checkpoint                                  Protect pending work now
  extend --limit N                            Increase the checkpoint limit
  status                                      Last capture and restore checks
  check [--id N]                              Rehearse all checkpoints or just one
  restore [--id N] --to NEW                   Recover one complete checkout
  rollback --drop NAME | --turn N | --skip N  Remove an agent, turn or checkpoint
           [--through N] [--keep PATH] [--to NEW] [--test -- PROGRAM ARGS...]
  policy --agent NAME                         Show a turn limit or configure one with
         --strategy window|bucket --capacity N --interval SECONDS [--adaptive for bucket], or blocked|off
  slice --id N --path FILE --symbol NAME [--statement N] [--through N] [--to NEW] [--test -- PROGRAM ARGS...]
  trials --id N --path FILE --symbol NAME [--statement N] --test -- PROGRAM ARGS...
  resilience [--id N]                         Rehearse each single-volume loss
  sync --to PACK                              Append checkpoints to a portable copy
  inbox                                       Recent health transitions on watched reviews
  compare --skip N [--budget 5]               Rank verified conflict resolutions
          [--prefer preserve-turns|remove-edits | --percent 50]
  review --skip N --request ID                Open a retry-safe review for a verified plan
          [--through N] [--keep PATH]          Also supported by compare
  reviews [--watched] [--code CODE]           List local reviews and revision numbers
  edit --actions FILE.jsonl                   Apply an atomic batch of review actions
  approve --code CODE --revision N            Approve once for --minutes 15
  deliver --code CODE --revision N --to NEW   Optionally --test -- PROGRAM ARGS...
  reconcile --code CODE --revision N          Inspect interrupted delivery
  report [--agent NAME] [--top N]             Display usage and verification priorities
  pack --to NEW                               Portable deduplicated archive
  unpack --state PACK --id N --to NEW         Restore a full checkpoint from a pack
Use --state DIR and --key FILE.sgkey for real commands, or set STILLGONE_STATE
and STILLGONE_KEY to their paths. Create a separate key with npm run vault -- keygen.
Rollback defaults to rehearsal. --keep retains an entire path across all selected turns.
Only tracked files and approved drafts are included. Use one writer per turn.`;

function value(s: string | undefined, flag: string) {
  if (!s) throw new Error("Provide --" + flag + ". See guard --help.");
  return s;
}

async function handoff(loc: Location, change: Boundary) {
  for (let retry = 0; ; retry++) {
    try { return checkpoint(loc, change); }
    catch (e) {
      if (retry === 120 || !(e instanceof Error && e.message.startsWith("Guard is busy."))) throw e;
      await wait(250);
    }
  }
}

async function run(loc: Location, agent: string, args: string[]) {
  const executable = args[0]!;
  const cwd = readCatalog(loc).repo;
  await handoff(loc, { begin: agent });
  let passed = false;
  try {
    const env = { ...process.env };
    delete env.STILLGONE_KEY;
    delete env.STILLGONE_STATE;
    const exit = await new Promise<number>((resolve, reject) => {
      const child = spawn(executable, args.slice(1), { cwd, env, shell: false, stdio: "inherit" });
      child.once("error", reject);
      child.once("close", code => resolve(code ?? 1));
    });
    passed = exit === 0;
    return exit;
  } finally {
    const result = await handoff(loc, { end: agent, passed });
    console.error(JSON.stringify({ event: "end", agent, ...result }));
  }
}

export async function guard(argv: readonly string[]): Promise<number> {
  const sep = argv.indexOf("--");
  const args = sep < 0 ? [...argv] : argv.slice(0, sep);
  if (args[0] && Object.hasOwn(commands, args[0]) && !args.includes("--help")) {
    return reviewCommand(args[0] as keyof typeof commands, args.slice(1), sep < 0 ? [] : argv.slice(sep + 1));
  }
  const str = { type: "string" } as const, bool = { type: "boolean" } as const, list = { ...str, multiple: true } as const;
  const { positionals, values: v } = parseArgs({ args, allowPositionals: true, options: {
    test: bool, state: str, key: str, repo: str, store: list, draft: list, limit: str, agent: str, to: str, id: str, through: str,
    drop: list, turn: list, skip: list, keep: list, every: str, "verify-every": str, port: str, "include-history": bool, help: bool,
  } });
  const cmd = positionals[0] ?? "lab";
  const allowed: Record<string, string[]> = {
    lab: ["port"], init: ["repo", "store", "draft", "include-history", "limit"], watch: ["every", "verify-every"],
    extend: ["limit"], run: ["agent"], begin: ["agent"], end: ["agent"], checkpoint: [], status: [], check: ["id"],
    restore: ["id", "to"], rollback: ["test", "drop", "turn", "skip", "keep", "through", "to"],
  };
  if (v.help) { console.log(help); return 0; }
  if (!Object.hasOwn(allowed, cmd) || positionals.length > 1 || (sep >= 0) !== (cmd === "run" || !!v.test) || (sep >= 0 && !argv[sep + 1]) ||
      Object.keys(v).some(k => !["state", "key", ...allowed[cmd]!].includes(k))) throw new Error(help);
  const state = v.state ?? process.env.STILLGONE_STATE;
  const key = v.key ?? process.env.STILLGONE_KEY;
  const location = () => ({ state: value(state, "state"), key: value(key, "key") });
  const emit = (obj: unknown) => console.log(JSON.stringify(obj));
  if (cmd === "lab") {
    const { startControlRoom, stopSignal } = await import("../serve.ts");
    const port = Number(v.port ?? 4747);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid port.");
    const lab = new GuardLab(state || key ? location() : undefined);
    const room = await startControlRoom({ config: defaultConfig(), port, labOnly: true, guard: lab });
    try { console.log("StillGone Guard · open this private link locally\n" + room.url); await stopSignal(); }
    finally { await room.close(); }
    return 0;
  }
  const loc = location();
  const id = v.id === undefined ? undefined : Number(v.id);
  if (cmd === "init") {
    if (!v["include-history"]) throw new Error("Review tracked files and history before passing --include-history.");
    const result = init({ ...loc, repo: value(v.repo, "repo"), drafts: v.draft, stores: v.store, limit: Number(v.limit ?? 64) });
    emit(result);
    if (result.devices < 3) console.error("Storage shares a filesystem. A single disk loss could remove multiple parts.");
  } else if (cmd === "status") emit(view(readCatalog(loc)));
  else if (cmd === "extend") emit(extend(loc, Number(value(v.limit, "limit"))));
  else if (cmd === "run") return run(loc, value(v.agent, "agent"), argv.slice(sep + 1));
  else if (cmd === "watch") {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    process.once("SIGINT", cancel);
    process.once("SIGTERM", cancel);
    try {
      await watch(loc, { every: Number(v.every ?? 15), verifyEvery: Number(v["verify-every"] ?? 300), signal: controller.signal, report: emit });
    } finally { process.off("SIGINT", cancel); process.off("SIGTERM", cancel); }
  } else if (cmd === "check") {
    const checks = audit(loc, id ?? "all");
    emit(checks);
    if (checks.some(r => r.health.status !== "healthy")) return 2;
  } else if (cmd === "restore") emit(restoreFrame(loc, value(v.to, "to"), id));
  else if (cmd === "rollback") {
    const result = rollback(loc, { drop: v.drop, turns: v.turn?.map(Number), skip: v.skip?.map(Number), keep: v.keep,
      test: v.test ? argv.slice(sep + 1) : undefined, through: v.through === undefined ? undefined : Number(v.through), to: v.to });
    emit(result);
    if (result.status !== "verified") return 2;
  } else {
    const change = cmd === "begin" ? { begin: value(v.agent, "agent") } :
      cmd === "end" ? { end: value(v.agent, "agent") } : undefined;
    emit(await handoff(loc, change));
  }
  return 0;
}
