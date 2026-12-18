# Verification

## 2026-12-18: the control room (this container, Node 22.23.5)

| Check | Command | Result |
|---|---|---|
| Types | `npx tsc --noEmit` | Passed |
| Tests and coverage | `npm run coverage` | Passed: 172 tests in 44 suites, 0 failed; 96.49% lines, 84.12% branches, 91.32% functions on `src/`; `serve.ts` 99.11% lines, `orders.ts` and `state.ts` 100%, `demo.ts` 95.14% |
| The control room over HTTP | `node --test test/serve.test.ts` | Passed: 9 tests. The key trade, the lock, the `Host` check, the headers and CSPs, the page's assets, the order and cancel routes with every refusal (415, 403 without the token or from another origin, 413, 400, 404, 409), a live night followed from planning to done, the report, a receipt, the log, path-traversal attempts (404), a taken port, the CLI's usage errors, and `night-shift serve` spawned, signed in to and closed with SIGINT (exit 0) |
| `demo --serve` | `node --test test/demo.test.ts` | Passed: 3 tests; the new one runs the demo with the room, signs in, finds the night done with 4 items shipped and the report served, then closes the room and checks it no longer answers |
| The page in Chromium | `npm run test:browser` (Playwright's Chromium, already on this machine) | Passed, after the last change to the page script: refused an order for `vendor/legacy.js`, left one for `test/report.test.js`, followed a demo night to done, checked the plan sentence, the rows, the KPI cards and the order's status, opened the morning report; no script error and no CSP violation |
| Screenshot | `SCREENSHOTS=<dir> npm run test:browser` | `docs/img/control-room.png` is that run's mid-night screenshot, at 2x |
| Pull the plug with the room open | `node src/cli.ts demo --pull-the-plug --serve --port 0`, polled through the key trade every 250 ms (scratch script) | Passed: the room answered throughout; it showed the crew not running during each drill, then 1 to 4 restarts and 1 to 4 drills; the night ended `done` (4 shipped, 1 rejected), the report was served (200), the demo printed "finished steps repeated: 0", and SIGINT ended it with exit 0 |
| SonarSource rules | the setup below, over `src/` with `src/control-room/*.js` included (browser globals) | 0 bugs, 0 vulnerabilities, 0 security hotspots; 58 code smells (39 S4624, 19 S3776), as before this round; none in `serve.ts` or the page script |
| Duplication | `jscpd` 4.3.0, `--min-lines 5 --min-tokens 50`, over `src/` | 0 clones in 38 files |
| HawkScan (DAST) | — | Not run: no StackHawk API key (the owner declined to provide one). The hawk CLI itself was ready: 6.7.4 from `download.stackhawk.com`, which the Night-Shift environment now allows, its SHA-256 checked against the release manifest, `hawk config` present, the skills up to date |
| CI | — | Not run yet for this commit |

## 2026-12-18: Night Orders (this container, Node 22.23.5)

| Check | Command | Result |
|---|---|---|
| Types | `npx tsc --noEmit` | Passed |
| Tests | `npm test` | Passed: 162 tests, 0 failed, twice; `npm run coverage` below ran them again after the last code change |
| Tests and coverage | `npm run coverage` | Passed: 162 tests in 43 suites, 0 failed; 96.27% lines, 83.86% branches, 90.91% functions on `src/`; `orders.ts` 100% lines, `planner.ts` 100% |
| Orders on their own | `node --test test/orders.test.ts` | Passed: 17 tests (ledger, planner, trust, brief, stand-in, receipt, Scribe) |
| Demo | `node src/cli.ts demo` (what `npm run demo` runs), from a scratch directory | Passed: exit 0, "finished in 29s"; Order 1 shipped first (commit trailer `Night-Shift-Order: 1`), then S1481, S1126 and S3358 (2 attempts) shipped, S2486 rejected; 0 finished steps repeated |
| Pull the plug | `node src/cli.ts demo --pull-the-plug` | Passed: exit 0, "finished in 42s"; 5 crew processes, 4 plugs pulled, 0 finished steps repeated; 2 cut-off steps re-run (fix of AZnsDemo01 a1, gate of AZnsDemo02 a1), 1 replayed by Omega's journal (commit of AZnsDemo01 a1), 1 handed back from its saved result (publish of AZnsDemo03 a1); same outcomes as the demo |
| Cut the cable | `node src/cli.ts demo --cut-the-cable` | Passed: exit 0, "finished in 30s" (31 s wall clock); cut 8 s in, after the order was recorded; restored 11 s later; the crew logged 1 outage ("The line is back after 11s"), held 3 fixes and released 3; S3358 failed its gate once released and was repaired; same outcomes as the demo |
| SonarSource rules | the same `eslint` + `eslint-plugin-sonarjs` 4.2.3 setup as below, over `src/`, compared with the same scan of the last pushed commit (`6bf3787`) | 0 bugs, 0 vulnerabilities, 0 security hotspots; 58 code smells (39 S4624, 19 S3776) against 62 at `6bf3787`; this round adds none |
| Duplication | `jscpd` 4.3.0, `--min-lines 5 --min-tokens 50`, over `src/` | 0 clones (was 2, both older than this round) |
| Real services | — | Not run this round: no change to the SonarQube, GitHub or Tirion clients |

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

## 2026-12-18: the old look (control room, locked page, HTML morning report)

| Check | Command | Result |
|---|---|---|
| Types | `npx tsc --noEmit` | Passed |
| Tests and coverage | `npm run coverage` | Passed: 175 tests, 0 failed; 96.54% lines, 84.22% branches, 91.40% functions on `src/` |
| Browser | `SCREENSHOTS=… npm run test:browser` (Chromium, Playwright) | Passed: 1 test; no script error, no CSP violation |
| Visual review | A Playwright script over a demo night: empty, working and done states, help panel, locked page, the report at 1280 px and on an iPhone 13 | Reviewed by eye; all four fonts report `loaded` on both pages; the only console error is the locked page's expected 401 |
| SonarSource rules | `eslint-plugin-sonarjs` scan over `src/` | 58 code smells, the same count as before this change; 0 bugs, 0 vulnerabilities |
| Duplication | `jscpd` 4, `--min-tokens 50`, over `src/` | 3 clones, 1.87%: two are the font licences (the same OFL text by design), one is the shared `<head>` of the control room's two HTML pages; 0 clones in TypeScript or JavaScript |
| HawkScan (DAST) | — | Not run: no `HAWK_API_KEY` (the user declined to add one) |

## 2026-12-18: detected setup and `night-shift init`

| Check | Command | Result |
|---|---|---|
| Types | `npx tsc --noEmit` | Passed |
| Tests and coverage | `npm run coverage` | Passed: 183 tests, 0 failed; 96.51% lines, 84.48% branches, 91.55% functions on `src/`; `detect.ts` 98.37% lines, `init.ts` 100% lines |
| New tests | `node --test test/init.test.ts` | Passed: 8 tests (re-run after the last `detect.ts` edit) |
| Browser | `npm run test:browser` | Passed: 1 test |
| Pull the plug | `npm run demo:plug` | Passed: exit 0 |
| Real `init` | `night-shift init --repo app` on a throwaway repository with a GitHub remote and an npm lockfile, with no tokens in the environment | Detected `acme/shop`, base `main`, SonarQube Cloud key `acme_shop`, `npm ci` and `npm test`; wrote the config, a `.env` of 8 empty lines with mode 600, and `.gitignore`; listed the keys as missing with their pages |
| SonarSource rules | `eslint-plugin-sonarjs` scan over `src/` | 59 code smells, 1 more than before: `no-os-command-from-path` for the `git` call in `detect.ts` (git runs from `PATH` by design, see decisions); 0 bugs, 0 vulnerabilities |
| Duplication | `jscpd` 4, `--min-tokens 50`, over `src/` | 3 clones, 1.81%, the same three as before; 0 in TypeScript or JavaScript |
| HawkScan (DAST) | — | Not run: no `HAWK_API_KEY` |
| SonarQube Cloud gate | CI step | Not run: no `SONAR_TOKEN` repository secret yet |
