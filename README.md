# Night Shift

[![CI](https://github.com/victrvondoom/Night-Shift/actions/workflows/ci.yml/badge.svg)](https://github.com/victrvondoom/Night-Shift/actions/workflows/ci.yml)

**A crew of AI agents that works through your SonarQube issues, and the chores you leave it in plain words, while you
sleep.** Omega runs the crew and keeps its place on disk. Tirion makes each change. SonarQube's quality gate judges
every pull request. In the morning, a person reads one handover and merges what they like.

Built for the WeMakeDevs hackathon *Night Shift: Build AI agents that work while you sleep*.

## See a whole night in about a minute, with no keys

```bash
npm ci
npm run demo         # one night, in about 30 seconds
npm run demo:plug    # the same night with the plug pulled four times, about 45 seconds
npm run demo:cable   # the same night with the line to SonarQube cut after the first fix, about 30 seconds
npm run demo -- --serve   # the same night, with a link to watch it in your browser
```

The demo starts a local SonarQube simulator and a scripted Tirion stand-in, then lets the real crew loose on
[`examples/patient`](examples/patient): a small shop module with seven open SonarQube issues, and one
[Night Order](#leave-the-crew-a-night-order) a teammate left for the crew. Everything except SonarQube and Tirion is the
code a real night runs, including Omega's workflow, git worktrees, the tests, gate polling, the trust ledger, crash
recovery and the morning report. Nothing leaves your machine.

This is the end of a real `npm run demo:plug` run; long paths are shortened with `…`:

```text
Demo night 2026-12-18 finished in 42s with phase "done" (exit 0).
  shipped       Order 1 in test/report.test.js   1 attempt: Local branch night-shift/2026-12-18/order-1 passed SonarQube's quality gate (6 lines changed; tests green).
  shipped       S1481 in src/cart.js:2           1 attempt: Local branch night-shift/2026-12-18/S1481-Demo01 passed SonarQube's quality gate (1 line changed; tests green).
  shipped       S1126 in src/discounts.js:2      1 attempt: Local branch night-shift/2026-12-18/S1126-Demo02 passed SonarQube's quality gate (6 lines changed; tests green).
  shipped       S3358 in src/shipping.js:2       2 attempts: Local branch night-shift/2026-12-18/S3358-Demo03 passed SonarQube's quality gate (6 lines changed; tests green).
  rejected      S2486 in src/settings.js:9       1 attempt: Inspector rejected the change: the tests went from green to red (7 passed, 1 failed); SonarSource's analyzer on this machine found 2 new issues in the change (S1854 at src/settings.js:6, S2737 at src/settings.js:9).
  Left for people: S3776 in src/report.js (benched), S1481 in vendor/legacy.js (path-excluded), S1854 in src/cart.js (per-file).
  Crew processes: 5; plugs pulled: 4. From the effects ledger (…/runs/2026-12-18/effects.jsonl):
    finished steps repeated: 0
    cut off mid-way and run again: 2 (fix of AZnsDemo01 a1; gate of AZnsDemo02 a1)
    handed back by Omega's journal instead of running again: 1 (commit of AZnsDemo01 a1)
    handed back from a step's saved result instead of running again: 1 (publish of AZnsDemo03 a1)
```

Open the `morning-report.html` it names to read the handover. The demo leaves its fixes on local branches in a
throwaway repository under `.nightshift/demo/`.

## See tonight's plan on live SonarQube data, with no keys

```bash
npm ci
npm run live:plan
```

This clones SonarSource's own [`sonar-scanner-npm`](https://github.com/SonarSource/sonar-scanner-npm), fetches its
`master`, reads its open issues from SonarQube Cloud as they are right now (a public project needs no token), and
prints what the crew would take tonight and why it would leave the rest. Nothing is changed. On 2026-12-16 it read 4
open issues on `master` at `84a3712` and picked 3:

```text
Dry run against origin/master (84a3712): 4 open issues in SonarSource_sonar-scanner-npm. Nothing is changed.

Tonight the crew would take 3, for 6 of 20 risk points:
   1. typescript:S7503 in src/scanner-engine.ts:124 [MINOR] risk 2, trust 0.50
   …
It would leave 1:
  - typescript:S7503 in src/file.ts:140: another fix in src/file.ts comes first (at most 1 per file a night, so PRs do not conflict)
```

The same client reads the quality gate the crew waits on before anything merges. Pointed at that project's last three
pull requests, it read OK for each, at the commit each one was analyzed at, and ERROR on `master`, as SonarQube Cloud
showed them.

## The crew

| Role | Who | What it does overnight |
|---|---|---|
| **Watchman** | Night Shift | Holds the shift: takes the lock, resumes after a crash, patrols open PRs until morning, writes the handover |
| **Dispatcher** | Night Shift, with Omega memory | Takes the Night Orders people left, then reads open issues from SonarQube and picks tonight's within a risk budget. Leaves out rules the trust ledger has lost faith in |
| **Fixer** | Tirion, as an Omega subagent | Makes the smallest safe change for one issue or order in its own git worktree. On a real night it can check its work against SonarQube through Vortex |
| **Inspector** | Night Shift, with SonarSource's rules | Guards the scope: files, lines, protected paths, no test edits. Runs the tests against the base's result, and SonarSource's own rules on the change, on this machine. Waits for SonarQube's quality gate on that exact commit |
| **Scribe** | A model of your choice, or the offline writer | Explains each fix for its reviewer and writes the morning report |
| **Courier** | Night Shift | Commits, pushes, opens a draft PR with the receipt, and marks it ready only after the gate passes. It never merges |
| **Lineman** | Night Shift | Watches the line to SonarQube and GitHub. While it is down, the crew keeps working on this machine and holds what has to go out; once it is back, the Courier sends it |
| **Supervisor** | Night Shift | Restarts the crew if it dies. In drills, it pulls the plug on purpose |

Every fix goes through the same eight steps of one Omega workflow, each saved to disk before the next begins:

**brief** → **fix** → **inspect** → **explain** → **commit** → **publish** → **gate** → **record**

If SonarQube finds a new issue in the fix, or SonarSource's rules find one on this machine before anything is pushed,
the Dispatcher sends Tirion back with the findings, up to `budget.maxAttempts` attempts. The repair goes to the same
pull request.

## Leave the crew a Night Order

Not every chore is a SonarQube issue. Before you go to bed, leave the crew a task in plain words, for one file:

```bash
night-shift order "Add a test that summarize() counts a refund it does not list" --file test/report.test.js
night-shift order "Name the magic number on this line" --file src/cart.js --line 7
night-shift orders              # every order, and how its night went
night-shift order --cancel 2    # take back an order the crew has not started
```

The Dispatcher plans the orders first, oldest first, ahead of every SonarQube issue. An order then goes through the same
eight steps and the same judges as any fix: Tirion carries it out in its own worktree with the person's words in its
brief, the Inspector checks the scope, the tests and SonarSource's rules, and SonarQube's quality gate judges the pull
request. Nothing about an order lets it skip a check:

- It changes the one file it names. An order in a test file may edit that test file, and nothing else.
- A file that is missing, protected, or outside `rules.include` is refused when the order is left, not in the morning.
- It costs 4 risk points and counts against `budget.maxFixes`, like an issue.
- It is not a SonarQube rule, so the trust ledger learns nothing from it, and a benched rule never blocks it.
- An order the night did not get to, or could not finish for a reason of the crew's own (Tirion had no model, say),
  waits for the next night. A rejected change stays with its night, and the report hands it to a person.

Orders live on this machine in `.nightshift/orders.jsonl`, an append-only ledger: one line for each order left and one
for each thing that happens to it. Leaving an order needs no network. When the Dispatcher cannot get the night's issues
at all (SonarQube refuses the token, say, or cannot be reached and nothing on this machine can stand in), a night with
orders goes ahead on the orders alone, and the report says why it had no issues.

The demo leaves one order: a safety-net test for `src/report.js`, whose cognitive-complexity issue the crew has benched.
It ships first, on `night-shift/<night>/order-1`, in a commit with the trailer `Night-Shift-Order: 1`.

## Watch the night: the control room

```bash
npm run demo -- --serve   # a demo night, followed live in the browser
night-shift serve         # the control room for your own repository's nights
```

![The control room during a demo night: the crew at work, five items taken on, and the Night Orders form](docs/img/control-room.png)

`night-shift serve` prints a link to a page on this machine that follows the night as the crew works it: which phase
the crew is in, what is ready for review, what is held for the line or waiting on SonarQube's gate, what needs a
person, the line to SonarQube, restarts and pulled plugs, every item with its branch or pull request and its receipt,
and the night log as it is written. The page reads the files the crew writes, every 3 seconds, so it needs no network
and works the same during the night and after it. Once the morning report is written, it links that too.

The page also takes Night Orders. It suggests only files the crew may touch, refuses the rest with the same reasons as
`night-shift order`, and can take back an order the crew has not started. The screenshot above is from the browser test
below; the green line under the form is that test's order going in.

The orders are the only thing the page can change, and it is locked down:

- It listens on 127.0.0.1 only, and answers only requests addressed to 127.0.0.1 or localhost on its port, so a web
  page cannot reach it by pointing a domain at this machine.
- The link carries a random key. Opening it swaps the key for an `HttpOnly`, `SameSite=Strict` cookie and takes it out
  of the address bar. Without the key, the page shows a lock and the API answers 401.
- Leaving or taking back an order takes a JSON request from the page itself: same origin, with a token only the page
  has. Any other request is refused, and so is a body over 4 KB.
- The page runs no inline script. Its Content Security Policy lets it load scripts and styles and make requests only
  from itself, and it writes every value as text, so nothing an order or a log line says can run as code. The morning
  report is served with no script at all.

`test/serve.test.ts` tests the server over HTTP in `npm test`, including a whole night and the attempts to get past
the lock. `npm run test:browser` drives the page in Chromium through a demo night: it is refused an order for a file
outside the crew's paths, leaves one, follows the night to the morning report, and fails on any script error or Content
Security Policy violation. It needs Playwright and Chromium on the machine, so CI does not run it.

## Why a person can trust the night's work

- **It never merges.** Night Shift's GitHub client has no merge call. Its PRs open as drafts and are marked ready only
  after SonarQube's quality gate passes on the PR's exact head commit. With `publish.autoMerge` (off by default),
  GitHub merges only once every required check has passed.
- **Two independent judges.** The tests must be green before the fix and stay green after it; a fix that turns a test
  red is rejected before anything is pushed. Then SonarQube's quality gate judges the pushed commit, and the Inspector
  checks it is judging that SHA rather than an older analysis.
- **Small, in scope, and no tests touched.** By default a fix changes one file and at most 40 lines. It may not edit
  tests (unless its issue or order is in that test file), CI, lockfiles, SonarQube settings or Night Shift's own config. A red base branch means the crew fixes nothing:
  green tests would prove nothing.
- **A receipt for every fix,** in the PR body and in `runs/<night>/receipts/`. It shows the issue, Tirion's outcome,
  the scope, the tests before and after, and the gate.
- **A trust ledger that learns.** Each rule's record is kept in Omega memory across nights as Beta(1 + good, 1 + bad).
  When a rule has had at least 3 judged attempts and its trust is below 0.35, it is benched, and its issues wait for a
  person. A PR that a person closes counts against its rule.
- **Secrets stay put.** Tirion runs with an allow-list of environment variables. The GitHub token, the SonarQube token
  (apart from its Vortex copy) and the webhook URLs never reach it. Logs are redacted. A test checks that the GitHub
  token never reaches disk.
- **What went wrong comes first.** The morning report uses SBAR (Situation, Background, Assessment, Recommendation),
  opens with failures and with what needs you, and links each fix to its receipt.

## Pull the plug

Kill the crew at any moment, start it again, and it does not repeat finished work. Three layers make that true, and an
effects ledger proves it:

1. **Omega's durable journal.** The crew runs each fix as an Omega workflow with a journal on disk
   (`FileOmegaDurableTaskJournalStore`) and a checkpoint after every step. On restart, `AgentWorkflowRunner.resume()`
   replays the steps the journal recorded as succeeded and does not run them again.
2. **Saved step results.** Each step writes its result to disk before it counts as finished. That covers the instant
   between a step's work and Omega's journal record of it: a step cut off there hands its saved result back instead of
   running again. Side effects are also idempotent on their own: one commit per attempt, a push of the same SHA, and a
   lookup for an existing PR before opening one.
3. **The Scribe's answer is cached.** Omega journals the tool calls inside agent steps, not the model's answer, so the
   Scribe's answer is saved for each attempt.

`runs/<night>/effects.jsonl` records when each step's work starts, when its result is saved, and when a saved result is
handed back. `drills.jsonl` records every pulled plug. The demo and the morning report read these files. Any step that
starts again after it finished counts as **repeated**, and the claim fails.

- `npm run demo:plug` pulls the plug at four chosen moments: mid-fix, right after Omega's journal recorded a commit,
  mid-gate, and right after a publish saved its result.
- `night-shift start --drill` does the same on a real night at random times. `--seed <n>` replays a night's drills.
- `test/pull-the-plug.test.ts` runs the four-drill night in CI, and asserts the ledger's verdict.

## Cut the cable

The crew needs the network to send its work out, not to do it. When SonarQube or GitHub cannot be reached:

- **The Inspector still judges every fix with SonarSource's own rules.** `eslint-plugin-sonarjs` runs on this machine
  against the base and the fix: 173 rules, its recommended set minus the few that need type information. A fix that
  leaves its issue in place, or brings in a new one, is turned down before it is committed, and Tirion is sent back with
  the findings. This check runs on every night, with the line up or not.
- **The Dispatcher still knows the night's work.** SonarQube's last answer is kept in `.nightshift/sonar-cache/`, with
  each rule's description. Without the line, the crew plans from that snapshot, once the analyzer has dropped the issues
  it no longer finds in the code. With no snapshot, the analyzer finds the issues itself in a checkout of the base.
  `offline.issues: "local"` plans from the analyzer every night, with no SonarQube at all.
- **The Lineman holds what has to go out.** A fix that is checked and committed, but cannot be pushed or cannot get its
  gate, is **held** on its local branch. While the line is down, calls fail at once instead of sitting through retries,
  and the Lineman probes the line after 1 s, 2 s, 4 s and so on, then once a minute. When it is back, the Courier pushes
  each held fix, opens its PR and waits for SonarQube's gate. A failed gate sends Tirion back for a repair, as on any
  night. When only held fixes are left, the crew waits for the line until the night ends.
- **`night-shift sync`** is for a night that ended with the line still down. It sends out what was held, waits for the
  gate, patrols once, rebuilds the morning report, and posts the summary again wherever posting had failed.
- **The report says what happened to the line.** Its *The line* section lists every outage, and the timeline shows
  each fix that was held and released.

`npm run demo:cable` cuts the simulator's line once the first piece of work (the Night Order) is recorded: every
connection is dropped, and the crew is not told. Two seconds after the crew holds a fix, the line comes back. The
outcomes match a night with the line up, S3358's repair included. The end of a real run:

```text
  Cable: cut 8s in, restored 11s later.
  The crew's view: 1 outage on record (SonarQube did not answer /api/project_branches/list: fetch failed); fixes held: 3; released: 3.
```

The crew learns of the cut only when one of its calls fails, and it dates the outage from the start of that call, not
from the cut it cannot see; it learns the line is back when its next probe gets through. In that run the Lineman logged
"The line is back after 11s".
`test/release.test.ts` runs a night where the line never comes back, then `night-shift sync` the morning after.

## Run it on your own code

You need:

- Node.js 22.18 or later, and git
- [Tirion](https://tirioncode.com) with a model provider set up: run `tirion` once in your repository and pick one,
  or store a key with `tirion auth set <provider>`. Connect Vortex for headless runs with
  `tirion vortex setup --cloud eu --organization <org> --project <key> < token.txt`. `night-shift doctor` checks both.
  To choose the Fixer's provider profile and model, set `tirion.args` to
  `["--build-provider-profile", "<profile>", "--build-base-model", "<model>"]`.
- A SonarQube Cloud (or SonarQube Server) project that analyzes your repository and its pull requests
- A GitHub token for that one repository, with *Contents* and *Pull requests* set to read and write

Then:

```bash
npm ci
node src/cli.ts init --repo ../your-app                  # reads the repository and writes nightshift.config.json and .env
# fill in the keys init lists in .env (each comes with the page to get it)
npm run doctor                                           # checks tools, tokens and access, and names what is missing
npm run plan                                             # dry run: what the crew would take tonight, and why it would leave the rest
npm start -- --until 06:30                               # or --until +6h
```

`init` works out the GitHub repository and base branch from the git remote, the SonarQube project from
`sonar-project.properties` (or SonarQube Cloud's `owner_name` import naming), and the setup and test commands from the
lockfile or build file. It writes only what it found and never overwrites an existing file without `--force`. The same
detection runs every time the config is loaded, so a value you leave out of `nightshift.config.json` still follows the
repository; set `NIGHTSHIFT_DETECT=0` to turn that off. The config file and the environment always win over detection.

`start` runs a supervisor that keeps the crew alive until morning. `night-shift status` shows the current night, and
`night-shift serve` opens the [control room](#watch-the-night-the-control-room) to follow it in a browser.
`night-shift order` leaves the crew a [Night Order](#leave-the-crew-a-night-order) for the next night.
In the morning, read `runs/<night>/morning-report.html`, or the Slack or Discord message if you set a webhook.
`night-shift report` rebuilds a report from the saved state, and `night-shift sync` sends out fixes held while the line
was down.

Exit codes: 0 done, 1 failed, 2 usage or config error, 3 another crew is already on shift.

### Configuration

`nightshift.config.json` overrides the defaults one section at a time, and unknown keys are refused. These are the
settings you are most likely to change:

| Setting | Default | Meaning |
|---|---|---|
| `repo.path` | `.` | The repository to work on, relative to the config file |
| `repo.github` | none | `owner/name`, needed when `publish.mode` is `github` |
| `repo.githubApiUrl` | `https://api.github.com` | Change it only for GitHub Enterprise Server |
| `sonar.url`, `sonar.organization`, `sonar.projectKey` | SonarQube Cloud | The project whose issues the crew works on |
| `night.end` | `06:30` | When the shift ends: `HH:MM`, or `+6h30m` from the start |
| `night.patrolMinutes` | `20` | How often the Watchman re-checks open PRs after the fixes are done |
| `budget.riskPoints`, `budget.maxFixes` | `20`, `8` | How much the crew takes on in one night |
| `budget.maxAttempts` | `2` | Attempts per issue, counting repairs after a failed gate |
| `rules.types`, `rules.severities`, `rules.allow`, `rules.deny` | code smells and bugs | Which issues are eligible |
| `rules.benchAfter`, `rules.benchBelow` | `3`, `0.35` | When the trust ledger benches a rule |
| `guard.maxChangedLines`, `guard.maxChangedFiles` | `40`, `1` | How big a fix may be |
| `tirion.command`, `tirion.timeoutSeconds`, `tirion.vortex` | `tirion`, `900`, `true` | How Tirion is run |
| `checks.setup`, `checks.test` | none, `npm test` | How the Inspector prepares the worktree and runs the tests |
| `publish.mode` | `local` | `github` opens PRs; `local` keeps fixes on local branches |
| `publish.autoMerge` | `false` | After the gate passes, ask GitHub to merge once every required check passes |
| `model` | `offline` | The Scribe's model: `offline`, or `<vendor>:<model-id>` with the matching API key |
| `offline.analyzer` | `true` | Run SonarSource's rules on this machine against every fix |
| `offline.issues` | `sonarqube` | `local` plans every night from SonarSource's analyzer alone, with no SonarQube |
| `offline.tirionArgs` | none | Added to Tirion's arguments while the line is down, such as a local model's provider profile |
| `offline.probeSeconds` | `5` | How long the Lineman waits for an answer when it probes the line |

`SONAR_HOST_URL`, `SONAR_ORGANIZATION`, `SONAR_PROJECT_KEY`, `NIGHTSHIFT_GITHUB_REPO`, `NIGHTSHIFT_REPO_PATH` and
`NIGHTSHIFT_MODEL` override the file. Secrets come only from the environment: see [`.env.example`](.env.example).

### What a night leaves behind

| Where | What |
|---|---|
| `runs/<night>/night-shift.log` | The timestamped human log, one line per thing the crew did |
| `runs/<night>/events.jsonl` | The same events, machine-readable |
| `runs/<night>/effects.jsonl`, `drills.jsonl` | The crash-safety ledger and every pulled plug |
| `runs/<night>/receipts/` | One receipt per attempt |
| `runs/<night>/morning-report.md`, `.html` | The handover |
| `.nightshift/` | Working state: night state, Omega journal and checkpoints, saved step results, worktrees, and the trust ledger in Omega memory |
| `.nightshift/sonar-cache/` | SonarQube's last answer and its rule descriptions, for nights without the line |
| `.nightshift/orders.jsonl` | The Night Orders ledger: every order left, planned, skipped, cancelled or sent back |

## This repository's own quality gate

CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs on every pull request and every push to `main`. It runs the
typecheck, every test with coverage (the automated pull-the-plug test among them), and `npm run demo:plug`. When the
`SONAR_TOKEN` secret is set, it also runs a SonarQube Cloud analysis with `sonar.qualitygate.wait=true`, so a failed
gate fails the check.

Until that analysis runs, the code has been checked with SonarSource's own JavaScript and TypeScript rules
(`eslint-plugin-sonarjs`, its recommended set, with type information). In `src/` they find no bugs, no vulnerabilities and
no security hotspots. What they still report is 58 code smells: 39 nested template literals (S4624, minor) and 19
functions over SonarQube's cognitive complexity limit (S3776). jscpd finds no duplicated blocks in `src/`. SonarQube Cloud runs more
than the ESLint plugin does, its security engine among them, so its gate still has the last word.

To set it up:

1. Import the repository in SonarQube Cloud.
2. Check the project key and organization in [`sonar-project.properties`](sonar-project.properties) against the project's
   Information page.
3. Turn off Automatic Analysis, so the CI analysis, which carries test coverage, is the one that counts.
4. Add `SONAR_TOKEN` to the repository's Actions secrets.
5. Make the CI check required for `main` in branch protection. From then on, nothing merges until SonarQube passes.

```bash
npm run check      # typecheck and tests
npm run coverage   # tests with coverage, written to coverage/lcov.info
```

## Limitations

- A real night needs Tirion with a model, SonarQube and GitHub. The demo and the test suite stand in for all three, and
  the test suite also runs a night in GitHub mode against a fake GitHub API and a local git remote. Against the real
  services, this repository has checked: SonarQube Cloud issue and quality-gate reads (above), and Tirion 0.4.0.980's
  command line, its Vortex variables, and its result JSON for a run with no model, which the tests replay from
  `test/fixtures/`. A real Tirion fix has not been run here yet, because no model provider was set up where it was built.
- If Tirion cannot reach a model (no provider, or the provider refuses the key), the crew records it as a setup error,
  charges no rule's trust for it, and stops taking fixes for the night instead of failing each one the same way.
- Tirion sends usage data to Sonar by default; its docs' *Privacy and telemetry* page says how to turn that off.
- The SonarQube token reaches Tirion as `TIRION_VORTEX_TOKEN`, so Tirion can check its work. Give it a token that
  can see only this project, or set `tirion.vortex` to `false`.
- The Supervisor kills the crew's whole process group. If the operating system kills only the crew process, a running
  Tirion can outlive it until `tirion.timeoutSeconds`, and can still write in its worktree until then.
- Night Shift fixes the issues SonarQube reports on one branch, and carries out Night Orders, one file per change. It
  does not refactor across files.

More: [architecture](docs/architecture.md) · [demo script](docs/demo-script.md) · [judging map](docs/judging-map.md) ·
[security](SECURITY.md)
