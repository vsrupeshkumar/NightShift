# Architecture

Night Shift is a Node.js 22 command-line program written in TypeScript, which Node runs directly. It uses two packages
from Future AGI's Omega: `@future-agi/omega-core` for workflows, the durable journal, model providers and subagents,
and `@future-agi/omega-memory` for the trust ledger. Its only other dependency at run time is git.

## Processes

```text
night-shift start
└── Supervisor (src/supervisor.ts)           restarts the crew if it dies; pulls the plug in drills
    └── crew process: start --worker         its own process group, so a drill's SIGKILL takes all of it
        ├── git, and the project's tests     run by the Inspector in a worktree
        └── Tirion                           an Omega subagent: CommandSubagentRunner in a LocalSandbox
```

`night-shift serve`, the control room, is a process of its own, apart from the crew: it reads the files the crew writes
and appends to the Night Orders ledger, and never talks to the crew directly ([below](#the-control-room)).

The Supervisor gives each crew process the night's id, so a restarted crew resumes the same night and never starts a
second one. A crew holds `.nightshift/crew.lock`, and a restart takes the lock over once its holder's pid is gone. If the
crew exits unexpectedly more than five times in 30 minutes, the Supervisor gives up rather than loop all night.

## A night

`runNight` (src/night.ts) moves through a sequence of phases, saving `state.json` after every change:

1. **planning**: resolve the base commit (the remote's branch after a fetch), run the tests on it (a red base stops
   the night), read the waiting Night Orders and the open issues from SonarQube, and let the planner (src/planner.ts)
   pick tonight's within the risk budget, the per-file cap and the trust ledger's bench. Orders come first.
2. **working**: one Omega workflow run per attempt per issue (src/workflow.ts). If the gate fails, or SonarSource's
   rules on this machine turn the change down, a repair attempt follows, while attempts and time remain. Between
   issues, fixes held while the line was down go out; with only held fixes left, the crew waits for the line.
3. **patrol**: until `night.end`, re-check gates still pending, notice PRs that people merged or closed, and ask
   SonarQube whether merged fixes are gone from the main branch.
4. **reporting**: Night Orders the night did not carry out go back to waiting, then the Scribe writes the SBAR
   handover (src/report.ts, src/report-html.ts), which can be delivered to Slack or Discord (src/deliver.ts).
5. **done**.

## One attempt: an Omega workflow

`buildFixWorkflow` defines the workflow with `defineWorkflow`, and `AgentWorkflowRunner` runs it with an `OmegaRuntime`
and a journal in `FileOmegaDurableTaskJournalStore`:

| Step | Kind | Actor | Does |
|---|---|---|---|
| brief | `toolStep` | Dispatcher | Writes Tirion's brief: the issue and its rule, or the Night Order in the person's words; the code around it, what SonarQube found last time, and the limits |
| fix | `toolStep` | Fixer | Resets the worktree to the attempt's start commit, then runs Tirion headless (`--prompt-permission-mode fail-on-ask --format result-json`) with an allow-listed environment |
| inspect | `toolStep` | Inspector | Scope guard, then the tests, compared with the base's result, then SonarSource's rules (`eslint-plugin-sonarjs`) on the base and the change, on this machine |
| explain | `agentStep` | Scribe | Explains the change for the reviewer, through the configured model or the offline writer |
| commit | `toolStep` | Courier | One commit per attempt, with `Night-Shift-Run` and `Night-Shift-Issue` (or `Night-Shift-Order`) trailers |
| publish | `toolStep` | Courier | Pushes, then opens or updates the draft PR. Local mode keeps the branch local |
| gate | `toolStep`, read-only | Inspector | Polls SonarQube's quality gate for that PR or branch until it is judged at the expected SHA |
| record | `toolStep` | Dispatcher, Courier | Writes the receipt, records the verdict in the trust ledger, and marks the PR ready (and turns on auto-merge, when that is enabled) only if the gate passed |

Every tool is annotated `idempotent`, and `gate` is also `readOnly`. The runner writes a checkpoint after each step,
and a restart calls `AgentWorkflowRunner.resume()` with the last checkpoint.

## Crash safety, step by step

Reading Omega 1.2.0's source shows what the journal guarantees. `runWorkflowToolNodeJournaled` saves a `started`
record, runs the tool, and saves `succeeded` before it returns. On resume, a step with a `succeeded` record is replayed
from the journal, and the tool does not run again. A step whose record is still `started` belongs to a tool that is
idempotent or read-only, so Omega simply runs it again, and that leaves a window: the work is done, but the journal
does not know it yet. Agent steps are not journaled at all; only the tool calls inside them are.

Night Shift closes those windows with two more layers:

| The plug is pulled… | What happens on restart | Proven by |
|---|---|---|
| while a step's work is running | The step runs again from the start. It is idempotent: the fix resets its worktree, a commit is made only once, the push is of the same SHA, and an existing PR is looked up before a new one is opened | drill 1 (mid-fix), drill 3 (mid-gate) |
| after the work, before its result is saved | The same as above | `--park-at work:<step>` |
| after the result is saved, before Omega's journal records it | The saved result in `steps/<key>-a<n>/<step>.json` is handed back; the work does not run again | drill 4 (`saved:publish`) |
| after Omega's journal records the step, before the checkpoint | Omega replays the step from its journal; the work does not run again | drill 2 (`journaled:commit`) |
| after the Scribe answered, during its agent step | The Scribe's saved answer for the attempt, keyed by a hash of the messages, is handed back | the same saved-result mechanism as the tool steps; no drill stops exactly there |

`effects.jsonl` gets a `start` line when a step's work begins, a `finish` line when its result is saved, and a
`replay` line (`by: journal` or `by: step-result`) when a finished step is handed back. `effectStats` (src/state.ts)
reads the lines in order for each run and step:

- a `start` after the step finished means a **finished step was repeated**. This is the claim that must stay at 0;
- a `start` while an earlier `start` is still open means a **cut-off step was run again**, which is expected and safe.

`--park-at <point>:<step>` lets a drill stop a crew at an exact instant (`work`, `saved` or `journaled`) so the
Supervisor can pull the plug there. The demo's four drill plans live in `DEMO_DRILLS` (src/demo/demo.ts).

## The line

The `Lineman` (src/lineman.ts) watches every call to SonarQube and GitHub. A call that cannot reach the other side (a
refused connection, a DNS failure, a timeout, a 502/503/504) opens an outage in `state.json`, dated from when the call
began; an answer of any kind, even a 404, closes it. While the line is down, calls fail at once with `LineDownError`
instead of sitting through retries, except one every 10 seconds, which probes `/api/server/version` first.

| Without the line… | The crew |
|---|---|
| planning | Plans from SonarQube's last answer in `.nightshift/sonar-cache/` (`ResilientSonar`, src/offline.ts), after the analyzer drops the issues it no longer finds; with no snapshot, the analyzer finds the issues in the base checkout. Rule descriptions come from the cache, then from the analyzer's own docs |
| fix | Adds `offline.tirionArgs` to Tirion's arguments, such as a local model's provider profile |
| inspect | Unchanged: the scope guard, the tests and SonarSource's rules all run on this machine |
| publish, gate | The commit stays on its local branch and the item is **held** |

`releaseHeld` (src/release.ts) runs before each issue, at the start of each patrol, and once only held fixes are left
(the crew then waits for the line, probing after 1 s, 2 s, 4 s and so on, up to once a minute, until the night ends). It
pushes each held commit, opens or finds its PR, and waits for SonarQube's gate as the gate step does. A failed gate
writes SonarQube's findings into the attempt and queues the issue for a repair. On patrol, the gate is asked once. After
the night, `night-shift sync` (src/sync.ts) does the same without repairs, patrols once, rebuilds the report and posts
the summary again where posting had failed.

`npm run demo:cable` cuts the simulator's connections from the demo's process, so the crew, in its own process, finds
out the way it would on a real night.

## Night Orders

A Night Order is a task a person leaves in plain words for one file (`night-shift order`, src/orders.ts). Orders are
kept in `.nightshift/orders.jsonl`, an append-only ledger of events: `add`, `cancel`, `plan`, `skip` and `return`. Reading
it folds the events into each order's state (waiting, planned for a night, or cancelled); an order's number is its
place among the `add` lines. Nothing is ever rewritten, so a kill mid-write loses at most the last line, which the
reader skips.

At planning, each waiting order (and any this night already planned, after a restart) becomes a synthetic issue: rule
`nightshift:order`, key `order-<n>`, severity MAJOR, 15 minutes, so 4 risk points. The planner takes orders first,
oldest first, past the rule filters, the trust ledger's bench and the issue history, but not past the path rules, the
protected paths, a missing file, the per-file cap, `budget.maxFixes` or the risk budget. The plan is written to the
ledger before the night's state, and an order cancelled in between is dropped from the night.

In the workflow, an order changes only what the person's words call for:

| Part | For an order |
|---|---|
| brief | "Carry out one Night Order", the person's words and when they were written; the top of the file when no line is given |
| fix | Tirion's `--prompt` asks it to carry out the order, not to fix a SonarQube issue |
| inspect | SonarSource's rules must find nothing new in the change; there is no issue to see gone |
| commit, receipt, PR | Name the order and its number; no SonarQube link |
| record | The trust ledger ignores the verdict: an order is not a rule |

If the Dispatcher cannot get the night's issues at all, SonarQube's snapshot and the analyzer included, and orders are
waiting, the night goes ahead on the orders alone (`plan.source` is `orders`). At reporting, orders that were not
started, or ended in an error of the crew's own, return to waiting with the reason; a rejected or failed change stays
with its night.

## Trust

`TrustLedger` (src/trust.ts) stores verdicts in Omega's `FileMemoryStore`, so the ledger outlives any one night. A
rule's trust is the mean of Beta(1 + good, 1 + bad) over each issue's latest verdict. It is shown in the report with
an 80% range. The planner benches a rule after `rules.benchAfter` judged attempts with trust below `rules.benchBelow`.
Night Orders never enter the ledger.

## The control room

`night-shift serve` (src/serve.ts) is an HTTP server from `node:http`, bound to 127.0.0.1, with no dependency. For each
`/api/state` request it reads the current night's `state.json`, the end of `events.jsonl` (the last 40 events, from at
most its last 64 KB), `drills.jsonl` and the orders ledger, and turns them into one view: the phase, the line, the
crew's processes and restarts, counts by outcome, and each item with its status, its branch or pull request (only an
`https://` link is passed on) and its receipt. The page (src/control-room/) asks for that view every 3 seconds while it
is visible, and redraws a section only when its part of the view has changed. It builds every element with
`createElement` and `textContent`.

The control room writes to one file: `.nightshift/orders.jsonl`, through the same `leaveOrder` and `cancelOrder` as
`night-shift order`. An order left in the browser meets the same checks (a file in the repository, inside
`rules.include`, not protected) and the same ledger rules (append-only; a cancel only while the order waits), and the
Dispatcher plans it at the next night as if it came from the command line. The form's file suggestions come from
`git ls-files`, filtered by the same rules, cached for 30 seconds and capped at 2,000 files.

Every request passes these checks, in order:

| Check | Applies to | Refusal |
|---|---|---|
| The `Host` header is `127.0.0.1:<port>` or `localhost:<port>`, so a domain pointed at this machine (DNS rebinding) gets nothing | Every request | 421 |
| The cookie holds the room's key, compared as SHA-256 digests with `timingSafeEqual`. `GET /?key=<key>` sets it (`HttpOnly; SameSite=Strict`) and answers 303 to `/`, so the key leaves the address bar | Everything but `/` and the page's own script and style | 401: the lock page, or a JSON error from `/api/` |
| `Content-Type: application/json` | `POST` | 415 |
| `Sec-Fetch-Site` is `same-origin` or `none`, and `Origin`, when sent, is the room's own | `POST` | 403 |
| `X-Night-Shift-Token` matches the token in the page's `<meta>` tag, a SHA-256 hash made from the key, so only a page served to the key's holder has it | `POST` | 403 |
| The body is at most 4 KB | `POST` | 413 |

The token and the `Origin` checks matter because cookies ignore ports: a page that another program serves on
127.0.0.1, on another port, is the same site, and a `SameSite=Strict` cookie goes with its requests. It cannot read the
room's answers, which carry no CORS headers, and it cannot get the token.

Every answer carries `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`,
`Cache-Control: no-store`, and same-origin opener and resource policies. The page's Content Security Policy is
`default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'`, with `base-uri`,
`form-action` and `frame-ancestors` set to `'none'`; it has no inline script or style, and the browser test fails on
any violation. The morning report keeps its inline styles and inline fonts (`font-src data:`) and is served with no script allowed. The page's three typefaces (EB Garamond, Figtree, Geist Mono, under the SIL Open Font License, in `src/control-room/fonts/`) come from `/fonts/<name>.woff2`, which needs no key, so the locked page has them too; nothing is fetched from the internet. A receipt's route
admits one file name, with no slash and no leading dot, from the night's receipts folder. The night log is served from
its last 512 KB.

`night-shift demo --serve` starts the same server in the demo's process, on the demo's throwaway config, before the
crew starts, and keeps it open after the night until Ctrl+C.

## Modules

| File | Role |
|---|---|
| `cli.ts` | Commands, flags, exit codes; loads `.env` when run as a program |
| `config.ts` | Defaults, detected values, the config file, environment overrides, validation, secrets, Vortex variables |
| `detect.ts` | Reads the target repository: GitHub name and base branch from git, the SonarQube project, setup and test commands from the lockfile or build file |
| `init.ts` | `night-shift init`: writes `nightshift.config.json` and a `.env` of empty keys from what `detect.ts` found, and lists the keys and the pages to get them |
| `supervisor.ts` | The crew's parent: restarts, drills, crash-loop limit |
| `night.ts` | The night's phases, the work loop, repairs, the patrol |
| `workflow.ts` | The eight-step Omega workflow, saved step results, the Scribe's cached answers |
| `planner.ts` | Which orders and issues tonight, and why the rest wait |
| `orders.ts` | The Night Orders ledger: leaving, cancelling, planning and returning orders, and their synthetic issues |
| `tirion.ts` | Tirion's arguments, environment allow-list, exit-code meaning, result parsing |
| `inspector.ts` | Scope guard and test runs |
| `git.ts` | Worktrees, commit-once, push, diffs |
| `github.ts` | Pull requests, labels, ready for review, auto-merge. It has no merge call |
| `sonar.ts` | SonarQube Web API: issues, rules, gates for a branch or PR, issue states |
| `analyzer.ts` | SonarSource's rules on this machine (`eslint-plugin-sonarjs`): findings for a file, a change checked against its base |
| `lineman.ts`, `offline.ts`, `release.ts`, `sync.ts` | The line: outages and fast failure, SonarQube's snapshot and the analyzer as stand-ins, releasing held fixes, `night-shift sync` |
| `trust.ts` | The trust ledger on Omega memory |
| `model.ts` | The Scribe: a model through Omega's provider registry, with the offline writer as a fallback |
| `report.ts`, `report-html.ts`, `receipt.ts` | The handover, its HTML one-pager, receipts and PR bodies |
| `state.ts` | Night state, file layout, the lock, the effects and drills ledgers |
| `park.ts` | Drill points for `--park-at` |
| `deliver.ts`, `log.ts`, `doctor.ts`, `util.ts` | Webhooks, the night log, setup checks, helpers |
| `serve.ts`, `control-room/` | The control room: its server, the view of the night, the order routes, and the page's HTML, script and style |
| `demo/` | The SonarQube simulator, the scripted Tirion stand-in and the demo runner |
