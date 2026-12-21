/** Reassemble a trusted v1 capture from explicitly selected, possibly incomplete copies. */
import { constants, copyFileSync, lstatSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { artifacts, sensitiveFilename, stagedLayout, type Artifact, type Contract } from "./capture.ts";
import { blobId, digest, git, inside, inventory, MAX_BYTES, MAX_PATHS, newDirectory, regularFile, safePath,
  scratch, type Entry } from "./git.ts";
import { parseChanges, parseContract, readPackage, restore, restoreHistory } from "./restore.ts";

export type Source = { kind: "snapshot" | "file"; path: string };
export interface Rescue { target: string; sources: Source[] }
export const LIMIT = 8;
const history = "history.bundle";
const deltas = ["index.json", "work.json", "drafts.json"] as const;
type Delta = typeof deltas[number];
type Slot = { path: string; mode: Entry["mode"]; oid: string | null };
type Witness = { source: number; from: string; path?: string };
type Need = { layer: Artifact; path: string; id: string; candidates: Witness[] };

const pop = (n: number) => n.toString(2).replaceAll("0", "").length;
function members(mask: number) {
  return Array.from({length: LIMIT}, (_, i) => i + 1).filter(id => mask & (1 << (id - 1)));
}

/** Each mask lists alternative sources for one necessary item. The target itself costs zero. */
export function minimumCover(masks: number[], count: number) {
  if (!Number.isInteger(count) || count < 0 || count > LIMIT) throw new Error("Choose up to eight rescue sources.");
  const unique = [...new Set(masks)];
  if (unique.some(m => !Number.isInteger(m) || m < 0 || m >= (1 << count))) throw new Error("Invalid source mask.");
  const valid: number[] = [];
  for (let set = 0; set < (1 << count); set++) if (unique.every(m => m & set)) valid.push(set);
  valid.sort((a, b) => pop(a) - pop(b) || a - b);
  const first = valid[0];
  const minimum = first === undefined ? [] : valid.filter(n => pop(n) === pop(first)).map(members);
  const essential = first === undefined ? [] : members(valid.reduce((a, b) => a & b));
  return { minimum, essential, combinations: 1 << count, sufficient: valid.length };
}

function layout(c: Contract, head: Entry[]): Record<Delta, Slot[]> {
  const files = new Map(c.files.map(e => [e.path, e]));
  const work: Slot[] = [];
  for (const item of c.index) {
    const file = files.get(item.path);
    if (!file) work.push({ ...item, oid: null });
    else if (file.oid !== item.oid || file.mode !== item.mode) work.push(file);
  }
  const drafts = c.drafts.map(p => {
    const entry = files.get(p);
    if (!entry) throw new Error("Missing draft metadata in contract.");
    return entry;
  });
  return { "index.json": stagedLayout(head, c.index), "work.json": work, "drafts.json": drafts };
}

function manifest(dir: string) {
  const raw = regularFile(dir, "contract.json", MAX_BYTES);
  const c = parseContract(dir, raw);
  const length = c.format === "sha256" ? 64 : 40;
  const object = (s: string) => typeof s === "string" && s.length === length && /^[0-9a-f]+$/.test(s);
  if (!object(c.tree) || !object(c.head)) throw new Error("Invalid Git identity in contract.");
  for (const list of [c.files, c.index]) {
    const seen = new Set<string>();
    if (list.length > MAX_PATHS) throw new Error("Inventory too large.");
    for (const e of list) {
      if (!object(e.oid) || !["100644", "100755"].includes(e.mode) || seen.has(safePath(e.path))) {
        throw new Error("Invalid or duplicate file in contract.");
      }
      seen.add(e.path);
    }
  }
  for (const paths of [c.drafts, c.deleted]) {
    if (paths.length > MAX_PATHS || new Set(paths.map(safePath)).size !== paths.length) throw new Error("Invalid path list.");
  }
  return { raw, c };
}

function checked(dir: string, name: Artifact, c: Contract) {
  const info = c.artifacts[name];
  const file = lstatSync(join(dir, name), { throwIfNoEntry: false });
  if (!file || !file.isFile() || file.size !== info.bytes) return;
  const raw = regularFile(dir, name, info.bytes);
  if (digest(raw) === info.sha256) return raw;
}

function write(dir: string, name: string, raw: Buffer) {
  writeFileSync(join(dir, name), raw, { flag: "wx", mode: 0o600 });
}

function publish(dir: string, out: string, roots: string[], fingerprint: string) {
  const target = resolve(out);
  const parent = realpathSync(dirname(target));
  if (roots.some(root => inside(root, parent))) throw new Error("Choose an output outside the input packages.");
  const dest = newDirectory(target, dir);
  try {
    for (const file of [...artifacts, "contract.json"]) copyFileSync(join(dir, file), join(dest, file), constants.COPYFILE_EXCL);
    readPackage(dest);
    if (digest(regularFile(dest, "contract.json", MAX_BYTES)) !== fingerprint) throw new Error("Output contract changed.");
  } catch (error) {
    rmSync(dest, { recursive: true, force: true });
    throw error;
  }
}

function evidence(needs: Need[], count: number) {
  const masks = needs.filter(n => !n.candidates.some(w => w.source === 0)).map(n =>
    n.candidates.reduce((mask, w) => mask | (1 << (w.source - 1)), 0));
  const plan = minimumCover(masks, count);
  const chosen = new Set([0, ...(plan.minimum[0] ?? [])]);
  const rows = needs.map(n => ({ ...n, via: n.candidates.find(w => chosen.has(w.source)) ?? n.candidates[0] ?? null }));
  return { ...plan, rows, missing: rows.filter(n => !n.via).length };
}

export function salvage(input: Rescue, out?: string) {
  if (input.sources.length > LIMIT) throw new Error("Choose up to eight rescue sources.");
  return scratch(root => reconstruct(input, root, out));
}

function reconstruct(input: Rescue, root: string, out?: string) {
  const primary = realpathSync(input.target);
  const { raw, c } = manifest(primary);
  const fingerprint = digest(raw);
  const sources = input.sources.map((s, i) => {
    if (s.kind === "file" && (!lstatSync(s.path).isFile() || sensitiveFilename(basename(s.path)))) {
      throw new Error("Choose a regular file. Sensitive filenames are refused.");
    }
    return { ...s, path: realpathSync(s.path), source: i + 1 };
  });
  const stores = [{ path: primary, source: 0 }, ...sources.filter(s => s.kind === "snapshot")];
  if (new Set([primary, ...sources.map(s => s.path)]).size !== sources.length + 1) throw new Error("Select distinct sources.");
  for (const s of stores) if (!lstatSync(s.path).isDirectory()) throw new Error("Select snapshot directories.");
  const dir = join(root, "candidate");
  mkdirSync(dir);
  write(dir, "contract.json", raw);
  const damaged: Artifact[] = [];
  const needs: Need[] = [];
  const bundles: Witness[] = [];
  for (const s of stores) {
    if (s.source && bundles[0]?.source === 0) break;
    const bytes = checked(s.path, history, c);
    if (!bytes) continue;
    if (!bundles.length) write(dir, history, bytes);
    bundles.push({ source: s.source, from: history });
  }
  if (bundles[0]?.source !== 0) {
    damaged.push(history);
    needs.push({ layer: history, path: history, id: c.artifacts[history].sha256, candidates: bundles });
  }
  const summary = () => ({
    fingerprint, head: c.head, expectedTree: c.tree, damaged, sourceCount: sources.length,
    ...evidence(needs, sources.length),
  });
  if (!bundles.length) return { ...summary(), status: "blocked" as const, tree: null, saved: false };

  const base = join(root, "base");
  mkdirSync(base);
  restoreHistory(dir, base, c);
  const head = inventory(base, "head");
  const recipe = layout(c, head);
  const wanted = new Map<string, { data?: string; options: Witness[] }>();
  const broken: Delta[] = [];
  for (const name of deltas) {
    const bytes = checked(primary, name, c);
    if (bytes) { write(dir, name, bytes); continue; }
    damaged.push(name);
    broken.push(name);
    for (const slot of recipe[name]) {
      if (slot.oid === null) continue; // Deletions require no payload.
      if (!wanted.has(slot.oid)) wanted.set(slot.oid, { options: [] });
      needs.push({ layer: name, path: slot.path, id: slot.oid, candidates: wanted.get(slot.oid)!.options });
    }
  }
  let space = 3 * MAX_BYTES;
  function offer(bytes: Buffer, witness: Witness) {
    const item = wanted.get(blobId(bytes, c.format));
    if (!item || item.options.some(w => w.source === witness.source)) return;
    if (item.data === undefined) {
      space -= bytes.length;
      if (space < 0) throw new Error("Rescue exceeds the delta size limit.");
      item.data = bytes.toString("base64");
    } else if (item.data !== bytes.toString("base64")) throw new Error("Conflicting bytes for one Git object.");
    item.options.push(witness);
  }
  // The selected HEAD can supply a previously committed file under another name.
  for (const e of head) if (wanted.has(e.oid) && !wanted.get(e.oid)!.options.length) {
    offer(git(base, ["cat-file", "blob", e.oid]), { source: 0, from: "HEAD", path: e.path });
  }
  for (const s of stores) {
    if (!wanted.size) break;
    const donor = s.source && lstatSync(join(s.path, "contract.json"), { throwIfNoEntry: false }) ? manifest(s.path).c : c;
    for (const name of deltas) {
      const bytes = checked(s.path, name, donor);
      if (!bytes) continue;
      for (const item of parseChanges(bytes)) if (item.data !== null) {
        offer(Buffer.from(item.data, "base64"), { source: s.source, from: name, path: item.path });
      }
    }
  }
  for (const s of sources) if (s.kind === "file" && wanted.size) {
    offer(regularFile(dirname(s.path), basename(s.path), MAX_BYTES), { source: s.source, from: "file" });
  }
  const proof = summary();
  if (proof.missing) return { ...proof, status: "blocked" as const, tree: null, saved: false };
  for (const name of broken) {
    // Count repeated payloads before serializing. Many paths can refer to the same object.
    let remaining = c.artifacts[name].bytes;
    const delta = recipe[name].map(({ path, mode, oid }) => {
      const data = oid === null ? null : wanted.get(oid)!.data;
      if (data === undefined || (remaining -= data?.length ?? 0) < 0) throw new Error("Invalid delta size.");
      return { path, mode, data };
    });
    const bytes = Buffer.from(JSON.stringify(delta));
    if (bytes.length !== c.artifacts[name].bytes || digest(bytes) !== c.artifacts[name].sha256) {
      throw new Error("Rebuilt " + name + " did not match its original digest. No output written.");
    }
    write(dir, name, bytes);
  }
  const verdict = restore(dir, join(root, "rehearsal"));
  if (!verdict.exact) throw new Error("Rehearsal disagrees with the original workspace. No output written.");
  if (out) publish(dir, out, stores.map(s => s.path), fingerprint);
  return { ...proof, status: "verified" as const, tree: verdict.tree, saved: !!out };
}

export type RescueProof = ReturnType<typeof salvage>;
