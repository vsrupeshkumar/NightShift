# Findings

- Omega 1.2.0 (`workflow-tool-node-journal.js`): a tool step saves `started`, runs, then saves `succeeded` before it
  returns. On resume a `succeeded` step is replayed (hooks.replayed) and not run. A `started` record on an idempotent
  or read-only tool is simply run again and stays `started`. `workflow.step.finished` is emitted after the journal
  write, and the checkpoint after that. Agent steps are not journaled; only their tool calls are.
- `npm run coverage` failed with ENOENT until `coverage/` existed; `precoverage` now creates it.
- Mocking `process.stdout.write` inside a `node --test` file swallows the runner's own reports; capture `console` only.
- A `tempDir()` created inside a `before` hook registers its cleanup on the first test, deleting it too early; create
  it in the describe body.
- The simulator's nested-ternary detector missed nesting in the else branch; fixed and covered.
- SonarQube rule HTML kept stray spaces around line breaks after stripping tags; fixed.
- The patrol said "merged by a person" even when auto-merge was on; it now says GitHub may have merged it.
- SonarSource's S1523 ("code-eval") treats any string literal that starts with `javascript:` as a `javascript:` URL, so
  every SonarQube rule key written as a literal (`"javascript:S3358"`) was a security hotspot. The demo now builds keys
  with `ruleKey("S3358")`, and the Tirion stand-in looks its edits up by rule number.
- S5852 ("slow-regex") flagged 18 regexes; most ran on trusted input, but the test-output, model-answer and report-link
  ones did not. Each became a linear scan (`numberUnitPairs`, `trimTrailingSlashes`, `between`, `hasNestedTernary`,
  line-based edits in the stand-in) or a regex that cannot backtrack (`[^<>]` for tags, ` ?\n ?` after spaces collapse).
- All SonarJS rules that fired on `test/` have scope "Main" in the rule metadata, so SonarQube does not apply them to
  the files under `sonar.tests`. Only `src/` findings count.
- typescript-eslint does not support TypeScript 7's JS API. The project pins TypeScript 6.0.3, the newest it supports,
  so `eslint-plugin-sonarjs` and its parser are ordinary dependencies and the pre-flight scan uses the project's own.
- HawkScan (DAST) does not apply: Night Shift is a CLI with no web app to scan, and no `HAWK_API_KEY` is set.

## Real-service checks (2026-12-16)

- SonarQube Cloud serves public projects' issues, rules and quality gates without a token. `SonarSource_sonar-scanner-npm`
  is public, small and analyzed daily, so `npm run live:plan` uses it for a keyless dry run on live data.
- Tirion 0.4.0.980 headless result JSON on failure: `{"schema_version":1,"outcome":{"status":"failed"},"exit_code":1,
  "exit_classification":"failure",…,"model_steps":0,…,"error":"…"}`. `outcome` is an object, not the string the docs
  suggest. The crew read it as `null`, ignored `error`, and took the raw JSON line for Tirion's answer. Fixed in
  `outcomeOf` and `runTirion`; replayed from `test/fixtures/`.
- With no model provider, Tirion exits 1 with `model_steps: 0`. The crew classified that as `stopped_short`, which is a
  verdict on the issue, so a setup problem would have lowered rules' trust and could bench them. It is now `no_model`, an
  infrastructure error: no trust change, and the night stops taking fixes instead of failing each one.
- `night-shift doctor` passed Tirion with no provider set up. It now reads `tirion auth status --json` and fails until a
  provider has a credential.
- Tirion's providers do not read `ANTHROPIC_API_KEY` and the like by themselves: `auth status` shows no `env_var` until a
  provider profile names one, or a key is stored with `tirion auth set <provider>`, or `tirion` setup is run once.
  `--build-provider-profile` and `--build-base-model` pick the Fixer's profile and model per run (via `tirion.args`).
- Tirion sends usage data to `events.sonardata.io` by default; this session's network blocked it with no effect on the run.
- Network secrets cannot be saved for Anthropic's hosts; a Claude API key could only go in an environment variable. The
  user declined to provide a model key, so no real fix was run.

## The line going down (2026-12-17)

- The crew cannot see a cut, only its next call failing, and the SonarQube client retries 3 times (1 s, 2 s, 4 s) before
  it gives up: the first outage was noticed about 7 s after the call began. Outages are now dated from the start of the
  call that failed, and while the line is down calls fail at once instead of sitting through the retries again.
- A held fix released on patrol had its gate asked once; when that gate failed there was no repair, so a night with
  an outage could end worse than the same night with the line up, depending on timing. While the crew works, a release
  now waits for the gate as the gate step does, and a failed gate queues a repair attempt with SonarQube's findings.
- Node's `fetch` reuses keep-alive connections, so refusing new connections alone would leave the crew's open one
  working; the simulator's cut also drops every open connection.
- SonarSource's S3800 flagged a function that returned `false` or an object; S5852 flagged `/\/+$/` on probe URLs
  (replaced by `trimTrailingSlashes`). Six nested ternaries (S3358) went, and the functions this round pushed over the
  complexity limit (S3776) were split up: 28 at the first scan, 20 now, the same 20 that predate this round.

## Night Orders (2026-12-18)

- The first demo run with an order sent Tirion `--prompt "Fix the one SonarQube issue described below…"` for it: the
  fixed instruction did not fit a person's task. Orders now get their own instruction (`ORDER_INSTRUCTION`).
- With no line given, the brief marked line 1 with `>` as if the order were about it; it now shows the top of the file
  unmarked.
- Every receipt said "limits: … no tests" even when the task was in a test file, where the scope guard allows edits to
  that file (true for SonarQube issues in tests as well as orders). The receipt now names the one test file allowed.
- Putting the demo's order first moved every demo-based count in the tests (one more shipped item, 48 step executions,
  six receipts) and moved the cable cut to after the order; the assertions now expect the order.
- When Tirion has no model, the first item ends in `error`. For an order that would have stranded it as "planned" for a
  night that never did it; errored orders now return to waiting like unstarted ones.
- SonarSource's rules on `src/`: 58 code smells (39 S4624, 19 S3776) against 62 before this round; this round added
  none. jscpd: the two old clones (`isAlive` in two files, a night-loading block in two commands) are gone.

## The control room (2026-12-18)

- The browser test first made its scratch folder inside `before()`; `tempDir` registers its clean-up with the file, so
  the folder (and the demo repository in it) was deleted as soon as `before()` ended ("vendor/legacy.js is not a
  file"). It is now made at the top of the file.
- Playwright's `waitForFunction` with a string is `eval`, and the page's CSP refused it: evidence that the policy
  forbids eval. The test now waits on selectors.
- Screenshots of the page caught four layout faults: the log's times wrapped (now 24-hour with seconds), the eighth KPI
  card sat alone on a row (the grid now has four columns, two on narrow screens), branch names wrapped in the table (now
  the branch's last segment in a code tag, the whole name in its tooltip), and the crew card said "not running" after a
  clean finish (now "off shift").
- The page said "Read 7 issues and 1 Night Order from SonarQube": an order does not come from SonarQube. It now shows
  the morning report's sentence, "The Dispatcher read 7 open issues from SonarQube and 1 Night Order, and picked 5".
- While the crew was down, the crew card told the person to run `night-shift start`; on a supervised night the
  Supervisor restarts it within seconds. The card now says both. Checked with `demo --pull-the-plug --serve`: the room
  stayed up through all four drills and counted 4 restarts and 4 drills.
- `void night.finally(...)` in the HTTP test could leave an unhandled rejection; it is now `.then(ok, err)`.
- SonarSource's S4624 flagged a nested template literal in the page script's `plural`; it is gone, and the scan of
  `src/` (the page script included, with browser globals) is back to the 58 code smells it had before this round.

