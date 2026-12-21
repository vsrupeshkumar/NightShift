import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { blobId, git, MAX_BYTES, type Entry } from "../recovery/git.ts";

export type Plane = "work" | "index" | "head";
export type Layer = Map<string, Entry>;
export type State = Record<Plane, Layer>;
export const planes = ["work", "index", "head"] as const;
export type Item = Entry | undefined;
export const equal = (a: Item, b: Item) => a?.oid === b?.oid && a?.mode === b?.mode;
export const entries = (rows: Entry[]) => new Map(rows.map(e => [e.path, e]));
export function assign(layer: Layer, path: string, value: Item) {
  if (value) layer.set(path, value);
  else layer.delete(path);
}

export function remember(repo: string, expected: Entry, data: Buffer) {
  if (git(repo, ["hash-object", "-w", "--stdin"], data).toString().trim() !== expected.oid) {
    throw new Error("Unexpected object during replay.");
  }
  return expected;
}

type Decision = { via: "keep" | "merge" | "same" | "promote"; value: Item } | { via: "conflict"; reason: string };
export const conflict = (reason: string): Decision => ({ via: "conflict", reason });

/** Apply a retained transition to an alternate history. All three inputs come from verified Git states. */
export function combine(repo: string, tmp: string, format: string, path: string,
    prior: Item, current: Item, next: Item, original: () => Buffer, incoming: () => Buffer): Decision {
  if (equal(current, next)) return { via: "same", value: current };
  if (equal(current, prior)) return { via: "keep", value: next && remember(repo, next, incoming()) };
  if (!prior) return conflict("Both histories created different files here.");
  if (!next || !current) return conflict("A deletion or rename depends on another turn's edit.");

  // Mode and bytes are independent dimensions. Preserve an unrelated chmod.
  const mode = next.mode === prior.mode ? current.mode : next.mode;
  if (prior.oid === next.oid || current.oid === next.oid) return { via: "merge", value: { ...current, mode } };
  if (prior.oid === current.oid) return { via: "merge", value: remember(repo, { ...next, mode }, incoming()) };
  const triple = [git(repo, ["cat-file", "blob", current.oid]), original(), incoming()];
  if (triple.some(b => b.includes(0) || !Buffer.from(b.toString("utf8")).equals(b))) {
    return conflict("Both turns changed a binary or non-UTF-8 file.");
  }
  const files = triple.map((data, n) => {
    const file = join(tmp, "side-" + n);
    writeFileSync(file, data, { mode: 0o600 });
    return file;
  });
  let bytes: Buffer;
  try { bytes = git(repo, ["merge-file", "--stdout", "--diff3", ...files]); }
  catch (e) {
    const status = (e as { status?: number }).status;
    if (status && status > 0 && status <= 127) return conflict("The same or adjacent lines changed in both histories.");
    throw new Error("Git could not compare these versions.");
  }
  if (bytes.length > MAX_BYTES) return conflict("Merged content exceeds the file size limit.");
  return { via: "merge", value: remember(repo, { path, mode, oid: blobId(bytes, format) }, bytes) };
}

/** Preserve provenance when a later agent stages earlier work, or commits an earlier index.
 * A direct transfer of a discarded version must never resurrect it in a different plane. */
export function promotion(plane: Plane, path: string, previous: State, projected: State, actual: State, output: State): Decision | null {
  const next = actual[plane].get(path);
  if (!next) return null;
  const sources: Plane[] = plane === "head" ? ["index", "work"] : plane === "index" ? ["work"] : [];
  for (const src of sources) {
    const from = previous[src].get(path), mapped = projected[src].get(path);
    if (equal(from, mapped)) continue;
    if (equal(next, actual[src].get(path))) return { via: "promote", value: output[src].get(path) };
    if (equal(next, from)) return { via: "promote", value: mapped };
    // Both versions were changed by a removed turn but reduce to the same
    // projected file. Merge the index and working edits against their OWN bases.
    if (equal(mapped, projected[plane].get(path)) && !equal(previous[plane].get(path), mapped)) continue;
    if (!equal(previous[plane].get(path), from) && !equal(previous[plane].get(path), next)) {
      return conflict("Partial staging or committing across a discarded edit is ambiguous.");
    }
  }
  return null;
}
