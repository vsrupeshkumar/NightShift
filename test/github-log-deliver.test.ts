import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { deliverSummary, deliveryTargets } from "../src/deliver.ts";
import { GitHubClient, GitHubError } from "../src/github.ts";
import { makeRedactor, NightLog } from "../src/log.ts";
import { fakeServer, json, tempDir } from "./helpers.ts";

const pr = { number: 7, html_url: "https://github.com/acme/shop/pull/7", node_id: "PR_7", state: "open", merged: false, merged_at: null, draft: true, head: { sha: "abc", ref: "night-shift/n/S1-x" } };

describe("GitHub client", () => {
  test("finds, opens and updates pull requests over REST, and marks one ready over GraphQL", async () => {
    const server = await fakeServer((request, response) => {
      if (request.method === "GET" && request.path === "/repos/acme/shop/pulls") return json(response, 200, request.query.get("head") === "acme:night-shift/n/S1-x" ? [pr] : []);
      if (request.method === "GET" && request.path === "/repos/acme/shop/pulls/7") return json(response, 200, { ...pr, state: "closed", merged: true, merged_at: "2026-12-17T09:00:00Z" });
      if (request.method === "POST" && request.path === "/repos/acme/shop/pulls") return json(response, 201, pr);
      if (request.method === "PATCH" && request.path === "/repos/acme/shop/pulls/7") return json(response, 200, pr);
      if (request.method === "POST" && request.path === "/repos/acme/shop/issues/7/labels") return json(response, 200, []);
      if (request.method === "POST" && request.path === "/graphql") {
        const body = JSON.parse(request.body) as { query: string };
        return json(response, 200, body.query.includes("enablePullRequestAutoMerge") ? { errors: [{ message: "Auto-merge is not allowed" }] } : { data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } });
      }
      json(response, 404, { message: "Not Found" });
    });
    after(() => server.close());
    const github = new GitHubClient({ repo: "acme/shop", token: "ghp_test", apiUrl: server.url });
    const found = await github.findByHead("night-shift/n/S1-x");
    assert.deepEqual(found, { number: 7, url: pr.html_url, nodeId: "PR_7", state: "open", merged: false, mergedAt: null, draft: true, headSha: "abc", headRef: "night-shift/n/S1-x" });
    assert.equal(await github.findByHead("other"), null);
    assert.equal((await github.get(7)).merged, true);
    assert.equal((await github.create({ title: "t", body: "b", head: "night-shift/n/S1-x", base: "main", draft: true })).number, 7);
    await github.updateBody(7, "new body");
    await github.addLabels(7, ["night-shift"]);
    await github.markReady("PR_7");
    await assert.rejects(github.enableAutoMerge("PR_7"), /Auto-merge is not allowed/);
    const create = server.requests.find((r) => r.method === "POST" && r.path === "/repos/acme/shop/pulls");
    assert.equal(create?.headers.authorization, "Bearer ghp_test");
    assert.deepEqual(JSON.parse(create?.body ?? "{}"), { title: "t", body: "b", head: "night-shift/n/S1-x", base: "main", draft: true });
    await assert.rejects(new GitHubClient({ repo: "acme/none", token: "t", apiUrl: server.url }).get(1), (error: unknown) => error instanceof GitHubError && error.status === 404);
  });
});

describe("night log", () => {
  test("writes a human line and an event, with secrets masked in both", () => {
    const dir = tempDir();
    const redact = makeRedactor({ SONAR_TOKEN: "sq-super-secret", PATH: "/usr/bin", SHORT_TOKEN: "abc" }, ["ghp_extra_secret", null]);
    const log = new NightLog({ humanFile: join(dir, "h.log"), eventsFile: join(dir, "e.jsonl"), redact, now: () => new Date(2026, 11, 17, 1, 2, 3) });
    log.line("Courier", "pushed with sq-super-secret and ghp_extra_secret on /usr/bin", "pushed", { token: "sq-super-secret" });
    log.banner("On shift");
    const human = readFileSync(join(dir, "h.log"), "utf8");
    assert.match(human, /^01:02:03 {2}Courier {5}pushed with \*\*\* and \*\*\* on \/usr\/bin$/m);
    assert.match(human, /======== On shift ========/);
    const event = JSON.parse(readFileSync(join(dir, "e.jsonl"), "utf8").trim()) as { actor: string; kind: string; data: { token: string } };
    assert.equal(event.actor, "Courier");
    assert.equal(event.kind, "pushed");
    assert.equal(event.data.token, "***");
    assert.doesNotMatch(readFileSync(join(dir, "e.jsonl"), "utf8"), /super-secret/);
  });
});

describe("delivery", () => {
  test("only https webhook URLs count as targets", () => {
    assert.deepEqual(deliveryTargets({ SLACK: "https://hooks.example/1", DISCORD: "http://insecure" }, "SLACK", "DISCORD"), { slack: "https://hooks.example/1", discord: null });
  });

  test("posts to each configured webhook once, and never names the URL in a failure", async () => {
    const server = await fakeServer((request, response) => (request.path === "/slack" ? json(response, 200, {}) : json(response, 500, {})));
    after(() => server.close());
    const long = "x".repeat(3000);
    const result = await deliverSummary({ slack: `${server.url}/slack`, discord: `${server.url}/discord` }, long);
    assert.deepEqual(result, { slack: "sent", discord: "failed: HTTP 500" });
    const discord = JSON.parse(server.requests.find((r) => r.path === "/discord")?.body ?? "{}") as { content: string; allowed_mentions: unknown };
    assert.ok(discord.content.length <= 2000);
    assert.deepEqual(discord.allowed_mentions, { parse: [] });
    assert.deepEqual(await deliverSummary({ slack: null, discord: null }, "hi"), { slack: "skipped", discord: "skipped" });
    const unreachable = await deliverSummary({ slack: "http://127.0.0.1:9/never", discord: null }, "hi");
    assert.match(unreachable.slack, /^failed: /);
    assert.doesNotMatch(unreachable.slack, /127\.0\.0\.1/);
  });
});
