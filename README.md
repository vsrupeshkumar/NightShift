# StillGone · Night Shift

[Open the NightShift review desk](https://nightshift-repo-room.vishwajith-v-5307.chatgpt.site/) · [Explore the public demo](https://vsrupeshkumar.github.io/NightShift/demo/)

Explore public pull requests without signing in. To collaborate, sign in with ChatGPT and open **Teams**. Create a team, add a public GitHub project and generate a separate invitation code for each teammate. Codes expire after 24 hours and work once. To join, open the invitation link or enter the code, then confirm your display name in **Create a team or accept an invitation**.

Claim an unassigned review, complete it or release it back to the team. Assignments update automatically every 12 seconds in a visible tab. GitHub revisions refresh every three minutes. Use **Refresh now** to check sooner. The dashboard shows your open work, your team's completed reviews and each member's progress for the selected project. Only members see shared assignments.

Use **Personal** to track your own review progress across public GitHub repositories. Filter by pull request author, compare oldest-first and recently updated queues, and revisit reviews when new commits arrive. The [backend guide](backend/README.md) covers authentication, storage, tests and local development.

**Remove one coding agent’s edits while keeping a later agent’s independent work.** StillGone Guard watches a local Git checkout, protects snapshots in Vault and rehearses restores. Label each agent’s turn, choose the changes to omit and inspect the result in a separate Git checkout. A conflicting edit stops the replay.

![Guard rehearsing a selective rollback](docs/img/guard.png)

**Undo just one statement.** [Compare statement, function and checkpoint rollback](docs/causal.md) in [12 supported languages](docs/languages.md), rehearse storage loss and update encrypted backups incrementally. Run `npm run drill:causal` after installing dependencies.

[Open a GitHub file in Guard](extension/README.md) · [Release snapshot tests](docs/languages.md#release-snapshot-tests) · [Night Shift evidence](docs/judging-map.md)

### Try the three-agent example

Use Git and Node 22.18 or newer.

```sh
npm ci
npm run guard
```

Open the private link. The demo removes the first agent’s price edit and preserves the second agent’s currency edit in the same file. Select **#4** and rehearse to see a conflicting review. Choose **Compare fixes** to inspect two verified alternatives. [Review and deliver a rollback](docs/review.md) or run `npm run drill:review` for an automated check. Run `npm run drill:guard` for the 59-file experiment.

[Protect a real workspace](docs/guard.md) · [Mobile conflict view](docs/img/guard-mobile.png) · [Optional A/B tests](docs/guard.md#test-both-versions-before-export)

Guard needs prior protection. Agent labels describe explicit editing windows with one writer at a time. The local watcher runs while its process is open. Credentials and historical AI sessions are outside the workflow.

## Protect the whole workspace with Vault

**Could you recover the exact work you staged if the laptop and Git host disappeared together?**

StillGone Vault protects the Git history, staging area, later edits, deletions and selected drafts of a local workspace. It distributes an encrypted snapshot across three files. Keep the key separately. Any two intact parts can restore the workspace. Even three damaged parts can work when enough data survives at each offset.

![The Vault lab reconstructing all seven blocks with zero completely intact parts](docs/img/vault.png)

## Rehearse a total checkout loss

Use Git and Node 22.18+.

```sh
npm ci
npm run vault
```

Open the private link. **Scattered** shows a successful restore. Choose **Overlap** to lose the same block twice. Try the saved editor export to verify whether that exact file makes the difference. [Use real storage](docs/vault.md) · [Mobile view](docs/img/vault-mobile.png) · [Read the engineering evaluation](docs/vault-engineering.md).

Protection must happen before a loss. The key is required. This local beta uses temporary plaintext during recovery. It has not had an independent security review.

## Rescue an existing backup

**Can you recover the exact change you staged after the checkout and part of the backup are gone?**

StillGone rebuilds missing Git workspace layers from surviving copies you choose. A renamed draft can supply a staged version. An editor export can supply a later edit. Every repaired layer must match its original digest, and a fresh checkout must pass verification before a new package is saved.

![StillGone showing which copies can reconstruct three damaged layers](docs/img/rescue.png)

## Try the damaged backup drill

Use Node.js 22.18+ and Git from this checkout.

```sh
npm ci
npm run salvage
```

Open the private link from your terminal. Choose **Review copy + Editor export**, then remove **Review copy** and rehearse again. Inspect the exact missing version under **Evidence**. [Recover a real package](docs/rescue.md) or [see the mobile view](docs/img/rescue-mobile.png).

This requires an intact StillGone contract and matching history. Keep the contract and independent backups privately before a loss. Recovery packages contain plaintext code. No account credentials are needed.

## Compare ordinary recovery methods

Run the comparison lab from the same checkout.

```sh
npm ci
npm run lab
```

[Preview the comparison](site/stillgone.png). Open the private loopback link printed in the terminal. The lab runs three restores in disposable Git repositories. **Visible files** shows the staging mismatch. Choose **Layered restore** to compare the fix. Run all 16 cases, inspect the smallest failures under **Evidence**, or withhold one layer at a time. [See the mobile layout](docs/img/stillgone-mobile.png).

| Command | Outcome |
| --- | --- |
| `npm run experiment` | Reproduce 48 restores across 16 synthetic workspaces |
| `npm run baseline` | Compare capture with native Git stash and bundle on disposable checkouts |
| `npm run recovery -- case --mask 15` | Replay the staged price, later edit, deletion and draft |
| `npm run drill:crash` | Terminate an actual worker and verify that the first result survives |
| `npm run recovery` | List capture, verify, restore and resume commands |

**How does this compare with Git stash?** Both methods restored all 16 synthetic cases on Git 2.56.1. The standard stash workflow cleared pending work from 15 active checkouts as designed. StillGone captured each one in place, then verified a separate restore. [Reproduce the comparison](docs/recovery.md#native-git-comparison).

**Before using real code, read the [recovery guide](docs/recovery.md).** A package includes all history reachable from HEAD and tracked changes in plaintext. Use trusted local inputs and store the package privately, outside the checkout. You need an authorized local copy. There is no remote account recovery or session import.

The lab uses deterministic Omega tools. Its four crew commands run locally without model keys. The optional Night Shift maintenance workflow below uses Tirion and SonarQube separately. Your recovery package is never submitted to that workflow.

## Night Shift maintenance

Night Shift is a crew of AI agents that looks after your code while you sleep. Before you go to bed, it reads the problems SonarQube has found in your repository, along with any small jobs you have left it in plain words. During the night it fixes what it safely can, checks every fix twice, and in the morning it hands you one short report. You read the report, look at the changes, and merge only the ones you like. The default configuration leaves merging to a person. The legacy publish.autoMerge option can ask GitHub to merge after required checks pass.

Three tools support this workflow. Omega runs the crew and writes down every step on disk, so the work survives a crash. Tirion is the coding agent that makes each change. SonarQube judges the quality of every change before a person ever sees it.

## The idea in one paragraph

Most teams have a long list of small code-quality issues that nobody has time for during the day. They are not hard, but they are boring and they pile up. Night Shift turns that list into overnight work. It picks the issues that are small and safe, fixes them one at a time on separate branches, runs your tests before and after each fix, asks SonarQube to judge the result, and explains every change in words a reviewer can follow. Anything it is unsure about, it leaves for a person and says why.

## Try it without any keys

You can watch a whole night in about a minute without signing up for anything. The demo builds a small throwaway repository, plays the part of SonarQube and Tirion, and runs the real crew against it. At the end it writes a real morning report you can open in a browser. The demo command is `npm run demo`. There is also a harsher version, `npm run demo:plug`, which kills the crew in the middle of the night on purpose and then shows it picking up exactly where it stopped.

If you want to see what the crew would plan on real data, Night Shift can also read a public SonarQube project and show tonight's plan without changing anything. This is a dry run: it explains which issues it would take and why it would leave the rest.

## The crew

Night Shift is organised like a real night crew, and each member has one job.

The Watchman reads the open issues from SonarQube and the Night Orders you have left. The Dispatcher plans the night: it decides which items fit within a safe risk budget and writes down why everything else has to wait. The Fixer hands each item to Tirion, which makes the change on its own branch. The Inspector runs your tests and checks that SonarQube is happy with that exact change, not an older one. The Scribe writes a plain explanation of each change for the reviewer. The Courier opens draft pull requests on GitHub, or keeps local branches if you prefer, and delivers the morning report. The Lineman watches the network connection and keeps the night going when it drops. The Supervisor keeps everyone alive: if the crew crashes, it restarts it, and the crew carries on from the last saved step.

A night moves through four phases. First comes planning, then the work itself, then a patrol in which the crew follows up on the pull requests it opened, and finally the report.

## Night Orders

Besides SonarQube issues, you can leave the crew a small job in plain words, such as "add a test that checks refunds are counted correctly". This is called a Night Order. You name the file it may change and, if you like, the line. The crew takes orders first on the next night, treats them with the same care as any other fix, and opens a draft pull request for you to review. You can leave, list and cancel orders from the command line or from the control room.

## The control room

### Ask NightShift

Open the control room during or after a shift. Choose **What needs attention?** to inspect rejected changes, gate failures and errors. Open a receipt to see the evidence. **Draft follow-up** fills the Night Order form with the recorded file and line, leaving existing drafts untouched. Review the task before submitting it. The line may have moved since the run.

Try **Which fixes needed retries?** to see the outcomes of repeated attempts, then compare retry limits on a completed shift. Search for a file name, branch or rule ID such as `S2486`. **Save answer** downloads a plain-text handoff with the project, night, timestamp and receipt names. Treat it as private.

Questions are matched locally against the current shift using keywords and identifiers. The panel does not send prompts to a model or search other nights. Results refresh as the crew records changes.

### Compare shift policies

Run `npm run demo -- --serve`, open the private link and wait for the shift to finish. The A/B replay panel compares the recorded shift (A) with a one-attempt limit (B). Adjust risk points and attempts per item, or choose **Keep all ready fixes** to find the fewest recorded attempts that retain every ready result. Ties favor a lower budget and then a lower attempt limit. **Reset** restores the recorded work limits.

The panel tries every integer budget from one through the risk used and every cap through the largest observed attempt count. It keeps the original dispatch order, skips items that no longer fit and counts a ready fix only when all its attempts fit. Large shifts keep manual comparison available when the full sweep would exceed 200,000 estimated item and attempt visits. **Save comparison** downloads the two policies, affected item labels and the sweep results as JSON. Treat the file as private.

This is a retrospective comparison on the same selected work. It cannot estimate new fixes, reassignment of saved time or how a different attempt would turn out. Recorded Tirion seconds exclude tests and waiting. The controls never change the crew’s configuration.

Use **Pause log** to hold the current lines while the rest of the dashboard keeps updating. Search the most recent 40 events by crew member, event type or message, or choose **Warnings and failures** to narrow the list. **Resume log** jumps to the latest window. The full history stays in the run’s `events.jsonl`.

While a night is running you can watch it in your browser. The control room shows which phase the crew is in, how many fixes are ready for review, what is waiting, what needs a person, every item of tonight's work with its status and receipt, and a live log. It also lets you leave Night Orders. It runs only on your own machine and is locked behind a key, so nobody else on your network can open it. It works fully offline, including its fonts.

## Why you can trust the night's work

Night Shift is built so that a tired person in the morning can trust what they find.

By default its pull requests start as drafts and are only marked ready after SonarQube's quality gate passes on that exact commit. Every fix has to pass two independent judges: your tests must be green before the fix and stay green after it, and then SonarQube must approve the change. A fix that breaks a test is thrown away before anything is pushed. If your main branch already has failing tests, the crew fixes nothing that night, because passing tests would prove nothing.

Fixes are kept small and in scope. By default a fix may change one file and at most forty lines. It may not touch tests, build settings, lock files, SonarQube settings or Night Shift's own configuration, unless the issue itself lives in that file.

Every fix comes with a receipt, both in the pull request and in the night's folder. The receipt shows the issue, what Tirion did, what changed, the test results before and after, and SonarQube's verdict.

The crew also learns over time. It keeps a trust record for each kind of SonarQube rule across nights. When a kind of fix keeps going wrong, that rule is benched and its issues are left for a person. A pull request that a person closes without merging counts against its rule.

Secrets stay where they belong. Tirion only sees the environment variables it needs. Your GitHub token, your webhook addresses and most of your SonarQube token never reach it, logs are scrubbed, and a test checks that the GitHub token is never written to disk.

The morning report puts bad news first. It follows a simple structure used in hospitals for handovers: the situation, the background, the assessment and the recommendation. It opens with anything that failed or needs you, and links every fix to its receipt.

## Pulling the plug

A night is long, and machines restart. Night Shift saves every step of every fix to disk as it goes. If the power is cut, the process is killed or the machine reboots, the next start resumes from the last finished step. Nothing is done twice and nothing is lost. This is tested automatically on every change, and the `demo:plug` demo shows it happening.

## Cutting the cable

The crew also copes with losing the network. When SonarQube or GitHub cannot be reached, it keeps working with what it already knows and holds finished fixes in an outbox. When the connection comes back, it sends them out. You can also send held fixes yourself with `night-shift sync`.

## Running it on your own code

You need Node.js version 22.18 or newer, git, and Tirion with a model provider set up. You also need a SonarQube Cloud or SonarQube Server project that analyses your repository, and, if you want pull requests, a GitHub token for that one repository.

Setup is mostly automatic. After installing the project's packages with `npm ci`, run `night-shift init` and point it at your repository. It looks at the repository and works out the rest by itself: the GitHub name and main branch from git, the SonarQube project from your SonarQube settings file or from the name SonarQube Cloud gives imported repositories, and the install and test commands from your lock file or build file. It understands npm, pnpm, yarn, bun, Go, Rust, Python and Maven projects. It then writes a settings file and an environment file with every key left empty, keeps the environment file private and out of git, and lists each key together with the web page where you can get it. It never overwrites an existing file unless you ask it to, and it never prints a key's value.

Next, fill in your keys and run `night-shift doctor`. The doctor checks your tools, tokens and access, and tells you exactly what is missing and where to get it. Keep running it until it says the crew is ready.

### Check an unattended shift before it starts

```sh
npm run --silent doctor -- --json
npm start -- --preflight --until +6h
```

The first command prints a JSON report for scripts. Check both `mode === "live"` and `ready === true` before treating it as a live setup. The report includes the config source, publish mode, failure and warning counts, and individual checks. Completed checks return exit code 1 if any failed and 0 otherwise. A demo can pass using stand-ins. Warnings do not block startup.

The second command runs the checks once before launching the supervisor. A failure stops the launch before any worker starts. Automatic worker restarts skip these checks so a temporary outage won't block recovery. The same option works with `--no-supervisor`.

| Diagnostic | What to do |
|---|---|
| No Tirion provider | Run `tirion` in the target repository, select a provider and model, then check `tirion auth status`. |
| SonarQube project skipped | Set `SONAR_TOKEN` in the environment or private `.env`. Check the displayed project key against SonarQube, especially on forks. Rerun the doctor to verify access. |
| HTML response from the API | Check the SonarQube URL, proxy and network access before changing credentials. |
| Local publish mode | Expect local branches. Choose GitHub mode if you need draft pull requests. Push access alone does not establish PR creation permissions. |

The checks don't send a model prompt or create a test PR. To start without the optional checks, use `npm start`, optionally telling it when to stop, for example at half past six in the morning. Open the control room with `night-shift serve`. In the morning, read the morning report in the night's folder under `runs`, or in Slack or Discord if you set up a webhook.

The same detection runs every time Night Shift loads its settings, so anything you leave out of the settings file still follows your repository. Anything you write in the settings file or in the environment always wins over what was detected. You can switch detection off entirely if you prefer to set everything by hand.

## The keys you will need

You need a SonarQube token, which you create in your SonarQube Cloud account under security. If you want pull requests on GitHub, you need a fine-grained GitHub token for your repository, with read and write access to contents and pull requests. Tirion needs one model key, from Anthropic, OpenAI or Google Gemini; you only need one of them. A Slack or Discord webhook is optional and only used to deliver the morning report. The `init` command lists all of these with the exact page for each one.

## What a night leaves behind

Each night gets its own folder under `runs`, named after its date. Inside you will find the morning report as both a text file and a web page, a timestamped log of everything the crew did, and a receipt for every fix. The crew's working state is kept separately, so a night can always be resumed or its report rebuilt with `night-shift report`.

## This repository's own quality checks

Every change to this repository is checked automatically on GitHub. The checks run the type checker, the full test suite with coverage, including the automated pull-the-plug test, and the pull-the-plug demo itself. Once the SonarQube token is added as a repository secret, the checks also run a SonarQube Cloud analysis and fail if its quality gate fails.

The local recovery checks require no SonarQube account. A skipped cloud scan provides no gate verdict.

To turn on the SonarQube gate, import the repository in SonarQube Cloud, check that the project key and organisation match, switch off SonarQube's automatic analysis so the analysis with test coverage is the one that counts, add the SonarQube token as a repository secret, and make the check required for the main branch.

## Limitations

A real night needs Tirion with a working model, SonarQube and GitHub. The demo and the tests stand in for all three. The SonarQube connection and Tirion's command line have been checked against the real services, but a real Tirion fix with a live model has not yet been run in the environment where this was built.

If Tirion cannot reach a model, the crew records it as a setup problem, does not blame any rule for it, and stops taking fixes for the rest of the night instead of failing every one the same way.

Tirion sends usage data to Sonar by default. Its documentation explains how to turn that off. The SonarQube token is shared with Tirion so it can check its own work, so give it a token that can only see this one project, or switch that sharing off.

Night Shift fixes the issues SonarQube reports on one branch and carries out Night Orders one file at a time. It does not do large refactors across many files.

## More reading

The architecture, the demo script, the original design notes and the security notes are all in the docs folder and the security file of this repository.

### Run the browser tests locally

After `npm ci`, install Playwright outside the checkout and point it to a local Chromium executable. On Linux with Chromium on your path, run

```sh
npm install --prefix ../browser-tools playwright
NODE_PATH="$(cd ../browser-tools && pwd)/node_modules" CHROMIUM_PATH="$(command -v chromium)" npm run test:browser
```

The browser suite covers the control room, Guard, Vault, recovery, salvage and the extension. The default extension test simulates the Chrome messaging transport.

To exercise the unpacked extension with real Chrome extension messaging, use Playwright’s full Chrome for Testing build. Some system Chromium builds ignore the extension loading flags.

```sh
../browser-tools/node_modules/.bin/playwright install chromium --no-shell
export NODE_PATH="$(cd ../browser-tools && pwd)/node_modules"
EXTENSION_CHROME="$(node -p "require('playwright').chromium.executablePath()")" node --test test/browser/extension.e2e.ts
```

### Experimental pull request ranking

Run `npm run attention -- owner/repo` with Node 22.18+, authenticated GitHub CLI
and rustc on PATH. For machine-readable output use
`npm run --silent attention -- owner/repo --json`. Run the tests with
`node --test experiments/attention/test.mjs`. This local read-only command
never checks out PR code. It samples up to 100 open PRs and the latest
300 PRs across all states, including merged PRs.

For each PR, NightShift finds peers that survived to its age in whole hours
and were created long enough ago to observe another 72 hours. It reports
the fraction still open at that horizon with at least ten eligible peers.
This is an empirical baseline. Small samples and changing repository habits
can skew it. Closure includes merging. The estimate says nothing about code
quality or whether a reviewer has already responded.

The separate priority score adds up to 20 points for that fraction (10 if
unknown), 25 for inactivity over five days, 35 for urgent labels such as
P0 and 20 for requested or required review without approval. Drafts rank
last. Inspect the breakdown before deciding what to review.

[Anthropic Rattle](https://github.com/anthropics/rattle) is an unaudited
research preview. The default build removes the Rust dialect directive
from `experiments/attention/priority.rt` and runs the same body through
rustc. To try native Rattle on x86-64 Linux, follow upstream's compiler
bootstrap and library build instructions under “Building without proofs”,
then set `RATTLE_ROOT` to the absolute path of the upstream `rattle/`
directory containing `build/rattle` and `bazel-bin`. This experimental
path uses `--unproved` and has no formal verification or production support.

### PR Intelligence on the hosted dashboard

Open the [review desk](https://nightshift-repo-room.vishwajith-v-5307.chatgpt.site/),
explore a public repository, then choose **Rank open PRs**. The same panel
is available above personal and team reviews. **Recalculate** fetches a
fresh snapshot from GitHub. Ranking covers the newest 100 open PRs, so
it may include items outside the 50 recently updated reviews in the desk.
It leaves team assignments and personal progress unchanged.

The browser uses a JavaScript implementation of the local scoring rules.
GitHub's public REST list provides explicit pending reviewer and team
requests, without the aggregate approval or required-review decision
available through the CLI. Each run uses up to four anonymous GitHub
requests. Partial history is labeled and small cohorts get neutral points.
Run the parity test with the experimental ranking tests above.
