# Night Shift: task plan (updated 2026-12-17)

Repository `vsrupeshkumar/NightShift` (private). It holds the full history: the original account that hosted
`victrvondoom/Night-Shift` was suspended, so the work moved here. Branch `vsrupeshkumar/quirky-knuth-i8ur7q`, draft PR
vsrupeshkumar/NightShift#2.

## Done

- The crew: CLI (`start`, `status`, `plan`, `report`, `sync`, `doctor`, `demo`), Supervisor with drills, the eight-step
  Omega workflow, planner, trust ledger on Omega memory, Inspector, Courier (GitHub and local), patrol, SBAR report
  (Markdown and HTML), delivery to Slack/Discord.
- Crash safety in three layers (Omega journal, saved step results, cached Scribe answers), with the effects ledger as
  proof; `--park-at` drill points.
- Offline-first night:
  - The Inspector checks every fix with SonarSource's own rules on this machine (`eslint-plugin-sonarjs` 4.2.3, 173
    rules) before anything leaves it, base against fix, with SonarQube-style issue tracking across moved lines.
  - SonarQube's answers are kept in `.nightshift/sonar-cache/` (issues snapshot and rule descriptions); without the line
    the crew plans from the snapshot, re-checked by the analyzer, or from the analyzer alone.
  - The Lineman: outages on record, fail-fast while down, probes after 1, 2, 4 s and so on up to once a minute.
  - Held fixes: a checked, committed fix that cannot be pushed or gated waits on its local branch. Once the line is
    back it goes out between fixes or on patrol; while the crew works it waits for the gate, and a failed gate queues a
    repair. When only held fixes are left, the crew waits for the line until the night ends.
  - `night-shift sync` for a night that ended with the line down: release, gate, one patrol, fresh report, re-delivery
    of the channels that had failed.
  - `npm run demo:cable`: the simulator's line is cut mid-night and restored; same outcomes as a night with the line up.
- Tests: 140 `node:test` tests in 38 suites, about 95% line coverage, including the automated pull-the-plug test, a
  GitHub-mode night against a fake GitHub API and a bare remote, a night whose line never comes back followed by
  `night-shift sync`, and the cut-the-cable demo.
- CI with SonarQube Cloud (`sonar.qualitygate.wait=true`), Dependabot, `sonar-project.properties`.
- Pre-flight with SonarSource's rules over `src/`: 0 bugs, 0 vulnerabilities, 0 security hotspots; 62 code smells
  (42 S4624, 20 S3776). Duplication 0.26%.
- Docs: README, `.env.example`, `nightshift.config.example.json`, `docs/architecture.md`, `docs/demo-script.md`,
  `docs/judging-map.md`, `runs/README.md`, `SECURITY.md`.

## Next in this session

1. Night Orders: plain-language tasks for the crew (`night-shift order "…"`), planned first, checked like any fix.
2. A control room: `night-shift serve` on 127.0.0.1 with the night's state, orders and the report, no external assets.

## Needs the owner (cannot be done from this container)

1. Import `vsrupeshkumar/NightShift` in SonarQube Cloud, then put its project key and organization in
   `sonar-project.properties` and the README badge (both still name `victrvondoom`). Turn off Automatic Analysis, add
   the `SONAR_TOKEN` Actions secret, and make the CI check required on `main`.
2. Review whatever security hotspots SonarQube Cloud raises once it has analyzed the code. SonarSource's ESLint rules
   find none left in `src/`, but SonarQube Cloud also runs its security engine, which the ESLint plugin does not have.
3. Install and sign in to Tirion with Vortex, set up a model provider, then run a real night on a real repository:
   `npm start -- --until +6h30m --drill`. Commit its `runs/<night>/` as the six-hour unattended log.
4. Record the demo video from `docs/demo-script.md`.
5. Hackathon eligibility: the rules want a repository started in the hackathon window with Tirion central to the work.
   This history predates that and was written by a coding agent; consider doing new work through Tirion.
