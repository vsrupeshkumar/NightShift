import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { git } from "../git.ts";

/**
 * A stand-in for SonarQube Cloud, for the keyless demo and the tests. It answers the Web API calls the crew makes, with
 * the same response shapes, from a fixture of open issues on the main branch. A branch the crew publishes is "analyzed"
 * a little after its tip changes: the simulator reads the branch's added lines from git and flags a few patterns, then
 * fails the quality gate if it found any new issue. It is not SonarQube and judges far less; the demo says so throughout.
 */
export interface SimulatorOptions {
  readonly repo: string;
  readonly projectKey: string;
  readonly baseBranch: string;
  /** A JSON file shaped like `api/issues/search`: `{ "issues": [...] }`. */
  readonly issuesFile: string;
  /** How long an analysis of a new branch tip takes. */
  readonly analysisDelayMs: number;
  /** Test clock for deterministic analysis completion on slow machines. */
  readonly now?: () => number;
  /** Branches the simulator analyzes. */
  readonly branchPrefix?: string;
  /**
   * Open pull requests, as SonarQube learns of them from the CI scanner: each PR's key and head branch. A pull request
   * is analyzed with its branch's tip and reports only the issues its changes bring in. Without it there are none.
   */
  readonly pullRequests?: () => Iterable<readonly [key: string, branch: string]>;
}

export interface Simulator {
  readonly url: string;
  /** Requests answered so far, by path. */
  readonly requests: Map<string, number>;
  /** Cuts the cable: every connection is dropped until `restore`, which is how an unreachable host looks to the crew. */
  cut(): void;
  restore(): void;
  /** Whether the cable is cut right now. */
  isCut(): boolean;
  close(): Promise<void>;
}

type Json = Record<string, unknown>;

interface Detected {
  readonly [field: string]: unknown;
  readonly key: string;
  readonly rule: string;
  readonly severity: string;
  readonly type: string;
  readonly component: string;
  readonly line: number;
  readonly message: string;
  readonly effort: string;
  readonly tags: readonly string[];
  readonly status: "OPEN";
  readonly creationDate: string;
}

interface Analysis {
  readonly sha: string;
  readonly seenAt: number;
  issues: Detected[] | null;
  analyzedAt: string | null;
}

/** The patient is JavaScript, so its rules are SonarQube's `javascript:` ones. */
const LANGUAGE = "javascript";

/** `S3358` becomes the full rule key, `javascript:S3358`. */
export const ruleKey = (id: string): string => `${LANGUAGE}:${id}`;

/** By rule number. Names are SonarQube's rule titles; the descriptions are the simulator's own short summaries. */
const RULES: Record<string, { name: string; description: string }> = {
  S1481: {
    name: "Unused local variables should be removed",
    description: "A local variable that is declared but never read is noise: readers look for a use that is not there. Remove the declaration.",
  },
  S1854: {
    name: "Unused assignments should be removed",
    description: "A value assigned and then overwritten before anything reads it is a dead store. Remove the useless assignment.",
  },
  S1126: {
    name: "Return of boolean expressions should not be wrapped into an \"if-then-else\" statement",
    description: "An if-else whose branches only return true and false can return its condition directly: shorter, and it says the same thing.",
  },
  S3358: {
    name: "Ternary operators should not be nested",
    description: "Nested ternaries are hard to read. Extract the inner choice into its own statement, or use if-else.",
  },
  S2486: {
    name: "Exceptions should not be ignored",
    description: "An empty catch block hides failures. Handle the error, or make it explicit in the code why ignoring it is safe.",
  },
  S3776: {
    name: "Cognitive Complexity of functions should not be too high",
    description: "Deeply nested branches make a function hard to understand and to change safely. Split it into smaller functions.",
  },
  S3504: {
    name: "Variables should be declared with \"let\" or \"const\"",
    description: "\"var\" is function-scoped and hoisted, which surprises readers. Declare variables with let or const.",
  },
};

/**
 * True when a line holds a ternary nested in either branch: `a ? (b ? c : d) : e` or `a ? b : c ? d : e`. Optional
 * chaining and `??` are dropped first; after that only the `?` and `:` marks matter. A plain scan, linear on any line.
 */
export function hasNestedTernary(line: string): boolean {
  const marks = line.replace(/\?\./g, "").replace(/\?\?=?/g, "").replace(/[^?:]/g, "");
  const doubled = marks.indexOf("??");
  if (doubled !== -1 && marks.includes(":", doubled + 2)) return true;
  const first = marks.indexOf("?");
  const colon = first === -1 ? -1 : marks.indexOf(":", first + 1);
  const second = colon === -1 ? -1 : marks.indexOf("?", colon + 1);
  return second !== -1 && marks.includes(":", second + 1);
}

/** The patterns the simulator can see in added lines. Real SonarQube runs hundreds of rules on the whole file. */
const DETECTORS: readonly { rule: string; severity: string; message: string; effort: string; tags: string[]; matches: (line: string) => boolean }[] = [
  {
    rule: ruleKey("S3504"),
    severity: "MINOR",
    message: "Unexpected var, use let or const instead.",
    effort: "5min",
    tags: ["es2015"],
    matches: (line) => /^\s*var\s+[A-Za-z_$]/.test(line),
  },
  {
    rule: ruleKey("S3358"),
    severity: "MAJOR",
    message: "Extract this nested ternary operation into an independent statement.",
    effort: "5min",
    tags: ["confusing"],
    matches: hasNestedTernary,
  },
];

function send(res: ServerResponse, status: number, body: Json): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

const notFound = (res: ServerResponse, msg: string) => send(res, 404, { errors: [{ msg }] });

/** The lines a commit range adds, with their line numbers in the new file. */
export function addedLines(diff: string): { path: string; line: number; text: string }[] {
  const out: { path: string; line: number; text: string }[] = [];
  let path: string | null = null;
  let next = 0;
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("+++ ")) {
      path = raw === "+++ /dev/null" ? null : raw.replace(/^\+\+\+ b\//, "");
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      next = Number(hunk[1]);
      continue;
    }
    if (path === null || raw.startsWith("--- ")) continue;
    if (raw.startsWith("+")) {
      out.push({ path, line: next, text: raw.slice(1) });
      next++;
    } else if (!raw.startsWith("-") && !raw.startsWith("\\")) {
      next++;
    }
  }
  return out;
}

export async function startSonarSimulator(options: SimulatorOptions): Promise<Simulator> {
  const prefix = options.branchPrefix ?? "night-shift/";
  const fixture: Json[] = (JSON.parse(readFileSync(options.issuesFile, "utf8")) as { issues: Json[] }).issues.map((issue): Json => ({
    ...issue,
    component: `${options.projectKey}:${String(issue.component).slice(String(issue.component).indexOf(":") + 1)}`,
  }));
  const analyses = new Map<string, Analysis>();
  const requests = new Map<string, number>();
  const now = options.now ?? Date.now;
  const mainAnalyzedAt = new Date(now() - 3_600_000).toISOString();

  async function analyze(entry: Analysis): Promise<void> {
    const diff = await git(options.repo, ["diff", "--unified=0", "--no-color", "--no-ext-diff", `${options.baseBranch}...${entry.sha}`], { allowFail: true });
    const found: Detected[] = [];
    for (const added of addedLines(diff.stdout)) {
      for (const detector of DETECTORS) {
        if (!detector.matches(added.text)) continue;
        found.push({
          key: `AZnsSim-${entry.sha.slice(0, 7)}-${found.length + 1}`,
          rule: detector.rule,
          severity: detector.severity,
          type: "CODE_SMELL",
          component: `${options.projectKey}:${added.path}`,
          line: added.line,
          message: detector.message,
          effort: detector.effort,
          tags: detector.tags,
          status: "OPEN",
          creationDate: new Date().toISOString(),
        });
      }
    }
    entry.issues = found;
    entry.analyzedAt = new Date(Math.max(now(), entry.seenAt + options.analysisDelayMs)).toISOString();
  }

  /** Notices new branch tips, as SonarQube notices a push, and starts their analysis. */
  async function refresh(): Promise<void> {
    const refs = await git(options.repo, ["for-each-ref", "--format=%(refname:short) %(objectname)", `refs/heads/${prefix}`], { allowFail: true });
    for (const line of refs.stdout.split("\n")) {
      const [name, sha] = line.trim().split(" ");
      if (!name || !sha) continue;
      const known = analyses.get(name);
      if (known?.sha === sha) continue;
      const entry: Analysis = { sha, seenAt: now(), issues: null, analyzedAt: null };
      analyses.set(name, entry);
      await analyze(entry);
    }
  }

  const ready = (entry: Analysis | undefined): entry is Analysis & { issues: Detected[] } =>
    Boolean(entry && entry.issues && now() >= entry.seenAt + options.analysisDelayMs);

  const pullRequestBranch = (key: string): string | undefined => {
    for (const [k, branch] of options.pullRequests?.() ?? []) if (k === key) return branch;
    return undefined;
  };

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const requestTarget = req.url ?? "/";
    const queryAt = requestTarget.indexOf("?");
    const pathname = queryAt === -1 ? requestTarget : requestTarget.slice(0, queryAt);
    const q = new URLSearchParams(queryAt === -1 ? "" : requestTarget.slice(queryAt + 1));
    requests.set(pathname, (requests.get(pathname) ?? 0) + 1);
    if (req.method !== "GET") return send(res, 405, { errors: [{ msg: "The simulator only answers GET." }] });
    switch (pathname) {
      case "/api/components/show": {
        if (q.get("component") !== options.projectKey) return notFound(res, `Component key '${q.get("component")}' not found`);
        return send(res, 200, { component: { key: options.projectKey, name: `${options.projectKey} (SonarQube simulator)`, qualifier: "TRK" } });
      }
      case "/api/rules/show": {
        const key = q.get("key") ?? "";
        const id = key.startsWith(`${LANGUAGE}:`) ? key.slice(LANGUAGE.length + 1) : "";
        const rule = Object.hasOwn(RULES, id) ? RULES[id] : undefined;
        if (!rule) return notFound(res, `Rule '${key}' not found`);
        return send(res, 200, { rule: { key, name: rule.name, htmlDesc: `<p>${rule.description}</p>` } });
      }
      case "/api/project_pull_requests/list": {
        await refresh();
        const pullRequests: Json[] = [];
        for (const [key, branch] of options.pullRequests?.() ?? []) {
          const entry = analyses.get(branch);
          if (!ready(entry)) continue;
          pullRequests.push({
            key,
            branch,
            base: options.baseBranch,
            status: { qualityGateStatus: entry.issues.length ? "ERROR" : "OK" },
            analysisDate: entry.analyzedAt,
            commit: { sha: entry.sha },
          });
        }
        return send(res, 200, { pullRequests });
      }
      case "/api/project_branches/list": {
        await refresh();
        const branches: Json[] = [
          { name: options.baseBranch, isMain: true, type: "BRANCH", status: { qualityGateStatus: "OK" }, analysisDate: mainAnalyzedAt },
        ];
        for (const [name, entry] of analyses) {
          if (!ready(entry)) continue;
          branches.push({
            name,
            isMain: false,
            type: "BRANCH",
            status: { qualityGateStatus: entry.issues.length ? "ERROR" : "OK" },
            analysisDate: entry.analyzedAt,
            commit: { sha: entry.sha },
          });
        }
        return send(res, 200, { branches });
      }
      case "/api/qualitygates/project_status": {
        const pr = q.get("pullRequest");
        const branch = pr ? pullRequestBranch(pr) : q.get("branch");
        const what = pr ? `pull request '${pr}'` : `branch '${branch}'`;
        if (pr && !branch) return notFound(res, `Component '${options.projectKey}' of ${what} not found`);
        const issues = branch && branch !== options.baseBranch ? analyses.get(branch) : undefined;
        if (branch && branch !== options.baseBranch && !ready(issues)) return notFound(res, `Component '${options.projectKey}' of ${what} not found`);
        const count = issues?.issues?.length ?? 0;
        return send(res, 200, {
          projectStatus: {
            status: count ? "ERROR" : "OK",
            conditions: [{ status: count ? "ERROR" : "OK", metricKey: "new_violations", comparator: "GT", errorThreshold: "0", actualValue: String(count) }],
          },
        });
      }
      case "/api/issues/search": {
        let issues: Json[];
        if (q.get("issues")) {
          const keys = new Set((q.get("issues") ?? "").split(","));
          issues = fixture.filter((issue) => keys.has(String(issue.key)));
        } else if (q.get("pullRequest")) {
          await refresh();
          const pr = q.get("pullRequest") ?? "";
          const entry = analyses.get(pullRequestBranch(pr) ?? "");
          if (!ready(entry)) return notFound(res, `Component '${options.projectKey}' of pull request '${pr}' not found`);
          issues = [...entry.issues];
        } else if (q.get("branch") && q.get("branch") !== options.baseBranch) {
          await refresh();
          const entry = analyses.get(q.get("branch") ?? "");
          if (!ready(entry)) return notFound(res, `Component '${options.projectKey}' of branch '${q.get("branch")}' not found`);
          issues = q.get("inNewCodePeriod") === "true" ? [...entry.issues] : [...fixture, ...entry.issues];
        } else {
          issues = fixture;
        }
        const types = q.get("types")?.split(",");
        const severities = q.get("severities")?.split(",");
        issues = issues.filter((i) => (!types || types.includes(String(i.type))) && (!severities || severities.includes(String(i.severity))));
        const ps = Math.min(500, Number(q.get("ps") ?? 100) || 100);
        const p = Math.max(1, Number(q.get("p") ?? 1) || 1);
        return send(res, 200, { total: issues.length, p, ps, paging: { pageIndex: p, pageSize: ps, total: issues.length }, issues: issues.slice((p - 1) * ps, p * ps) });
      }
      default:
        return notFound(res, `The simulator does not implement ${pathname}.`);
    }
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => send(res, 500, { errors: [{ msg: (error as Error).message }] }));
  });
  let cut = false;
  server.on("connection", (socket) => {
    if (cut) socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    cut: () => {
      cut = true;
      server.closeAllConnections();
    },
    restore: () => {
      cut = false;
    },
    isCut: () => cut,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
