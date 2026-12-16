# Verification (2026-12-16, this container, Node 22.23.5)

| Check | Command | Result |
|---|---|---|
| Types | `npx tsc --noEmit` | Passed |
| Tests and coverage | `npm run coverage` | Passed: 104 tests in 33 suites, 0 failed; 95.51% lines, 79.62% branches, 90.11% functions on `src/` |
| Demo | `npm run demo` | Passed: exit 0 in 26 s; 3 shipped, 1 rejected; 0 finished steps repeated |
| Pull the plug | `npm run demo:plug` | Passed: exit 0 in 34 s; 5 crew processes, 4 plugs pulled, 0 finished steps repeated; 2 cut-off steps re-run (fix, gate), 1 step replayed by Omega's journal (commit), 1 handed back from its saved result (publish) |
| GitHub path | `test/github-night.test.ts` | Passed against a fake GitHub API, a bare git remote and the simulator: 3 PRs, gate on each PR, ready and auto-merge only after the gate passed, token never on disk |
| `.env` loading | `doctor` in a scratch folder | Passed: `.env` fills unset variables; the shell's values win |
| SonarSource rules | `eslint` 9.39.5 + `eslint-plugin-sonarjs` 3.0.7 (`configs.recommended`) + `typescript-eslint` 8.76.0 with `parserOptions.project`, run from a scratch folder over `src/` | 0 bugs, 0 vulnerabilities, 0 security hotspots; 67 code smells (47 S4624, 20 S3776). Before the fixes: 151, with 35 hotspots and 32 S3358 |
| Duplication | `jscpd` 4.3.0, `--min-lines 5 --min-tokens 50`, over `src/` | 0.34% (2 clones, 20 lines) |
| CI workflow | GitHub Actions on PR #19 | See the PR's checks |
| Real Tirion | — | Not run: no Tirion install or account here |
| Real SonarQube Cloud gate | — | Not run: no SonarQube Cloud project or token here |
| Real GitHub PRs | — | Not run: only the fake GitHub API |
| Six-hour unattended night | — | Not run: needs the real tools and a night |
| HawkScan (DAST) | — | Not applicable: a CLI with no web app; no `HAWK_API_KEY` |
