# Demo video script (under 3 minutes)

Record a terminal and a browser. Everything below runs from a fresh clone with `npm ci` done. Say on screen that the
demo's SonarQube and Tirion are stand-ins; if you can, close with a real night's PR (the last scene).

| Time | Show | Say |
|---|---|---|
| 0:00–0:15 | The README's first lines | "Night Shift is a crew of AI agents that works through your SonarQube issues while you sleep. Omega runs the crew, Tirion makes each fix, SonarQube's quality gate decides, and a person merges in the morning." |
| 0:15–0:30 | `npm run demo:plug` starting | "This is the keyless demo: a SonarQube simulator and a scripted Tirion stand-in. Everything else is the real crew. Before bed, a teammate left it a Night Order in plain words: add a safety-net test before anyone refactors report.js. And I'm going to pull the plug on it four times." |
| 0:30–1:10 | The log scrolling: Dispatcher picks the order and 4 of 7 issues, Fixer briefs Tirion, Inspector runs the tests, Courier commits | Name each role as its line appears. Point at the Dispatcher's lines: "the order goes first, and it left three issues alone; the report says why." Point at `Order 1 … shipped`: "the order went through the same checks as any fix: the tests, SonarSource's rules, SonarQube's gate." |
| 1:10–1:35 | The `🔌 Drill` lines and `Back on shift … Resuming` | "SIGKILL to the whole process group, mid-fix. The Supervisor brings it back, and Omega's journal picks up where it stopped. One drill stops the crew right after Omega journaled a commit: on restart the journal replays it, and git shows one commit, not two." |
| 1:35–1:50 | The summary: `finished steps repeated: 0` | "Five processes, four plugs pulled, zero finished steps repeated. That number comes from a ledger of every step's start and finish, not from a log message." |
| 1:50–2:30 | `morning-report.html` in a browser: what went wrong, needs you, the trust ledger, the resilience table | "The handover opens with what went wrong. A test went red, so that fix never left the machine. SonarQube failed one fix, and Tirion repaired it in a second attempt. One rule is benched: the crew's record on it is too poor to try unattended." |
| 2:30–2:50 | A receipt, and `git log --branches='night-shift/*'` | "Every fix has a receipt: the issue, the scope, the tests before and after, and the gate." |
| 2:50–3:00 | A real night's draft PR with SonarQube's check, if you have one; otherwise the README's "Run it on your own code" | "On your repository, the Courier opens draft PRs. A PR is marked ready only after SonarQube passes it, and Night Shift never merges." |

**The offline cut.** To show a night without a network instead of the plug, run `npm run demo:cable` and swap two scenes:

| Time | Show | Say |
|---|---|---|
| 1:10–1:35 | `[cable] CUT`, the Lineman's "The line is down", the Dispatcher's "held" lines, then `[cable] RESTORED` and "The line is back" | "Now I cut SonarQube's line, and the crew isn't told. It keeps fixing on this machine, checked by SonarSource's own rules, and holds what it can't send. The line comes back, and the held fixes go out: SonarQube's gate still has the last word, and it sends one fix back for a repair." |
| 1:35–1:50 | The summary: `Cable: cut … restored …` and `The crew's view: 1 outage on record …; fixes held: 3; released: 3.` | "Same outcomes as a night with the line up. The report has a section on the line: every outage, and each fix that was held and released." |
