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

The Supervisor gives each crew process the night's id, so a restarted crew resumes the same night and never starts a
second one. A crew holds `.nightshift/crew.lock`, and a restart takes the lock over once its holder's pid is gone. If the
crew exits unexpectedly more than five times in 30 minutes, the Supervisor gives up rather than loop all night.

## A night

`runNight` (src/night.ts) moves through a sequence of phases, saving `state.json` after every change:

1. **planning**: resolve the base commit (the remote's branch after a fetch), run the tests on it (a red base stops
   the night), read open issues from SonarQube, and let the planner (src/planner.ts) pick tonight's within the risk
   budget, the per-file cap and the trust ledger's bench.
2. **working**: one Omega workflow run per attempt per issue (src/workflow.ts). If the gate fails, or SonarSource's
   rules on this machine turn the change down, a repair attempt follows, while attempts and time remain. Between
   issues, fixes held while the line was down go out; with only held fixes left, the crew waits for the line.
3. **patrol**: until `night.end`, re-check gates still pending, notice PRs that people merged or closed, and ask
   SonarQube whether merged fixes are gone from the main branch.
4. **reporting**: the Scribe writes the SBAR handover (src/report.ts, src/report-html.ts), which can be delivered to
   Slack or Discord (src/deliver.ts).
5. **done**.

## One attempt: an Omega workflow

`buildFixWorkflow` defines the workflow with `defineWorkflow`, and `AgentWorkflowRunner` runs it with an `OmegaRuntime`
and a journal in `FileOmegaDurableTaskJournalStore`:

| Step | Kind | Actor | Does |
|---|---|---|---|
| brief | `toolStep` | Dispatcher | Writes Tirion's brief: the issue, the code around it, the rule, what SonarQube found last time, and the limits |
| fix | `toolStep` | Fixer | Resets the worktree to the attempt's start commit, then runs Tirion headless (`--prompt-permission-mode fail-on-ask --format result-json`) with an allow-listed environment |
| inspect | `toolStep` | Inspector | Scope guard, then the tests, compared with the base's result, then SonarSource's rules (`eslint-plugin-sonarjs`) on the base and the change, on this machine |
| explain | `agentStep` | Scribe | Explains the change for the reviewer, through the configured model or the offline writer |
| commit | `toolStep` | Courier | One commit per attempt, with `Night-Shift-Run` and `Night-Shift-Issue` trailers |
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

## Trust

`TrustLedger` (src/trust.ts) stores verdicts in Omega's `FileMemoryStore`, so the ledger outlives any one night. A
rule's trust is the mean of Beta(1 + good, 1 + bad) over each issue's latest verdict. It is shown in the report with
an 80% range. The planner benches a rule after `rules.benchAfter` judged attempts with trust below `rules.benchBelow`.

## Modules

| File | Role |
|---|---|
| `cli.ts` | Commands, flags, exit codes; loads `.env` when run as a program |
| `config.ts` | Defaults, the config file, environment overrides, validation, secrets, Vortex variables |
| `supervisor.ts` | The crew's parent: restarts, drills, crash-loop limit |
| `night.ts` | The night's phases, the work loop, repairs, the patrol |
| `workflow.ts` | The eight-step Omega workflow, saved step results, the Scribe's cached answers |
| `planner.ts` | Which issues tonight, and why the rest wait |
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
| `demo/` | The SonarQube simulator, the scripted Tirion stand-in and the demo runner |
