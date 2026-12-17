# Verification

## 2026-12-17 (this container, Node 22.23.5)

| Check | Command | Result |
|---|---|---|
| Types | `npx tsc --noEmit` | Passed |
| Tests and coverage | `npm run coverage` | Passed: 140 tests in 38 suites, 0 failed; 95.77% lines, 81.65% branches, 89.82% functions on `src/` |
| Demo | `npm run demo` | Passed: exit 0 in 27 s; S1481, S1126 and S3358 (2 attempts) shipped, S2486 rejected; 0 finished steps repeated |
| Pull the plug | `npm run demo:plug` | Passed: exit 0 in 42 s; 5 crew processes, 4 plugs pulled, 0 finished steps repeated; 2 cut-off steps re-run (fix of AZnsDemo02 a1, gate of AZnsDemo03 a1), 1 replayed by Omega's journal (commit of AZnsDemo02 a1), 1 handed back from its saved result (publish of AZnsDemo03 a2) |
| Cut the cable | `npm run demo:cable` | Passed: exit 0 in 31 s; cut 8 s in, restored 11 s later; the crew logged 1 outage ("The line is back after 9s"), held 2 fixes and released 2; S3358 failed its gate once released and was repaired; same outcomes as `npm run demo` |
| Line down for good, then sync | `test/release.test.ts` | Passed: S1126 and S3358 held at the end of the night and named in the report; `night-shift sync` shipped S1126 and left S3358 gate-failed (no unattended repair after the night); a second sync changed nothing |
| Releasing held fixes over GitHub | `test/release.test.ts` | Passed: a held fix pushed to a bare remote, its draft PR opened with the receipt and marked ready after the gate passed; a PR a person closed stays closed |
| SonarSource rules | `eslint` 10.17.0 + `eslint-plugin-sonarjs` 4.2.3 (`configs.recommended`) + `@typescript-eslint/parser` 8.76.0 with `parserOptions.project`, over `src/` | 0 bugs, 0 vulnerabilities, 0 security hotspots; 62 code smells (42 S4624, 20 S3776). Earlier the same day, before this round's refactors: 103, with 2 hotspots (S5852) and 6 S3358 |
| Duplication | `jscpd` 4.3.0, `--min-lines 5 --min-tokens 50`, over `src/` | 0.26% (2 clones, 20 lines) |
| CI workflow | GitHub Actions on vsrupeshkumar/NightShift#2 at `e4dacc0` | Passed: typecheck, coverage, `demo:plug`. The SonarQube Cloud step was skipped: the repository has no `SONAR_TOKEN` secret |

## 2026-12-16: real services (not re-run on 2026-12-17)

| Check | Command | Result |
|---|---|---|
| Real Tirion CLI | Tirion 0.4.0.980, installed with SonarSource's signed installer (`--no-app`, release signature verified with gpgv): `--help`, `vortex setup --help`, `auth status --json`, `providers`, a headless `--prompt … --format result-json --prompt-permission-mode fail-on-ask` run, and the crew's own `runTirion` in Omega's sandbox | Passed for the command-line contract: the flags the crew passes exist; every `TIRION_VORTEX_*` name the crew sets is in the binary; Tirion starts in the sandbox (PATH and HOME reach it). Found and fixed three bugs (see findings) |
| Real Tirion fix | — | Not run: no model provider is set up in Tirion here, and the user declined to add a key |
| Live SonarQube Cloud reads | `npm run live:plan` (no token) and the crew's `SonarClient.gate` / `openIssues` on `SonarSource_sonar-scanner-npm` | Passed: 4 open issues on `master` at `84a3712`, 3 picked; PRs #831, #830 and #829 read OK at their analyzed SHAs and `master` ERROR, matching SonarQube Cloud's API |
| This repository's SonarQube Cloud gate | — | Not run: no SonarQube Cloud project exists for this repository yet, and there is no token |
| Real GitHub PRs | — | Not run: only the fake GitHub API |
| Six-hour unattended night | — | Not run: needs the real tools and a night |
| HawkScan (DAST) | — | Not applicable so far: a CLI with no web app; no `HAWK_API_KEY` |
