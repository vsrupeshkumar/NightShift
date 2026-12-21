import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { capture, type Contract } from "../recovery/capture.ts";
import { changedCaller, identify, isSource, project, validateTarget, type Target } from "./causal.ts";
import { blobId, git, inventory, line, MAX_BYTES, regularFile, safePath, scratch } from "../recovery/git.ts";
import { readPackage, restore, restoreHistory } from "../recovery/restore.ts";
import { verify } from "../recovery/verify.ts";
import { frameAt, readCatalog, type Catalog, type Frame, type Location } from "./catalog.ts";
import { openFrame, safeDestination, signature } from "./guard.ts";
import { assign, combine, entries, equal, planes, promotion, remember, type Layer, type Plane, type State } from "./merge.ts";

export type Release = (candidate: string, publish: () => void) => void;
export interface Selection {
  release?: Release; target?: Target;
  drop?: string[]; turns?: number[]; skip?: number[]; keep?: string[]; through?: number; to?: string; test?: string[];
}
type Conflict = { id: number; agent: string; path: string; layer: Plane | "history"; reason: string };
type Decision = { id: number; agent: string; path: string; layer: Plane; via: string };
type Point = { root: string; checkout: string; contract: Contract; state: State };

function load(root: string, loc: Location, book: Catalog, frame: Frame): Point {
  const dir = join(root, String(frame.id));
  mkdirSync(dir, { mode: 0o700 });
  const proof = openFrame(loc, book, frame, dir);
  if (proof.status !== "verified") throw new Error("Incomplete checkpoint " + frame.id + ". Repair it before replay.");
  const checkout = join(dir, "rehearsal");
  const contract = readPackage(join(dir, "package"));
  if (signature(contract) !== frame.signature) throw new Error("Checkpoint inventory mismatch.");
  return { root: dir, checkout, contract,
    state: { head: entries(inventory(checkout, "head")), index: entries(contract.index), work: entries(contract.files) } };
}

function content(point: Point, layer: Plane, path: string) {
  return layer === "work" ? regularFile(point.checkout, path, MAX_BYTES)
    : git(point.checkout, ["cat-file", "blob", point.state[layer].get(path)!.oid]);
}

function writeTree(repo: string, layer: Layer) {
  git(repo, ["read-tree", "--empty"]);
  const records = [...layer.values()].map(e => e.mode + " " + e.oid + "\t" + e.path + "\0").join("");
  if (records) git(repo, ["update-index", "-z", "--index-info"], Buffer.from(records));
  const actual = inventory(repo, "index");
  if (actual.length !== layer.size || actual.some(e => !equal(e, layer.get(e.path)))) throw new Error("Tree paths collide.");
  return line(repo, "write-tree");
}

function commit(repo: string, layer: Layer, frame: Frame, ref: string) {
  const tree = writeTree(repo, layer);
  const parent = line(repo, "rev-parse", "HEAD");
  if (line(repo, "rev-parse", "HEAD^{tree}") === tree) return null;
  const identity = { GIT_AUTHOR_NAME: "StillGone replay", GIT_AUTHOR_EMAIL: "replay@stillgone.invalid",
    GIT_COMMITTER_NAME: "StillGone replay", GIT_COMMITTER_EMAIL: "replay@stillgone.invalid",
    GIT_AUTHOR_DATE: frame.at, GIT_COMMITTER_DATE: frame.at };
  const oid = git(repo, ["commit-tree", tree, "-p", parent, "-m", "Replay checkpoint " + frame.id + " (" + frame.agent + ")"],
    undefined, identity).toString().trim();
  git(repo, ["update-ref", "--no-deref", ref, oid, parent]);
  return oid;
}

/** Only an explicit CLI request can run trusted user tests. The browser has no command field. */
function runCheck(cwd: string, args: string[]) {
  const start = performance.now();
  const result = spawnSync(args[0]!, args.slice(1), {
    cwd, shell: false, stdio: "ignore", timeout: 120000, killSignal: "SIGKILL", windowsHide: true,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP,
      TMP: process.env.TMP, CI: "1", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null" },
  });
  return { code: result.status, signal: result.signal, error: (result.error as NodeJS.ErrnoException | undefined)?.code ?? null,
    ms: Math.round(performance.now() - start), passed: !result.error && result.status === 0 };
}

function materialize(root: string, model: string, base: Contract, initial: Layer, state: State, original: string, out?: string, test?: string[], release?: Release) {
  const tree = writeTree(model, state.index);
  // Only the anchor's HEAD was checked out in this private model. Never modify the user's checkout.
  for (const path of initial.keys()) if (!state.work.has(path)) rmSync(join(model, path));
  for (const [path, e] of state.work) {
    if (equal(initial.get(path), e)) continue;
    const file = join(model, safePath(path));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, git(model, ["cat-file", "blob", e.oid]));
    if (process.platform !== "win32") chmodSync(file, e.mode === "100755" ? 0o755 : 0o644);
  }
  const drafts = [...state.work.keys()].filter(p => !state.index.has(p));
  const deleted = [...new Set([...state.head.keys(), ...state.index.keys()])].filter(p => !state.work.has(p));
  const expected: Contract = { ...base, head: line(model, "rev-parse", "HEAD"), tree, index: [...state.index.values()],
    files: [...state.work.values()], deleted, drafts };
  if (!verify(model, expected).exact) throw new Error("Proposed checkout differs from replay.");
  // Repack from reachable history. Skipped blobs used during comparison stay in scratch.
  const pkg = join(root, "candidate");
  const sealed = capture(model, pkg, drafts);
  const probe = join(root, "probe");
  if (!restore(pkg, probe).exact || !verify(probe, expected).exact) throw new Error("Independent replay rehearsal failed.");
  // Run only on disposable copies, then export from the sealed package, never from test output.
  const checks = test ? { original: runCheck(original, test), candidate: runCheck(probe, test) } : null;
  const accepted = !checks || checks.candidate.passed;
  if (accepted && out) {
    const publish = () => {
      if (!restore(pkg, out).exact || !verify(out, expected).exact) throw new Error("Destination verification failed.");
    };
    if (release) release(signature(sealed), publish);
    else publish();
  }
  return { head: expected.head, tree, files: expected.files.length, drafts: drafts.length, signature: signature(sealed),
    checks, exported: accepted && !!out };
}

function changed(a: Layer, b: Layer) {
  return [...new Set([...a.keys(), ...b.keys()])].filter(path => !equal(a.get(path), b.get(path)));
}

function replay(root: string, loc: Location, book: Catalog, request: Selection) {
  const end = frameAt(book, request.through);
  const available = book.frames.slice(1, end.id);
  const drop = new Set(request.drop), turns = new Set(request.turns), skip = new Set(request.skip), keep = new Set(request.keep?.map(safePath));
  if ([...drop].some(agent => !available.some(f => f.agent === agent)) ||
      [...turns].some(n => !n || !available.some(f => f.turn === n)) ||
      [...skip].some(n => !available.some(f => f.id === n))) throw new Error("Select an existing agent, turn or checkpoint after the baseline.");
  const removed = available.filter(f => drop.has(f.agent) || turns.has(f.turn) || skip.has(f.id)).map(f => f.id);
  if (!removed.length) throw new Error("Choose at least one agent, turn or checkpoint to remove.");
  const { target } = request;
  if (target) {
    validateTarget(target);
    if (removed.length !== 1 || keep.size) throw new Error("Select exactly one checkpoint and no file overrides for syntax replay.");
  }
  const slices = new Map<Plane, NonNullable<ReturnType<typeof identify>>>();
  const anchor = removed[0]! - 1;
  const out = request.to === undefined ? undefined : safeDestination(loc, book, request.to);
  let prev = load(root, loc, book, frameAt(book, anchor));
  const initial = prev.state.head, base = prev.contract;
  const model = join(root, "model");
  mkdirSync(model, { mode: 0o700 });
  restoreHistory(join(prev.root, "package"), model, base);
  let cursor = prev.state;
  for (const plane of ["index", "work"] as const) {
    for (const [path, e] of cursor[plane]) {
      if (!equal(initial.get(path), e)) remember(model, e, content(prev, plane, path));
    }
  }
  const decisions: Decision[] = [], conflicts: Conflict[] = [];
  const commits: { id: number; head: string }[] = [];
  const affected = new Set<string>(), shared = new Set<string>();
  const counts: Record<string, number> = {};
  const outcome = () => ({ through: end.id, anchor, removed: target ? [] : removed,
    ...(target ? { partial: { id: removed[0], ...target, ranges: [...slices].map(([layer, c]) => ({ layer, line: c.line })) } } : {}),
    retained: available.filter(f => target || !removed.includes(f.id)).map(f => f.id),
    keep: [...keep], decisions, counts, conflicts, commits, touched: affected.size, shared: [...shared], sourceTree: end.tree });
  const blocked = () => ({ ...outcome(), status: "blocked" as const, result: null });

  for (const frame of book.frames.slice(anchor, end.id)) {
    const point = load(root, loc, book, frame);
    const old = prev.contract, next = point.contract;
    if (old.ref !== next.ref || old.format !== next.format || (old.head !== next.head &&
        (line(point.checkout, "rev-parse", "--is-shallow-repository") !== "false" ||
         !line(point.checkout, "rev-list", "--first-parent", next.head).split("\n").includes(old.head) ||
         line(point.checkout, "rev-list", "--merges", old.head + ".." + next.head)))) {
      conflicts.push({ id: frame.id, agent: frame.agent, path: "HEAD", layer: "history", reason: "Branch switches, divergent history and merge commits require a new baseline." });
      return blocked();
    }
    const discarded = removed.includes(frame.id);
    const output: State = { work: new Map(cursor.work), index: new Map(cursor.index), head: new Map(cursor.head) };
    const failed = new Set<string>();
    for (const plane of planes) {
      for (const path of changed(prev.state[plane], point.state[plane])) {
        if (failed.has(path)) continue;
        const before = prev.state[plane].get(path), after = point.state[plane].get(path), current = cursor[plane].get(path);
        if (discarded && !target) affected.add(path);
        else if (affected.has(path)) shared.add(path);
        let via = "remove";
        if (target && !discarded && path !== target.path && isSource(path)) {
          try {
            if (changedCaller(target, path, before && content(prev, plane, path), after ? content(point, plane, path) : Buffer.alloc(0))) {
              throw new Error("A later source change may call " + target.symbol + ".");
            }
          } catch (e) {
            conflicts.push({ id: frame.id, agent: frame.agent, path, layer: plane, reason: (e as Error).message });
            failed.add(path);
            continue;
          }
        }
        if (target && path === target.path) {
          try {
            if (!before || !after || !current) throw new Error("File creation, deletion or rename needs whole-checkpoint review.");
            const from = content(prev, plane, path), to = content(point, plane, path);
            const promote = !discarded && promotion(plane, path, prev.state, cursor, point.state, output);
            if (promote) {
              if (promote.via === "conflict") throw new Error(promote.reason);
              assign(output[plane], path, promote.value);
              via = promote.via;
              for (const src of planes) {
                if (slices.has(src) && (equal(after, point.state[src].get(path)) || equal(after, prev.state[src].get(path)))) {
                  slices.set(plane, slices.get(src)!);
                  break;
                }
              }
            } else {
              const change = discarded ? identify(target, from, to) : slices.get(plane);
              if (change) {
                if (discarded && [...slices.values()].some(s => s.key !== change.key)) {
                  throw new Error("The statement number selects different bindings across Git layers.");
                }
                const bytes = project(target, change, from, to, !discarded);
                assign(output[plane], path, remember(model, { ...after, oid: blobId(bytes, base.format) }, bytes));
                affected.add(path);
                slices.set(plane, change);
                via = discarded ? "syntax-undo" : "syntax-rebase";
              } else {
                if (!discarded && !equal(current, before)) throw new Error("Unresolved syntax provenance.");
                assign(output[plane], path, remember(model, after, to));
                via = "keep";
              }
            }
          } catch (e) {
            conflicts.push({ id: frame.id, agent: frame.agent, path, layer: plane, reason: (e as Error).message });
            failed.add(path);
            continue;
          }
        } else if (target || !discarded || keep.has(path)) {
          const result = promotion(plane, path, prev.state, cursor, point.state, output) ??
            combine(model, root, base.format, path, before, current, after, () => content(prev, plane, path), () => content(point, plane, path));
          if (result.via === "conflict") {
            conflicts.push({ id: frame.id, agent: frame.agent, path, layer: plane, reason: result.reason });
            failed.add(path);
            continue;
          }
          assign(output[plane], path, result.value);
          via = keep.has(path) ? "override" : result.via;
        }
        counts[via] = (counts[via] ?? 0) + 1;
        if (decisions.length < 500) decisions.push({ id: frame.id, agent: frame.agent, layer: plane, path, via });
      }
    }
    if (target && discarded && !slices.size && !conflicts.length) {
      conflicts.push({ id: frame.id, agent: frame.agent, path: target.path, layer: "work", reason: "Selected syntax did not change in this checkpoint." });
    }
    if (conflicts.length) return blocked();
    if (next.head !== old.head) {
      const head = commit(model, output.head, frame, base.ref);
      if (head) commits.push({ id: frame.id, head });
    }
    cursor = output;
    rmSync(prev.root, { recursive: true, force: true });
    prev = point;
  }
  if ([...keep].some(path => !affected.has(path))) throw new Error("Keep only paths changed by the selected checkpoints.");
  const result = materialize(root, model, base, initial, cursor, prev.checkout, out, request.test, request.release);
  const status = result.checks && !result.checks.candidate.passed ? "test-failed" : "verified";
  return { ...outcome(), status, result } as const;
}

export function rollback(loc: Location, request: Selection) {
  const book = readCatalog(loc);
  return scratch(dir => replay(dir, loc, book, request));
}
export type Replay = ReturnType<typeof rollback>;
