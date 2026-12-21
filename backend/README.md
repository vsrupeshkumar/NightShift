# NightShift review desk

This Cloudflare Worker runs behind Sites sign-in. It uses D1 to remember a visitor’s selected public repository, preferred sort order and personal review checkmarks. It reads up to 50 recently updated pull requests directly from GitHub and stores no GitHub access token. The participants are the authors of those PRs. Progress measures the signed-in visitor’s reviews of each author's PRs. It does not measure contributor performance.

Queue A sorts by creation time, oldest first. Queue B sorts by update time, newest first. Both put unreviewed work first. Changing the order never resets progress. A new head commit reopens the item. The checkmark records a personal review only. It does not approve, merge, or modify GitHub pull requests.

## Shared reviews

The landing page is public. Sign in with ChatGPT, open **Teams**, then choose a team name and a display name. The owner can share public GitHub repositories and generate invitation codes. Give one code privately to each teammate. In **Teams**, the recipient enters their own display name and the code, then chooses **Join team**. Codes are usable once for 24 hours. An owner can revoke all unclaimed invitations.

Use **Claim review** to take an unassigned pull request. Only the claimant can complete, reopen or release it. **Refresh team** loads the latest assignments and GitHub revisions. Team progress counts current assignments and completions in the selected repository, grouped by reviewer. Removing a teammate or leaving a team clears that member’s assignments. Personal review records, email addresses and sign-in identifiers are never included in the team directory.

The project switcher and queue order remember the last selection on this device. Registration, memberships, projects and review progress persist in D1. A failed GitHub request does not erase team membership. GitHub access remains read-only.

## Run locally

Use Node 22.18+ and run `npm run dev` inside this folder. Open http://127.0.0.1:4173. This preview runs as a single test identity with an in-memory SQLite database that resets on restart. Never expose the preview server publicly.

Run `npm test` for deterministic integration tests. Run `LIVE=1 npm test` to include reads against the public NightShift repository. GitHub anonymous rate limits apply. For a manual check, load a repo, open a PR, mark it reviewed, switch queues, reload and undo the review.

## Hosting

The production entry point is `worker/index.js`. The Sites gateway sets the authenticated identity. Never deploy the worker directly behind a proxy that trusts caller-supplied identity headers. To build a new Sites project supply its own `.openai/hosting.json` containing `{"project_id":"YOUR_SITE_ID","d1":"DB"}`. Run `npm run build` and publish with the ordered schema migrations in `drizzle/`. Public visitors can access the landing page. Every data route requires an authenticated visitor. No deployment credentials belong in this repository.

This service does not run arbitrary repository code. For the separate maintenance crew, see the NightShift CLI setup in the main README.
