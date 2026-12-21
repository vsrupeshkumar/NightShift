import { chmodSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { artifactInfo, artifacts, type Artifact, type Change, type Contract } from "./capture.ts";
import { blobId, git, inventory, line, MAX_BYTES, newDirectory, regularFile, safePath } from "./git.ts";
import { verify } from "./verify.ts";

export const strategies = ["history", "flat", "layered"] as const;
export type Strategy = typeof strategies[number];

/** Parse metadata only. Restoration must still pass every artifact check in readPackage. */
export function parseContract(dir: string, raw: Buffer): Contract {
  const c: Contract = JSON.parse(raw.toString());
  if (c.version !== 1 || !["sha1", "sha256"].includes(c.format) || !/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(c.head) ||
      !(c.ref === "HEAD" || c.ref.startsWith("refs/heads/")) ||
      ![c.files, c.index, c.drafts, c.deleted].every(Array.isArray)) throw new Error("Invalid recovery contract.");
  if (c.ref !== "HEAD") git(dir, ["check-ref-format", c.ref]);
  for (const name of artifacts) {
    const info = c.artifacts?.[name];
    if (!info || !Number.isSafeInteger(info.bytes) || info.bytes < 0 ||
        info.bytes > (name === "history.bundle" ? 256 * 1024 * 1024 : MAX_BYTES) ||
        !/^[a-f0-9]{64}$/.test(info.sha256)) throw new Error("Invalid artifact metadata.");
  }
  return c;
}

export function readPackage(path: string): Contract {
  const dir = realpathSync(path);
  const c = parseContract(dir, regularFile(dir, "contract.json", MAX_BYTES));
  for (const artifact of artifacts) {
    const expected = c.artifacts[artifact];
    const found = artifactInfo(dir, artifact);
    if (found.bytes !== expected.bytes || found.sha256 !== expected.sha256) throw new Error("Damaged recovery artifact: " + artifact);
  }
  return c;
}

export function parseChanges(raw: Buffer): Change[] {
  const list: Change[] = JSON.parse(raw.toString());
  if (!Array.isArray(list)) throw new Error("Malformed artifact.");
  for (const item of list) {
    safePath(item.path);
    if (!["100644", "100755"].includes(item.mode) || (item.data !== null && typeof item.data !== "string")) {
      throw new Error("Invalid file change.");
    }
  }
  return list;
}

export function restoreHistory(dir: string, repo: string, c: Contract) {
  git(repo, ["init", "-q", "--template=", "--object-format=" + c.format]);
  const bundle = join(dir, "history.bundle");
  git(repo, ["bundle", "verify", bundle]);
  const refs = line(repo, "bundle", "unbundle", bundle);
  if (refs !== c.head + " HEAD") throw new Error("Bundle differs from the selected HEAD.");
  if (c.ref !== "HEAD") git(repo, ["symbolic-ref", "HEAD", c.ref]);
  git(repo, ["update-ref", "--no-deref", c.ref, c.head]);
  inventory(repo, "head"); // Reject links and gitlinks before materializing any files.
  git(repo, ["read-tree", c.head]);
  git(repo, ["checkout-index", "--all"]);
}

function applyLayer(repo: string, layer: Change[], index: boolean, format: string) {
  const updates: string[] = [];
  for (const { path, data, mode } of layer) {
    const file = join(repo, path);
    if (data === null) {
      rmSync(file, { force: true });
      if (index) updates.push("0 " + "0".repeat(format === "sha1" ? 40 : 64) + "\t" + path + "\0");
      continue;
    }
    const bytes = Buffer.from(data, "base64");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes);
    if (process.platform !== "win32") chmodSync(file, mode === "100755" ? 0o755 : 0o644);
    if (index) {
      const oid = git(repo, ["hash-object", "-w", "--stdin"], bytes).toString().trim();
      if (oid !== blobId(bytes, format)) throw new Error("Unexpected staged object.");
      updates.push(mode + " " + oid + "\t" + path + "\0");
    }
  }
  if (updates.length) git(repo, ["update-index", "-z", "--index-info"], Buffer.from(updates.join("")));
}

/** Omission is a controlled experiment. The sealed input must still be complete and intact. */
export function restore(path: string, destination: string, strategy: Strategy = "layered", omit?: Artifact) {
  const dir = realpathSync(path);
  const c = readPackage(dir);
  if (omit === "history.bundle") throw new Error("History is required for reconstruction.");
  const repo = newDirectory(destination, dir);
  try {
    restoreHistory(dir, repo, c);
    if (strategy !== "history") {
      for (const name of ["index.json", "work.json", "drafts.json"] as const) {
        if (name !== omit) applyLayer(repo, parseChanges(regularFile(dir, name, MAX_BYTES)), name === "index.json" && strategy === "layered", c.format);
      }
    }
    return verify(repo, c);
  } catch (error) {
    rmSync(repo, { recursive: true, force: true });
    throw error;
  }
}
