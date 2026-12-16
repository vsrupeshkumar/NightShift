# Verification (2026-12-16, this container, Node 22.23.5)

| Check | Command | Result |
|---|---|---|
| Types | `npx tsc --noEmit` | Passed |
| Tests and coverage | `npm run coverage` | Passed: 100 tests in 30 suites, 0 failed; 95.45% lines, 79.34% branches, 89.43% functions on `src/` |
| Demo | `npm run demo` | Passed: exit 0 in 26 s; 3 shipped, 1 rejected; 0 finished steps repeated |
| Pull the plug | `npm run demo:plug` | Passed: exit 0 in 38 s; 5 crew processes, 4 plugs pulled, 0 finished steps repeated; 2 cut-off steps re-run (fix, gate), 1 step replayed by Omega's journal (commit), 1 handed back from its saved result (publish) |
| GitHub path | `test/github-night.test.ts` | Passed against a fake GitHub API, a bare git remote and the simulator: 3 PRs, gate on each PR, ready and auto-merge only after the gate passed, token never on disk |
| `.env` loading | `doctor` in a scratch folder | Passed: `.env` fills unset variables; the shell's values win |
| CI workflow | GitHub Actions on PR #19 | See the PR's checks |
| Real Tirion | — | Not run: no Tirion install or account here |
| Real SonarQube Cloud gate | — | Not run: no SonarQube Cloud project or token here |
| Real GitHub PRs | — | Not run: only the fake GitHub API |
| Six-hour unattended night | — | Not run: needs the real tools and a night |
| HawkScan (DAST) | — | Not applicable: a CLI with no web app; no `HAWK_API_KEY` |
