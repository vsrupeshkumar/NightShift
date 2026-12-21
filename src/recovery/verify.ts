import { readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { Contract } from "./capture.ts";
import { blobId, expectedTree, fileMode, inventory, line, MAX_BYTES, MAX_PATHS, regularFile, safePath, type Entry } from "./git.ts";

function visibleFiles(root: string, index: Entry[], format: string) {
  const modes = new Map(index.map(e => [e.path, e.mode]));
  const files = new Map<string, Entry>();
  let remaining = 256 * 1024 * 1024;
  function walk(folder: string) {
    for (const item of readdirSync(join(root, folder), { withFileTypes: true })) {
      if (!folder && item.name === ".git") continue;
      const path = safePath(folder + item.name);
      if (item.isDirectory()) {
        walk(path + "/");
      } else {
        if (!item.isFile() || files.size >= MAX_PATHS) throw new Error("Unsupported restored file or file count.");
        const bytes = regularFile(root, path, Math.min(remaining, MAX_BYTES));
        remaining -= bytes.length;
        files.set(path, { path, mode: fileMode(join(root, path), modes.get(path) ?? "100644"), oid: blobId(bytes, format) });
      }
    }
  }
  walk("");
  return files;
}

export type Verification = ReturnType<typeof verify>;

/** Deliberately independent from capture's delta builder. Walk the result, including unexpected files. */
export function verify(target: string, expected: Contract) {
  const root = realpathSync(target);
  if (realpathSync(line(root, "rev-parse", "--show-toplevel")) !== root) throw new Error("Select a restored repository root.");
  const head = line(root, "rev-parse", "--verify", "HEAD");
  const ref = line(root, "rev-parse", "--symbolic-full-name", "HEAD");
  const index = inventory(root, "index");
  const tree = expectedTree(root, index);
  const files = visibleFiles(root, index, expected.format);
  const wanted = new Map(expected.files.map(file => [file.path, file]));
  const staged = new Map(index.map(file => [file.path, file]));
  const wantedIndex = new Map(expected.index.map(file => [file.path, file]));
  const differs = (a?: Entry, b?: Entry) => a?.oid !== b?.oid || a?.mode !== b?.mode;
  const indexMismatch = [...new Set([...wantedIndex.keys(), ...staged.keys()])].filter(p => differs(wantedIndex.get(p), staged.get(p)));
  const missing = [...wanted.keys()].filter(p => !files.has(p));
  const changed = [...wanted.keys()].filter(p => files.has(p) && differs(files.get(p), wanted.get(p)));
  const unexpected = [...files.keys()].filter(p => !wanted.has(p));
  const returned = expected.deleted.filter(p => files.has(p));
  const draftsLost = expected.drafts.filter(p => differs(wanted.get(p), files.get(p)) || staged.has(p));
  const checks = {
    head: head === expected.head && ref === expected.ref,
    index: tree === expected.tree && indexMismatch.length === 0,
    files: !missing.length && !changed.length && !unexpected.length,
    deletions: returned.length === 0,
    drafts: draftsLost.length === 0,
  };
  return {
    exact: Object.values(checks).every(Boolean), checks, head, ref, tree, expectedTree: expected.tree,
    indexMismatch, missing, changed, unexpected, returned, draftsLost,
  };
}
