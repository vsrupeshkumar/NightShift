# Night Shift: pending work (paused 2026-12-15)

Paused at the user's request. **Nothing is committed yet.** The removal of the old product is staged, and the new code (`src/`, `package.json`, `package-lock.json`, `tsconfig.json`, `.gitignore`) is untracked. It exists only in this container until it is committed and pushed to `vsrupeshkumar/quirky-knuth-i8ur7q`.

Last verified: `npx tsc --noEmit` exits 0 for all 20 modules in `src/`. No tests exist yet. Only one end-to-end check has run: an earlier smoke test of a single attempt through the Omega workflow, using a fake Tirion.

## 1. Finish the crew (in progress)

- [ ] **`src/cli.ts`** has not been written, but the `package.json` scripts already point at it.
  - Set `process.env.OMEGA_TELEMETRY ??= "0"` before any dynamic import that loads Omega. Omega reads `OMEGA_TELEMETRY` and `DO_NOT_TRACK`. It has no variable for an update check.
  - `start` runs supervised by default: `supervise({ workerArgv: (night) => [cli, "start", "--worker", ...passthrough, ...(night ? ["--night", night] : [])] })`. Its flags are `--config`, `--until`, `--drill`, `--seed`, `--quiet` and `--no-supervisor`.
  - `start --worker [--night id]` is one crew process that calls `runNight({ night })`. On SIGINT or SIGTERM it marks its own process record in `state.json` (for example "stopped by SIGTERM"), then exits with 130 or 143.
  - The other commands:
    - `status`
    - `plan`: a dry run through `resolveBase` and the planner that changes nothing
    - `report [--night]`: `writeReport` with `deliver: false`
    - `demo [--pull-the-plug]`
    - `doctor`: `src/doctor.ts` is written. It prints ✓, ! or ✗ for each check and exits 1 if any check fails.
  - Exit codes are 0 for ok, 1 for failed, 2 for a usage or config error, and 3 when another crew holds the lock (`EXIT_LOCKED`).
- [ ] **`src/demo/sonar-simulator.ts`** is a `node:http` stand-in for the SonarQube endpoints that `SonarClient` calls:
  - `components/show`.
  - `issues/search`. With no branch it serves the main-branch fixture. With `branch=` it returns the issues found in the branch's added lines and honors `inNewCodePeriod`. With `issues=` it returns issue states.
  - `project_branches/list`. A branch's analysis becomes ready a few seconds after a new tip SHA appears, and the entry includes `commit.sha`.
  - `project_pull_requests/list`, which returns an empty list.
  - `qualitygates/project_status`, which fails when `new_violations` is greater than 0.
  - `rules/show`. Write our own short rule descriptions rather than copying SonarSource's text.
  - Detectors that run on added lines: `var ` → `javascript:S3504`, empty catch → S2486/S108, nested ternary → S3358.
- [ ] **`src/demo/tirion-standin.ts`** must:
  - accept the real flags that `tirionArgs()` passes, plus `--delay-ms`
  - read the brief from stdin and parse its `<!-- nightshift-brief {...} -->` header
  - apply scripted edits for each rule and attempt
  - print result JSON (`final_text`, `outcome`, `session_id`) and write the `-o` file
  - exit 1 when its pattern is not found
- [ ] **`examples/patient/`** is a small `node:test` JS project, plus a `sonar-issues.json` fixture. Its issues must cover every path:

  | Issue | Expected path |
  |---|---|
  | S1481, unused variable | ships |
  | S1126, boolean return | ships |
  | S3358, nested ternary | attempt 1 adds `var`, the gate fails, repair attempt 2 ships |
  | S2486, empty catch | the naive rethrow breaks a test, so it is rejected |
  | S3776 | benched by seeded trust (3 failures) |
  | S1854, in the same file as S1481 | skipped: one fix per file |
  | `vendor/legacy.js` | excluded path |
- [ ] **`src/demo/demo.ts`** runs the keyless demo:
  - Copy `examples/patient` to `.nightshift/demo/<stamp>/repo`, never to the repo's own `runs/`.
  - Run `git init` on `main` and start the simulator.
  - Write a demo config: `simulated: true`, publish mode local, short timings, `patrolUntilEnd: false`, and `tirion.command` set to `process.execPath` plus the stand-in's path.
  - Seed the trust memory and run the crew through `supervise`.
  - With `--pull-the-plug`, use `drillWhen` to kill the crew twice: first while a `fix` step is in flight, then while a `gate` step is waiting.
  - Print the report paths.

## 2. Tests (`test/*.test.ts`, run with `npm test`)

Cover each module:
- `util`
- `config`: unknown keys, environment overrides, validation
- the Sonar client against a fake HTTP server: paging, retries, a 404 gate → PENDING, a SHA mismatch → PENDING
- `planner`: every skip code, the budget, the per-file cap, tie-breaks
- `trust`: the beta summary, benching, deduplication, latest verdict wins
- `tirion`: arguments, environment isolation including `NEVER_PASS`, exit classification, `spawn_failed`
- `git`: worktree reuse, `commitOnce` idempotence, `changesSince`
- `inspector`: scope rules, edited tests, the scrubbed environment
- `github` against a fake server, for both REST and GraphQL
- `report`: SBAR order, "what went wrong" first, HTML escaping, no scripts
- `supervisor`: night pinning and `drillWhen`

Also add three larger tests:
- an offline night end to end, using the simulator and the stand-in
- an automated pull-the-plug test: SIGKILL mid-fix, restart, then check that `finishedRepeated` is 0 and the outcomes match
- journal replay through `hooks.afterToolWork`

Target at least 80% line coverage (`npm run coverage` writes `coverage/lcov.info`).

## 3. CI and SonarQube Cloud

- [ ] **`.github/workflows/ci.yml`**:
  - `actions/checkout@v7` with `fetch-depth: 0`, and `actions/setup-node@v7` on Node 22.x
  - `npm ci`, then the typecheck, then coverage
  - `SonarSource/sonarqube-scan-action@v8.5.1`, run only when `env.SONAR_TOKEN != ''`. Set that variable at job level from the repository secrets.
- [ ] Add `.github/dependabot.yml` and `sonar-project.properties`.
  - The organization and project key in `sonar-project.properties` are guesses. Verify them on sonarcloud.io.
  - Set `sonar.sources=src`, `sonar.tests=test`, exclude `examples/**` and `runs/**`, and add the lcov report path.
- [ ] After the first analysis, review the security hotspots in the SonarCloud UI, for example S4036 for spawning `git` and `tirion` from `PATH`. The "Sonar way" gate needs at least 80% coverage on new code.

## 4. Docs and delivery

- [ ] Write the README:
  - what Night Shift is and why
  - the six roles and the proof chain
  - the keyless demo
  - setup for a real night: Tirion with Vortex, SonarQube Cloud and a GitHub token
  - the config reference and the safety model
  - pull-the-plug and the known limitations
- [ ] Write the remaining docs and templates:
  - `.env.example` and `nightshift.config.example.json`
  - `SECURITY.md`, `CONTRIBUTING.md` and `CHANGELOG.md`
  - `docs/architecture.md`, `docs/demo-script.md` (3 minutes or less) and `docs/judging-map.md`
  - `runs/README.md`
  - PR and issue templates
  - `.agent/{findings,decisions,verification}.md`
- [ ] Verify for real by running `npm run typecheck`, `npm test`, `npm run coverage`, `npm run demo` and `npm run demo -- --pull-the-plug`. Record only results that were actually seen.
- [ ] Commit with the session's trailers, push to `vsrupeshkumar/quirky-knuth-i8ur7q`, open a draft PR with `gh api`, and subscribe to its activity.

## Must be stated in the final report

- **Not yet run:** a real Tirion fix, a real SonarQube Cloud gate, a real GitHub PR, and the unattended log of 6 hours or more.
- **Hackathon eligibility risks:** the rules ask for a public repo started during the hackathon (Dec 17–23), with Tirion central to how the project was built. This repo has earlier history, and Claude Code wrote this code before Dec 17. Suggest starting a fresh repo after Dec 17 and using Tirion for the work after that.
- **Design limits:**
  - Tirion gets a SonarQube token as `TIRION_VORTEX_TOKEN` so that Vortex works. Recommend a narrowly scoped token.
  - If only the worker is OOM-killed (not its whole process group), an orphaned Tirion could keep writing to the worktree.
- **HawkScan (DAST) does not apply:** this is a CLI with no web app to scan.
