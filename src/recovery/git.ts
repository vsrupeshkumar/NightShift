/** Git plumbing for trusted, explicitly selected workspaces. Never consult a remote. */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";

export const MAX_BYTES = 32 * 1024 * 1024;
export const MAX_PATHS = 30_000;
export const digest = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

/** Expand Windows 8.3 short names so Git's long `--show-toplevel` matches the path Node opened. */
export function canonical(path: string): string {
  return realpathSync.native(path);
}

export function scratch<T>(use: (dir: string) => T, base = tmpdir()): T {
  const path = canonical(mkdtempSync(join(base, "stillgone-")));
  try {
    return use(path);
  } finally {
    rmSync(path, { recursive: true, force: true, maxRetries: 3 });
  }
}

export function git(cwd: string, args: string[], input?: Buffer, extra: NodeJS.ProcessEnv = {}): Buffer {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", LC_ALL: "C", ...extra,
  };
  return execFileSync("git", ["-c", "core.hooksPath=" + env.GIT_CONFIG_GLOBAL, "-c", "core.fsmonitor=false",
    "-c", "core.autocrlf=false", ...args], {
    cwd, env, input, stdio: ["pipe", "pipe", "pipe"], timeout: 60_000, maxBuffer: MAX_BYTES, windowsHide: true,
  });
}

export const line = (cwd: string, ...args: string[]) => git(cwd, args).toString().trimEnd();

export function paths(bytes: Buffer): string[] {
  const names = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes).split("\0");
  if (names.pop() !== "" || names.length > MAX_PATHS) throw new Error("Invalid or oversized Git inventory.");
  return names;
}

export function safePath(name: string): string {
  const parts = name.split("/");
  if (parts.some(part => !part || /^(?:\.{1,2}|\.git|git~1)$/i.test(part) || /[\\:\0]|[. ]$/.test(part))) {
    throw new Error("Unsupported or unsafe workspace path.");
  }
  return name;
}

export function inside(base: string, path: string): boolean {
  const rel = relative(base, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}

export function newDirectory(path: string, forbidden: string): string {
  const target = join(canonical(dirname(resolve(path))), basename(resolve(path)));
  if (inside(forbidden, target)) throw new Error("Choose a new directory outside the input directory.");
  mkdirSync(target, { mode: 0o700 });
  return target;
}

export function regularFile(root: string, path: string, limit: number): Buffer {
  const base = canonical(root);
  const file = join(base, safePath(path));
  const st = lstatSync(file);
  if (!st.isFile() || st.size > limit || !inside(base, canonical(file))) {
    throw new Error("Expected a regular local file within the size limit.");
  }
  const data = readFileSync(file);
  if (data.length > limit) throw new Error("File grew during capture.");
  return data;
}

export type Mode = "100644" | "100755";
export interface Entry { path: string; mode: Mode; oid: string }

export function inventory(repo: string, layer: "index" | "head"): Entry[] {
  const data = layer === "head" ? git(repo, ["ls-tree", "-r", "-z", "HEAD"]) : git(repo, ["ls-files", "-s", "-z"]);
  return paths(data).map(row => {
    const tab = row.indexOf("\t");
    const [mode, second, last] = row.slice(0, tab).split(" ");
    const oid = layer === "head" ? last : second;
    if (tab < 0 || !oid || (mode !== "100644" && mode !== "100755") ||
        (layer === "index" ? last !== "0" : second !== "blob")) {
      throw new Error("Only regular files in a fully merged index are supported. Check symlinks, submodules and conflicts.");
    }
    return { path: safePath(row.slice(tab + 1)), mode, oid };
  });
}

/** Look at the index independently of the worktree. All new tree objects live in scratch storage. */
export function expectedTree(repo: string, entries: Entry[]): string {
  return scratch(dir => {
    const objects = join(dir, "objects");
    mkdirSync(objects);
    const base = line(repo, "rev-parse", "--path-format=absolute", "--git-path", "objects");
    const env = { GIT_INDEX_FILE: join(dir, "index"), GIT_OBJECT_DIRECTORY: objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: base };
    const records = entries.map(e => e.mode + " " + e.oid + "\t" + e.path + "\0").join("");
    git(repo, ["read-tree", "--empty"], undefined, env);
    git(repo, ["update-index", "-z", "--index-info"], Buffer.from(records), env);
    return git(repo, ["write-tree"], undefined, env).toString().trim();
  });
}

export function fileMode(file: string, fallback: Mode): Mode {
  if (process.platform === "win32") return fallback;
  return statSync(file).mode & 0o100 ? "100755" : "100644";
}

export function blobId(bytes: Buffer, format: string): string {
  return createHash(format).update("blob " + bytes.length + "\0").update(bytes).digest("hex");
}
