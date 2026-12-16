# Night Shift: task plan (updated 2026-12-16)

Branch `vsrupeshkumar/quirky-knuth-i8ur7q`, draft PR victrvondoom/Night-Shift#19.

## Done

- The crew: CLI (`start`, `status`, `plan`, `report`, `doctor`, `demo`), Supervisor with drills, the eight-step Omega
  workflow, planner, trust ledger on Omega memory, Inspector, Courier (GitHub and local), patrol, SBAR report (Markdown
  and HTML), delivery to Slack/Discord.
- Crash safety in three layers (Omega journal, saved step results, cached Scribe answers), with the effects ledger as
  proof; `--park-at` drill points.
- Tests: 100+ `node:test` tests, about 95% line coverage, including the automated pull-the-plug test, a full in-process
  night, a GitHub-mode night against a fake GitHub API and a bare remote, and the patrol.
- CI with SonarQube Cloud (`sonar.qualitygate.wait=true`), Dependabot, `sonar-project.properties`.
- Pre-flight with SonarSource's own rules (`eslint-plugin-sonarjs` 3.0.7, recommended set, type-aware): `src/` went
  from 151 findings to 67. All 35 security hotspots and all 32 nested ternaries are gone; 0 bugs and 0 vulnerabilities
  before and after. Left: 47 S4624 (minor) and 20 S3776 (cognitive complexity), which do not affect the default gate.
- Docs: README, `.env.example`, `nightshift.config.example.json`, `docs/architecture.md`, `docs/demo-script.md`,
  `docs/judging-map.md`, `runs/README.md`, `SECURITY.md`.

## Needs the owner (cannot be done from this container)

1. Import the repository in SonarQube Cloud, confirm `sonar.projectKey` and `sonar.organization`, turn off Automatic
   Analysis, add the `SONAR_TOKEN` Actions secret, and make the CI check required on `main`.
2. Review whatever security hotspots SonarQube Cloud raises once it has analyzed the code. SonarSource's ESLint rules
   find none left in `src/`, but SonarQube Cloud also runs its security engine, which the ESLint plugin does not have.
3. Install and sign in to Tirion with Vortex, then run a real night on a real repository:
   `npm start -- --until +6h30m --drill`. Commit its `runs/<night>/` as the six-hour unattended log.
4. Record the demo video from `docs/demo-script.md`.
5. Hackathon eligibility: the rules want a repository started in the hackathon window with Tirion central to the work.
   This history predates that and was written by another coding agent; consider a fresh repository and doing new work
   through Tirion.
