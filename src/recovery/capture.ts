import { existsSync, lstatSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { blobId, canonical, digest, expectedTree, fileMode, git, inventory, line, MAX_BYTES, newDirectory, paths,
  regularFile, safePath, type Entry } from "./git.ts";

export interface Change { path: string; data: string | null; mode: Entry["mode"] }
export const artifacts = ["history.bundle", "index.json", "work.json", "drafts.json"] as const;
export type Artifact = typeof artifacts[number];
export interface Contract {
  version: 1;
  at: string;
  platform: string;
  git: string;
  format: "sha1" | "sha256";
  head: string;
  ref: string;
  tree: string;
  index: Entry[];
  files: Entry[];
  deleted: string[];
  drafts: string[];
  artifacts: Record<Artifact, { sha256: string; bytes: number }>;
}

function sourceIdentity(repo: string) {
  if (canonical(line(repo, "rev-parse", "--show-toplevel")) !== canonical(repo)) throw new Error("Select the repository root.");
  const head = line(repo, "rev-parse", "--verify", "HEAD");
  const ref = line(repo, "rev-parse", "--symbolic-full-name", "HEAD");
  const format = line(repo, "rev-parse", "--show-object-format");
  if (format !== "sha1" && format !== "sha256") throw new Error("Unsupported Git object format.");
  if (line(repo, "rev-parse", "--is-shallow-repository") !== "false" ||
      /^(remote\..*\.promisor|extensions\.partialclone|core\.sparsecheckout)=/im.test(line(repo, "config", "--local", "--list"))) {
    throw new Error("Shallow, partial and sparse repositories require a complete checkout.");
  }
  for (const operation of ["MERGE_HEAD", "REBASE_HEAD", "rebase-apply", "rebase-merge", "CHERRY_PICK_HEAD", "REVERT_HEAD", "sequencer"]) {
    if (existsSync(line(repo, "rev-parse", "--path-format=absolute", "--git-path", operation))) throw new Error("Finish the current Git operation before capture.");
  }
  if (paths(git(repo, ["ls-files", "-v", "-z"])).some(row => !row.startsWith("H "))) {
    throw new Error("Unsupported index flags. Check conflicts, skip-worktree and assume-unchanged files.");
  }
  const staged = git(repo, ["diff", "--cached", "--raw", "--no-ext-diff", "--no-textconv", "--no-renames"]);
  const normal = git(repo, ["diff", "--cached", "--raw", "--ita-invisible-in-index", "--no-ext-diff", "--no-textconv", "--no-renames"]);
  if (!staged.equals(normal)) throw new Error("Stage or unstage intent-to-add entries first.");
  return { head, ref, format: format as Contract["format"] };
}

export function sensitiveFilename(p: string) {
  return /(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.netrc|id_rsa|id_ed25519|.*\.(?:key|pem|p12|sgkey|sgv))$/i.test(p);
}

function selectedDrafts(repo: string, selected: string[]): string[] {
  if (!selected.length) return [];
  const available = new Set(paths(git(repo, ["ls-files", "--others", "--exclude-standard", "-z"])));
  const drafts = [...new Set(selected.map(safePath))].sort();
  if (drafts.some(p => !available.has(p) || sensitiveFilename(p))) {
    throw new Error("Drafts must be explicit, non-ignored, untracked files. Sensitive filenames are refused.");
  }
  return drafts;
}

export function scanFiles(repo: string, index: Entry[], drafts: string[], format: string, deltas = true) {
  const files: Entry[] = [];
  const work: Change[] = [];
  const extra: Change[] = [];
  let total = 0;
  for (const entry of [...index, ...drafts.map(path => ({ path, oid: "", mode: "100644" as const }))]) {
    const { path } = entry;
    const file = join(repo, path);
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info) {
      if (!entry.oid) throw new Error("A selected draft is missing.");
      work.push({ path, mode: entry.mode, data: null });
      continue;
    }
    if (info.size > MAX_BYTES || (total += info.size) > 256 * 1024 * 1024) throw new Error("Workspace exceeds local rehearsal limits.");
    const data = regularFile(repo, path, MAX_BYTES);
    if (data.subarray(0, 64).toString().startsWith("version https://git-lfs.github.com/spec/")) throw new Error("LFS pointer detected. External LFS data is unsupported.");
    const oid = blobId(data, format);
    const mode = fileMode(file, entry.mode);
    files.push({ path, oid, mode });
    if (deltas && (oid !== entry.oid || mode !== entry.mode)) {
      (entry.oid ? work : extra).push({ path, mode, data: data.toString("base64") });
    }
  }
  files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return { files, work, extra };
}

/** The v1 delta order is part of the artifact digest. Reuse it for reconstruction. */
export function stagedLayout(head: Entry[], index: Entry[]) {
  const old = new Map(head.map(e => [e.path, e]));
  const changes: Array<{ path: string; mode: Entry["mode"]; oid: string | null }> = [];
  for (const e of index) {
    const prev = old.get(e.path);
    if (prev?.oid !== e.oid || prev?.mode !== e.mode) changes.push(e);
    old.delete(e.path);
  }
  for (const e of old.values()) changes.push({ path: e.path, mode: e.mode, oid: null });
  return changes;
}

function stagedChanges(repo: string, head: Entry[], index: Entry[]): Change[] {
  let space = MAX_BYTES;
  return stagedLayout(head, index).map(({ path, mode, oid }) => {
    if (oid === null) return { path, mode, data: null };
    const data = git(repo, ["cat-file", "blob", oid]);
    space -= data.length;
    if (space < 0) throw new Error("Index delta exceeds the package limit.");
    return { path, mode, data: data.toString("base64") };
  });
}

function save(dir: string, name: string, value: unknown) {
  const data = JSON.stringify(value);
  if (Buffer.byteLength(data) > MAX_BYTES) throw new Error(name + " exceeds 32 MiB.");
  writeFileSync(join(dir, name), data, { mode: 0o600, flag: "wx" });
}

export function artifactInfo(dir: string, name: Artifact) {
  const data = regularFile(dir, name, name === "history.bundle" ? 256 * 1024 * 1024 : MAX_BYTES);
  return { sha256: digest(data), bytes: data.length };
}

/** Same inventory for guard polling and full capture. No bundle or index writes. */
export function inspect(source: string, selected: string[] = [], deltas = true) {
  const repo = canonical(source);
  const base = sourceIdentity(repo);
  const head = inventory(repo, "head");
  const index = inventory(repo, "index");
  const drafts = selectedDrafts(repo, selected);
  const { files, work, extra } = scanFiles(repo, index, drafts, base.format, deltas);
  const present = new Set(files.map(f => f.path));
  const deleted = [...new Set([...head, ...index].map(e => e.path))].filter(p => !present.has(p)).sort();
  if (deleted.some(p => existsSync(join(repo, p)))) throw new Error("A deleted path was reused. Include its replacement as an approved draft or resolve the path conflict.");
  return { repo, base, head, index, drafts, files, work, extra, deleted };
}

/** Only HEAD's reachable history and the selected workspace layers. No stash, credentials or other refs are requested. */
export function capture(source: string, output: string, selected: string[] = []): Contract {
  const { repo, base, head, index, drafts, files, work, extra, deleted } = inspect(source, selected);
  const tree = expectedTree(repo, index);
  const dir = newDirectory(output, repo);
  try {
    git(repo, ["bundle", "create", join(dir, "history.bundle"), "HEAD"]);
    save(dir, "index.json", stagedChanges(repo, head, index));
    save(dir, "work.json", work);
    save(dir, "drafts.json", extra);
    const after = inventory(repo, "index");
    if (JSON.stringify(sourceIdentity(repo)) !== JSON.stringify(base) || JSON.stringify(after) !== JSON.stringify(index) ||
        JSON.stringify(scanFiles(repo, after, selectedDrafts(repo, selected), base.format).files) !== JSON.stringify(files) ||
        deleted.some(p => existsSync(join(repo, p))) || !line(dir, "bundle", "list-heads", "history.bundle").startsWith(base.head + " HEAD")) {
      throw new Error("Workspace changed during capture. Retry on a stable checkout.");
    }
    const contract: Contract = {
      version: 1, at: new Date().toISOString(), platform: process.platform, git: line(repo, "--version"), ...base,
      tree, index, files, deleted, drafts,
      artifacts: Object.fromEntries(artifacts.map(name => [name, artifactInfo(dir, name)])) as Contract["artifacts"],
    };
    save(dir, "contract.json", contract);
    return contract;
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}
