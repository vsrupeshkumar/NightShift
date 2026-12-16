import { trimTrailingSlashes } from "./util.ts";

export interface PullRequestInfo {
  readonly number: number;
  readonly url: string;
  readonly nodeId: string;
  readonly state: "open" | "closed";
  readonly merged: boolean;
  readonly mergedAt: string | null;
  readonly draft: boolean;
  readonly headSha: string;
  readonly headRef: string;
}

export class GitHubError extends Error {
  override readonly name = "GitHubError";
  readonly status: number | null;
  constructor(message: string, status: number | null) {
    super(message);
    this.status = status;
  }
}

export interface GitHubOptions {
  /** `owner/name`. */
  readonly repo: string;
  readonly token: string;
  readonly apiUrl?: string;
  readonly timeoutMs?: number;
}

type Json = Record<string, unknown>;

function toPullRequest(raw: Json): PullRequestInfo {
  const head = (raw.head ?? {}) as Json;
  return {
    number: Number(raw.number),
    url: String(raw.html_url ?? ""),
    nodeId: String(raw.node_id ?? ""),
    state: raw.state === "closed" ? "closed" : "open",
    merged: Boolean(raw.merged) || typeof raw.merged_at === "string",
    mergedAt: typeof raw.merged_at === "string" ? raw.merged_at : null,
    draft: Boolean(raw.draft),
    headSha: String(head.sha ?? ""),
    headRef: String(head.ref ?? ""),
  };
}

/** The Courier's GitHub: open and find pull requests, label them, and mark them ready. It has no merge call. */
export class GitHubClient {
  private readonly options: Required<GitHubOptions>;
  private readonly owner: string;

  constructor(options: GitHubOptions) {
    this.options = { apiUrl: "https://api.github.com", timeoutMs: 30_000, ...options };
    this.owner = options.repo.split("/")[0] ?? "";
  }

  private async request(method: string, path: string, body?: unknown): Promise<Json | Json[]> {
    const response = await fetch(`${trimTrailingSlashes(this.options.apiUrl)}${path}`, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${this.options.token}`,
        "x-github-api-version": "2022-11-28",
        "user-agent": "night-shift",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(this.options.timeoutMs),
    }).catch((error: unknown) => {
      throw new GitHubError(`GitHub did not answer ${method} ${path}: ${(error as Error).message}`, null);
    });
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { message: text.slice(0, 200) };
    }
    if (!response.ok) {
      const message = (parsed as Json | null)?.message ?? response.statusText;
      throw new GitHubError(`GitHub answered ${response.status} on ${method} ${path}: ${String(message)}`, response.status);
    }
    return parsed as Json | Json[];
  }

  private async graphql(query: string, variables: Json): Promise<Json> {
    const result = (await this.request("POST", "/graphql", { query, variables })) as Json;
    const errors = result.errors as { message?: string }[] | undefined;
    if (errors?.length) throw new GitHubError(`GitHub GraphQL: ${errors.map((e) => e.message).join("; ")}`, 200);
    return (result.data ?? {}) as Json;
  }

  async findByHead(branch: string): Promise<PullRequestInfo | null> {
    const query = new URLSearchParams({ head: `${this.owner}:${branch}`, state: "all", per_page: "10" });
    const list = (await this.request("GET", `/repos/${this.options.repo}/pulls?${query.toString()}`)) as Json[];
    const open = list.map(toPullRequest).sort((a, b) => Number(b.state === "open") - Number(a.state === "open") || b.number - a.number);
    return open[0] ?? null;
  }

  async get(number: number): Promise<PullRequestInfo> {
    return toPullRequest((await this.request("GET", `/repos/${this.options.repo}/pulls/${number}`)) as Json);
  }

  async create(input: { title: string; body: string; head: string; base: string; draft: boolean }): Promise<PullRequestInfo> {
    return toPullRequest((await this.request("POST", `/repos/${this.options.repo}/pulls`, input)) as Json);
  }

  async updateBody(number: number, body: string): Promise<void> {
    await this.request("PATCH", `/repos/${this.options.repo}/pulls/${number}`, { body });
  }

  async addLabels(number: number, labels: readonly string[]): Promise<void> {
    if (labels.length === 0) return;
    await this.request("POST", `/repos/${this.options.repo}/issues/${number}/labels`, { labels });
  }

  async markReady(nodeId: string): Promise<void> {
    await this.graphql("mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } } }", { id: nodeId });
  }

  /** Opt-in only. GitHub merges when the branch's required checks, SonarQube's among them, pass. */
  async enableAutoMerge(nodeId: string): Promise<void> {
    await this.graphql(
      "mutation($id: ID!) { enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: SQUASH }) { pullRequest { number } } }",
      { id: nodeId },
    );
  }
}
