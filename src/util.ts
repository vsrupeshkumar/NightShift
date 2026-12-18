import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Writes JSON through a temp file and a rename, so a kill mid-write leaves the previous file whole. */
export function writeJsonAtomic(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, file);
}

export function readJson<T>(file: string): T | undefined {
  if (!existsSync(file)) return undefined;
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

export function readJsonLines<T>(file: string): T[] {
  if (!existsSync(file)) return [];
  const out: T[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      // A torn last line after a SIGKILL is expected; everything before it is intact.
    }
  }
  return out;
}

export interface ExecResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  readonly timedOut: boolean;
}

export interface ExecOptions {
  readonly cwd: string;
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly input?: string;
  /** Characters of stdout/stderr kept (the tail). */
  readonly keepChars?: number;
}

/** Runs a program with an argument vector and no shell, so nothing in an argument is interpreted. */
export function execArgv(command: string, args: readonly string[], options: ExecOptions): Promise<ExecResult> {
  const keep = options.keepChars ?? 200_000;
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env ?? process.env, shell: false, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            child.kill("SIGTERM");
            setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
          }, options.timeoutMs);
    // Decoding on the stream keeps a character whose bytes straddle two chunks whole.
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout = (stdout + chunk).slice(-keep);
    });
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-keep);
    });
    child.on("error", (error) => {
      if (timer) clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      if (timer) clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, durationMs: Date.now() - started, timedOut });
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(options.input ?? "");
  });
}

/** Splits a command line on whitespace. Quotes are not interpreted: use an array in the config for anything harder. */
export function toArgv(command: string | readonly string[]): string[] {
  if (Array.isArray(command)) return [...command];
  return String(command).trim().split(/\s+/).filter(Boolean);
}

/** A glob over forward-slash paths: `**` spans folders, `*` and `?` stay inside one. */
export function globToRegExp(glob: string): RegExp {
  let source = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i] as string;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        const slashAfter = glob[i + 2] === "/";
        source += slashAfter ? "(?:.*/)?" : ".*";
        i += slashAfter ? 2 : 1;
      } else {
        source += "[^/]*";
      }
    } else if (ch === "?") {
      source += "[^/]";
    } else {
      source += /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
    }
  }
  return new RegExp(`^${source}$`);
}

export function matchesAny(path: string, globs: readonly string[]): boolean {
  return globs.some((glob) => globToRegExp(glob).test(path));
}

/** A small seeded generator (mulberry32), so a drill schedule can be replayed exactly. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });

const pad = (n: number, width = 2): string => String(n).padStart(width, "0");

/** `03:12:07` in the process's local time zone. */
export function clockTime(date: Date): string {
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** `2026-12-17` in local time. */
export function localDate(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** `2026-12-17 01:00:02 +05:30`. */
export function localStamp(date: Date): string {
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  const abs = Math.abs(offset);
  return `${localDate(date)} ${clockTime(date)} ${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/**
 * When the night ends. `06:30` is the next 06:30 after `from` in local time; `+6h30m`, `+45s` and `+90m`
 * are durations from `from`.
 */
export function resolveEnd(spec: string, from: Date): Date {
  const trimmed = spec.trim();
  if (trimmed.startsWith("+")) {
    const unit: Record<string, number> = { h: 3_600_000, m: 60_000, s: 1_000 };
    const parts = numberUnitPairs(trimmed.slice(1));
    if (!parts?.length || parts.some(([, name]) => !Object.hasOwn(unit, name))) {
      throw new Error(`Cannot read the duration "${spec}". Use a form like +6h30m, +90m or +45s.`);
    }
    const ms = parts.reduce((sum, [n, name]) => sum + n * (unit[name] ?? 0), 0);
    return new Date(from.getTime() + ms);
  }
  const match = /^(\d{1,2}):(\d{2})$/.exec(trimmed);
  if (!match) throw new Error(`Cannot read the end time "${spec}". Use HH:MM (local time) or a duration like +6h30m.`);
  const [hours, minutes] = [Number(match[1]), Number(match[2])];
  if (hours > 23 || minutes > 59) throw new Error(`"${spec}" is not a time of day.`);
  const end = new Date(from);
  end.setHours(hours, minutes, 0, 0);
  if (end.getTime() <= from.getTime()) end.setDate(end.getDate() + 1);
  return end;
}

export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  if (h > 0) return `${h}h${pad(m)}m`;
  if (m > 0) return `${m}m${pad(s)}s`;
  return `${s}s`;
}

export function shortKey(key: string): string {
  return key.length > 10 ? `${key.slice(0, 4)}…${key.slice(-4)}` : key;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** "1 fix", "3 fixes": a count with the word that agrees with it. */
/** `https://x.io//` becomes `https://x.io`, with a plain scan rather than a regex that could backtrack on a run of slashes. */
export function trimTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === "/") end--;
  return url.slice(0, end);
}

const isDigit = (char: string | undefined): boolean => char !== undefined && char >= "0" && char <= "9";
const isLowercaseLetter = (char: string | undefined): boolean => char !== undefined && char >= "a" && char <= "z";

/**
 * Splits `1h30min` or `6h 30m` into `[[1, "h"], [30, "min"]]`: each number with the lowercase letters after it, whitespace
 * ignored. Null when anything else is there or a number has no unit. A plain scan, so it stays linear on any input.
 */
export function numberUnitPairs(text: string): [number, string][] | null {
  const compact = text.replace(/\s/g, "");
  const pairs: [number, string][] = [];
  let i = 0;
  while (i < compact.length) {
    const start = i;
    while (isDigit(compact[i])) i++;
    const unitStart = i;
    while (isLowercaseLetter(compact[i])) i++;
    if (start === unitStart || unitStart === i) return null;
    pairs.push([Number(compact.slice(start, unitStart)), compact.slice(unitStart, i)]);
  }
  return pairs;
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** A place in the code as people write it: `path:line`, or the path alone when there is no line. */
export function spot(where: { readonly path: string; readonly line?: number | null }): string {
  return where.line ? `${where.path}:${where.line}` : where.path;
}

/** True when a process with this pid is running, including one this user may not signal (EPERM). */
export const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};
