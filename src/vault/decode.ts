import { createHash } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, renameSync } from "node:fs";
import { join } from "node:path";
import { openRecord, parity, readAt, readHeader, roles, send, stripes, type Reader, type Layer } from "./format.ts";
import { readPackage, restore } from "../recovery/restore.ts";

import { LIMIT, salvage, type Source } from "../recovery/salvage.ts";

export interface VaultInput { key: string; parts: string[]; sources?: Source[] }
interface Assistance {
  status: "verified" | "blocked"; missingVersions: number; reused: number; donated: number; minimumSources: number[][];
}
interface Gap { offset: number; bytes: number; surviving: string[] }
interface LayerProof {
  name: Layer; bytes: number; counts: number[]; blocks: number;
  missing: number; fragile: number; repaired: number; gaps: Gap[];
}
const labels = (mask: number) => roles.filter((_, i) => mask & (1 << i));
const pair = (m: number) => m === 3 || m === 5 || m === 6 || m === 7;

function readers(paths: string[], secret: Buffer, descriptors: number[]) {
  if (paths.length < 1 || paths.length > 3) throw new Error("Choose one to three vault parts.");
  const valid: Reader[] = [];
  const rejected: number[] = [];
  for (const [i, path] of paths.entries()) {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) { rejected.push(i + 1); continue; }
    if (!info.isFile()) throw new Error("Select regular vault files.");
    const fd = openSync(path, "r");
    descriptors.push(fd);
    const r = readHeader(secret, fd);
    if (!r) { rejected.push(i + 1); continue; }
    if (valid.some(other => other.id !== r.id || other.signature !== r.signature)) throw new Error("Mixed snapshots. Choose parts from just one generation.");
    if (valid.some(other => other.role === r.role)) throw new Error("Repeated role. A copy of the same part adds no redundancy.");
    valid.push(r);
  }
  if (!valid[0]) throw new Error("No header authenticated. Check the key and selected parts.");
  return { valid, rejected, first: valid[0] };
}

function recover(root: string, parts: string[], secret: Buffer, mask: number, sources: Source[]) {
  const descriptors: number[] = [];
  try {
    const { valid, rejected, first } = readers(parts, secret, descriptors);
    const active = valid.filter(r => mask & (1 << r.role));
    const details: LayerProof[] = [];
    const coverage = new Set<number>();
    const dir = join(root, "package");
    mkdirSync(dir, { mode: 0o700 });
    let failures = 0, singles = 0, total = 0;
    const records = stripes(first.meta);
    let next = records.next();
    for (const m of first.meta) {
      const fd = openSync(join(dir, m.name), "wx", 0o600);
      const hash = createHash("sha256");
      const counts = [0, 0, 0];
      let missing = 0, repaired = 0, blocks = 0, fragile = 0;
      const gaps: Gap[] = [];
      try {
        while (!next.done && next.value.name === m.name) {
          const s = next.value;
          next = records.next();
          const pieces: (Buffer | null)[] = [null, null, null];
          let have = 0;
          blocks++;
          for (const v of active) {
            const block = openRecord(v, s.ordinal, readAt(v.fd, s.position, s.size));
            if (block) {
              pieces[v.role] = block;
              counts[v.role]!++;
              have |= 1 << v.role;
            }
          }
          coverage.add(have);
          if (!pair(have)) {
            if (gaps.length < 16) gaps.push({ offset: s.start, bytes: s.bytes, surviving: labels(have) });
            missing++;
            continue;
          }
          if (have !== 7) fragile++;
          if (have !== 7 && have !== 3) repaired++;
          const [a, b, c] = pieces;
          const left = a ?? parity(b!, c!);
          const right = (b ?? parity(a!, c!)).subarray(0, s.bytes - s.half);
          if (have === 7 && !parity(a!, b!).equals(c!)) throw new Error("Authenticated parity disagrees.");
          send(fd, left);
          send(fd, right);
          hash.update(left).update(right);
        }
      } finally { closeSync(fd); }
      if (!missing && hash.digest("hex") !== m.sha256) throw new Error("Layer checksum failed. Nothing released.");
      details.push({ name: m.name, bytes: m.bytes, counts, blocks, missing, fragile, repaired, gaps });
      total += blocks;
      singles += fragile;
      failures += missing;
    }
    const sufficient = [3, 5, 6, 7].filter(set => [...coverage].every(bits => pair(set & bits)));
    const minimum = sufficient.filter(set => set !== 7 || sufficient.length === 1).map(labels);
    const available = active.reduce((bits, v) => bits | (1 << v.role), 0);
    const essential = failures ? [] : labels(sufficient.reduce((a, b) => a & b, 7));
    const report = {
      generation: first.id, available: labels(available), rejected, minimum, essential, details, total,
      fragile: singles, missing: failures, bytes: first.meta.reduce((sum, e) => sum + e.bytes, 0),
      completeParts: roles.filter((_, i) => details.every(d => d.counts[i] === d.blocks)),
    };
    // Fragments may recreate a missing layer, never the authority used to judge it.
    // Only a contract reconstructed from authenticated vault records can approve a fallback.
    let assistance: Assistance | null = null;
    if (failures && sources.length && details[0]?.missing === 0) {
      const output = join(root, "repaired");
      const result = salvage({ target: dir, sources }, output);
      assistance = {
        status: result.status, missingVersions: result.missing, minimumSources: result.minimum,
        reused: result.rows.filter(r => r.via?.source === 0).length,
        donated: result.rows.filter(r => r.via && r.via.source !== 0).length,
      };
      if (result.saved) {
        const checked = readPackage(output);
        for (const m of first.meta) {
          if (m.name === "contract.json") continue;
          const expected = checked.artifacts[m.name];
          if (expected.bytes !== m.bytes || expected.sha256 !== m.sha256) throw new Error("Repair disagrees with the vault directory.");
        }
        renameSync(dir, join(root, "partial"));
        renameSync(output, dir);
      }
    }
    if (failures && assistance?.status !== "verified") return { ...report, assistance, status: "blocked" as const, tree: null, head: null };
    // Never report a vault as recovered based on the piece counts alone.
    const contract = readPackage(dir);
    const verified = restore(dir, join(root, "rehearsal"));
    if (!verified.exact || verified.tree !== contract.tree) throw new Error("Git rehearsal differs from the captured workspace.");
    return { ...report, assistance, status: "verified" as const, tree: verified.tree, head: verified.head };
  } finally {
    for (const fd of descriptors) closeSync(fd);
  }
}

export function decode(root: string, parts: string[], secret: Buffer, mask = 7, sources: Source[] = []) {
  if (sources.length > LIMIT) throw new Error("Choose up to eight rescue sources.");
  if (!Number.isInteger(mask) || mask < 0 || mask > 7) throw new Error("Invalid role selection.");
  return recover(root, parts, secret, mask, sources);
}
export type Proof = ReturnType<typeof decode>;
