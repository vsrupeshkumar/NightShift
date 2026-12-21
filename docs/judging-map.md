# Judging map

Where to find each part of the hackathon brief in this repository, and its status as of this commit. "Not done"
means something that cannot be finished from inside the repository, such as a real overnight run or a video.

## Submission checklist

[Official Night Shift rules](https://www.wemakedevs.org/hackathons/nightshift/rules) · [Schedule](https://www.wemakedevs.org/hackathons/nightshift/schedule)

- Confirm the repository is public, licensed and eligible under the event dates. Verify actual Tirion development and Omega execution.
- Link the real SonarQube project and the event gate result on main. A local test run cannot establish gate status.
- Preserve at least six hours of unattended operation in the run log, including evidence of recovery if the supervisor restarts a worker. Check for private data before sharing.
- Submit a video of at most three minutes and the feedback form by December 23, 2026 at 11:59 PM IST. Capture real activity. The fixture scripts in this repository are for local regression testing.

### Suggested recording order

| Time | Live evidence |
| --- | --- |
| 0–35 s | Show the developer chore and Tirion building or revising the agent. |
| 35–80 s | Show Omega running the crew and the actual timestamped log. |
| 80–125 s | Interrupt a worker. Show resumption from the last completed step and compare the ledger before and after. |
| 125–155 s | On a protected workspace show one rollback, the later work preserved and a project-level check. |
| 155–175 s | Show the morning report, six-hour log interval and the event gate on main. |

## Requirements

| Requirement | Where | Status |
|---|---|---|
| A team of AI agents does an overnight chore | Eight roles (README, "The crew"); `src/night.ts`, `src/workflow.ts`. The chores are SonarQube's issues and the Night Orders people leave in plain words (`night-shift order`, `src/orders.ts`) | Done |
| Built with Tirion | Tirion is the Fixer: `src/tirion.ts` runs it headless as an Omega subagent, and the brief asks it to check its work through Vortex | Code done and tested with a stand-in. Checked against the real Tirion 0.4.0.980: its flags, its Vortex variables, and its result JSON for a run with no model (replayed in the tests). **Not done:** a real fix, which needs a model provider set up in Tirion |
| Runs on Omega | `@future-agi/omega-core` 1.2.0 and `@future-agi/omega-memory` 1.2.0; see below | Done |
| Saves progress to disk and resumes | Omega journal and checkpoints, saved step results, `state.json` (docs/architecture.md) | Done |
| Timestamped logs in `runs/` | `runs/<night>/night-shift.log`, `events.jsonl`, `effects.jsonl`, `drills.jsonl` | Format done. **Not done: a log of at least 6 unattended hours**, which needs a real night (`npm start -- --until +6h30m`) |
| Pull-the-plug test: no finished work repeated | `npm run demo:plug`, `test/pull-the-plug.test.ts`, `night-shift start --drill` | Done: 4 plugs pulled, 0 finished steps repeated |
| SonarQube Cloud quality gate passes on `main` | `.github/workflows/ci.yml`, `sonar-project.properties` | Config done. Checked locally with SonarSource's own rules: no bugs, vulnerabilities or security hotspots in `src/` (README, "This repository's own quality gate"). **Not done:** import the project in SonarQube Cloud, add the `SONAR_TOKEN` secret, confirm the key and organization, and let the gate run |
| README and `.env.example` | `README.md`, `.env.example`, `nightshift.config.example.json` | Done |
| Demo video, 3 minutes at most | `docs/demo-script.md` | Script done. **Not done:** the recording |

## Scoring

| Criterion | Points | Evidence |
|---|---|---|
| Tirion and SonarQube | 25 | SonarQube supplies the issues (`src/sonar.ts`; `npm run live:plan` reads them live from SonarQube Cloud with no keys). Its quality gate on the PR's exact head SHA decides every fix. Its new findings drive Tirion's repair brief. SonarSource's own rules (`eslint-plugin-sonarjs`) check every fix on this machine before it can leave, and stand in for SonarQube when the line is down. Tirion runs headless with `fail-on-ask` and can check its work through Vortex. This repository gates itself on SonarQube Cloud in CI |
| Omega | 25 | `defineWorkflow`, `AgentWorkflowRunner.run`/`resume`, `FileOmegaDurableTaskJournalStore`, `toolStep`/`agentStep` with `idempotent` and `readOnly` annotations, `CommandSubagentRunner` and `LocalSandbox` for Tirion, `ProviderRegistry` and `createProviderFromModel` for the Scribe, and `FileMemoryStore` for the trust ledger across nights |
| Tools working together | 20 | One eight-step workflow per fix. A Night Order a person writes goes through the same workflow: Tirion carries it out, SonarSource's rules and the tests check it, and SonarQube's gate judges its PR (`test/orders.test.ts`, and the demo's first item). `test/github-night.test.ts` runs a GitHub-mode night end to end against a fake GitHub API, a bare git remote and the SonarQube simulator |
| Real team trust | 20 | Never merges; tests, SonarSource's rules on this machine and the gate as three judges; scope guard; receipts; a trust ledger that benches rules; secrets kept from Tirion; the token never written to disk (tested); stands down on a red base; a night that survives the network going down (`npm run demo:cable`, `test/release.test.ts`); a control room a person can watch and leave orders in, open only to this machine and the key it prints (`src/serve.ts`, `test/serve.test.ts`) |
| Demo | 10 | `npm run demo`, `npm run demo:plug`, `npm run demo:cable`, `docs/demo-script.md`. Each demo night starts with a Night Order and ships it first. Add `-- --serve` to follow the night in the control room (README, "Watch the night"; `docs/img/control-room.png`), which stays up while the plug is pulled; `npm run test:browser` drives it in Chromium |
| Bonus: best morning report | — | SBAR handover in Markdown and an HTML one-pager: what went wrong first, what needs you, the trust ledger, and drills with timings. The control room links it, and every receipt, as soon as they are written |
