import { mkdtempSync, realpathSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after } from "node:test";
import { git } from "../src/git.ts";
import { NightLog } from "../src/log.ts";

/** A fresh temporary folder, removed when the test file finishes. */
export function tempDir(prefix = "nightshift-test-"): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Writes files (path → content) under `root`, creating folders. */
export function writeFiles(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

export const IDENTITY = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid"];

/** A git repository on `main` with the given files committed. Returns its path and the commit SHA. */
export async function makeRepo(files: Record<string, string>): Promise<{ dir: string; sha: string }> {
  const dir = tempDir("nightshift-repo-");
  writeFiles(dir, files);
  await git(dir, ["init", "--quiet", "--initial-branch=main"]);
  await git(dir, ["add", "--all"]);
  await git(dir, [...IDENTITY, "commit", "--quiet", "-m", "base"]);
  const sha = (await git(dir, ["rev-parse", "HEAD"])).stdout.trim();
  return { dir, sha };
}

export interface FakeRequest {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly headers: IncomingMessage["headers"];
  readonly body: string;
}

export interface FakeServer {
  readonly url: string;
  readonly requests: FakeRequest[];
  close(): Promise<void>;
}

/** An HTTP server on 127.0.0.1 that answers with `handle`; every request is kept for assertions. */
export async function fakeServer(handle: (request: FakeRequest, response: ServerResponse) => void): Promise<FakeServer> {
  const requests: FakeRequest[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const request = { method: req.method ?? "GET", path: url.pathname, query: url.searchParams, headers: req.headers, body };
      requests.push(request);
      handle(request, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export function json(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

/** A night log in a temp folder that does not echo. */
export function quietLog(dir: string): NightLog {
  return new NightLog({ humanFile: join(dir, "night-shift.log"), eventsFile: join(dir, "events.jsonl"), echo: false });
}

/**
 * The environment for a crew under test: the host's, minus the variables `node --test` sets for its own children, so
 * the patient project's `node --test` runs as a top-level test run.
 */
export function crewEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  delete out.NODE_TEST_CONTEXT;
  return out;
}
