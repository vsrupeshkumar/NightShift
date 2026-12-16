# Night Shift: pending work (resumed 2026-12-16)

The crew is complete and verified end to end by the keyless demo; see `.agent/verification.md` once written. Work is committed to `vsrupeshkumar/quirky-knuth-i8ur7q` (draft PR victrvondoom/Night-Shift#19).

## 1. The crew: done

- `src/cli.ts`: the `start` (supervised by default), `status`, `plan`, `report`, `doctor` and `demo` commands, plus the drill aid `--park-at <point>:<step>`.
- `src/demo/`: the SonarQube simulator, the Tirion stand-in, the `examples/patient` fixture, and the demo runner with four drill plans.
- Crash safety now has three layers, all proven by `npm run demo -- --pull-the-plug` (4 plugs pulled, 0 finished steps repeated):
  - Each step saves its result in `steps/<key>-a<n>/<step>.json` before its `finish` ledger line. A re-run hands the saved result back. This covers Omega's window where a cut-off idempotent tool's journal record stays `started`, and Omega simply runs it again.
  - Omega's journal hands back a step it recorded as succeeded but never checkpointed. Proven by the `journaled:commit` drill, and git shows exactly one commit.
  - The Scribe's model answer is saved per attempt, because Omega does not journal agent steps (only the tool calls inside them).
- The effects ledger has `start`, `finish` and `replay` (by `journal` or `step-result`) entries. `effectStats` reads them in order: a start after a finish is a finished step repeated; a start after an unfinished start is a cut-off rerun.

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
- `supervisor`: night pinning, drill plans (`when` and `parkAt`)

Also add three larger tests:
- an offline night end to end, using the simulator and the stand-in
- an automated pull-the-plug test: SIGKILL mid-fix, restart, then check that `finishedRepeated` is 0 and the outcomes match
- journal replay and saved-result replay through `--park-at` / `hooks.at` (points `work`, `saved`, `journaled`)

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
