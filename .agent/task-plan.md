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
- Docs: README, `.env.example`, `nightshift.config.example.json`, `docs/architecture.md`, `docs/demo-script.md`,
  `docs/judging-map.md`, `runs/README.md`, `SECURITY.md`.

## Needs the owner (cannot be done from this container)

1. Import the repository in SonarQube Cloud, confirm `sonar.projectKey` and `sonar.organization`, turn off Automatic
   Analysis, add the `SONAR_TOKEN` Actions secret, and make the CI check required on `main`.
2. Review security hotspots in SonarQube Cloud once analyzed (expect S4036: tools spawned from `PATH`).
3. Install and sign in to Tirion with Vortex, then run a real night on a real repository:
   `npm start -- --until +6h30m --drill`. Commit its `runs/<night>/` as the six-hour unattended log.
4. Record the demo video from `docs/demo-script.md`.
5. Hackathon eligibility: the rules want a repository started in the hackathon window with Tirion central to the work.
   This history predates that and was written by another coding agent; consider a fresh repository and doing new work
   through Tirion.
