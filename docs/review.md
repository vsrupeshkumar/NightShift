# Which edits should survive a rollback?

Run `npm run drill:review` after `npm ci` with Git and Node 22.18+. The drill creates a temporary Git repo and uses simulated agent labels. It checks the source, delivers a separate candidate and restores a checkpoint from a portable copy. It makes no calls to agent services.

For the interactive version, run `npm run guard` without archive settings. Open the private link, select checkpoint 4, omit checkpoint 2 and rehearse. Choose **Compare fixes**. [Mobile example](img/guard-mobile.png)

| Choice | What survives | Tradeoff |
| --- | --- | --- |
| Keep price.txt | Reviewer's price of 140 and Codex's INR edit. Store cost returns to 100. | All edits on that path survive, including any staged change by the omitted agent. |
| Also remove checkpoint 4 | Codex's INR edit and draft survive. | Reviewer loses their whole checkpoint. |

**Review this plan** runs another rehearsal. Saving the receipt records the evidence locally. Only the CLI can run your trusted test or export a copy. Git verification checks the workspace structure and content. Your application tests determine whether the result behaves as intended.

## Compare real checkpoints

[Set up capture](guard.md) first. Set STILLGONE_STATE and STILLGONE_KEY to your archive directory and key file. Substitute actual checkpoint IDs and paths for the example. Use one labeled writer at a time. Unrecorded sessions cannot be recovered.

```sh
npm run guard -- compare --skip 2 --through 4 --prefer preserve-turns --budget 5
npm run guard -- compare --skip 2 --through 4 --prefer remove-edits --budget 5
```

The search rehearses the original selection, then tries removing the conflicting checkpoint or retaining the conflicting paths. Each trial uses an isolated restore. Equivalent selections run once. A history conflict ends that path. Unchanged results are excluded. Inspect the trace for failures and pending alternatives. The trial budget is 1–8 and a search can miss a better solution.

Preserving turns costs four points per extra checkpoint removed and one per path kept. Removing edits reverses these weights. Lower costs run first. These are explicit preferences, never success probabilities. Without a preference, `--percent 50` assigns the first policy deterministically by checkpoint generation. Use 0 or 100 for a fixed order. Neither order approves anything.

## Review and deliver

```sh
npm run guard -- review --skip 2 --keep price.txt --through 4 --request incident-17
npm run guard -- reviews --watched --offset 0 --count 20
npm run guard -- approve --code CODE --revision 1 --minutes 15
npm run guard -- deliver --code CODE --revision 2 --to ../reviewed --test -- node --test
```

Replace CODE with the returned code. Use the current revision after every change. Pin the same through value and request ID for safe retries. A changed plan needs a new ID. Review requires the latest stable checkpoint. Delivery checks the generation, revision, expiry and workspace signature again under the writer lock. A failed candidate check reopens review and a successful export consumes approval. The optional test runs on disposable copies of the original and candidate with host privileges. Use only trusted programs and projects. The export comes from the sealed copy.

If interrupted, inspect `reviews --code CODE`. For a publishing record use `reconcile --code CODE --revision N`. A matching destination completes the record, a missing destination reopens review and a mismatch requires manual inspection.

Use `edit --actions actions.jsonl` for up to 64 operations in one transaction. Replace the sample code and revisions. A rejected line cancels the batch. Keep plaintext input files private and omit secrets.

```json
{"code":"0123456789ab","revision":1,"op":"note","text":"Check the staged price too."}
{"code":"0123456789ab","revision":2,"op":"note","reply":2,"text":"Verified both layers."}
```

Other operations are watch, mute, cancel and approve. Notes reopen approved reviews. Run `check` then `inbox` to see watched health changes. The encrypted local catalog holds up to 512 reviews, accepts edits below 128 events per review and keeps the latest 256 notices. Anyone with archive and key access is an owner. Review is optional. Direct rollback remains available.

## Control load and storage

```sh
npm run guard -- policy --agent Claude --strategy bucket --capacity 3 --interval 60
npm run guard -- policy --agent Claude
npm run guard -- report --after 0 --through 4 --top 10
npm run guard -- pack --to ../portable
npm run guard -- unpack --state ../portable --id 3 --to ../restored
```

Choose window for a rolling interval, bucket for continuous refill, blocked to stop new turns or off to remove the policy. Limits cover begin and run. Closing a turn and protecting outside changes remain available. Browser quotas are separate per local lab, with 12 preview credits per minute and 4 comparison requests per rolling minute. One worker runs with four waiting slots. HTTP 429 supplies Retry-After.

The report uses an in-memory SQLite projection. Pass nextAfter as --after with the same --through to continue the turn list. Byte counts attribute full snapshots to their producing agent. They measure storage, not lines authored.

Pack creates a separate encrypted copy of checkpoint data. Keep the key separately. Manifest and chunks must stay together. Deduplication compares actual bytes before reuse. A shared chunk loss can affect several checkpoints. Keep the original Vault volumes and catalog for redundancy, policies and review history. Overhead can exceed savings for small projects.

## Engineering concepts applied

The exercises inform one recovery workflow. The table identifies the specific concepts reused and the limits of each adaptation.

| Project | StillGone application |
| --- | --- |
| Rate Limiter | Sliding window and integer token credits per client and resource in admission.ts |
| Comments & Replies | Revision-linked notes in review.ts |
| URL Shortener Service | Collision-resolved short review codes for local lookup |
| Reservation Service Incident | Interrupted publication reconciliation against actual checkout contents |
| File Deduplication | Digest buckets with exact byte comparison in pack.ts |
| Feature flag | Deterministic percentage assignment for search order |
| Image Transform Pipeline | Bounded FIFO scheduling and isolated worker failures |
| Loan Lifecycle & Balance Management | Explicit approval states and credit consumption |
| Return Risk Assessment | Flags for dropped work, exceptions, rewritten commits and storage health |
| Comment Moderation | Note length, control character and sensitive pattern checks |
| Retry-Safe Issue Service | Request IDs, stale revision rejection and pagination |
| Personalized Movie Recommendation | Preference-based ranking of verified alternatives |
| Keyword and User Blocking | Sensitive note rejection and per-agent start blocking |
| Persistent Private Watchlists | Encrypted local review subscriptions |
| Password Reset | Expiring, single-use approvals invalidated by revision changes |
| Payment Reconciliation | Match publication intent to a verified workspace signature |
| Scheduled Banking Ledger | Time-based replenishment and ordered review events |
| Streaming Stack Trace Processor | Contiguous turn compression and resume cursor |
| Reliable Tool-Calling Agent | Bounded trials, normalized plan deduplication and in-flight retry sharing |
| Actor Follows and Notifications | Watched health transitions with repeated-state suppression |
| Inventory API | Unique codes and optimistic version checks under a writer lock |
| Return Approval Engine | Strict flat JSON actions with line-specific errors |
| Event Recommendation System | Conflict-dependent filtering and alternative ranking |
| Apparel Shopping Cart | Ordered, deduplicated selections and isolated rehearsal copies |
| Currency Conversion | Weighted path search over alternative rollback decisions |
| Payment Validation | Strict command combinations and approval readiness checks |
| Payments API | Durable review records and transactional SQLite reporting projection |
| Transactions List | Watched and agent filters with bounded output |
| Shipping Cost | Additive integer costs for checkpoint and path decisions |
| Sales Reporting | Parameterized aggregates and bounded leaderboards in report.ts |
| Aggregate Transactions | Group checkpoint totals by agent and turn |
| HTTP Redirect Handling | Reject browser redirects before forwarding a local request |
| Split the Bill (intro) | Attribute snapshot storage to each agent in the report |
