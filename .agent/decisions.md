# Decisions

- **Node 22 + TypeScript run directly** (type stripping), so there is no build step; `tsc --noEmit` checks types.
- **Omega workflows with a file journal** for crash resume, rather than a home-grown step runner, because "runs on
  Omega" is a requirement and the journal gives replay of finished steps.
- **Saved step results on top of the journal**, because Omega's journal leaves a cut-off idempotent tool's record at
  `started` and runs it again; saving each result before it counts as finished closes that window.
- **The Scribe's answer is cached per attempt** because Omega journals tool calls inside agent steps, not the answer.
- **Idempotent side effects regardless** (commit-once via the `Night-Shift-Run` trailer, findByHead before creating a
  PR), so even a step that legitimately reruns does no double work.
- **No merge call anywhere.** Auto-merge is opt-in and delegates to GitHub's required checks.
- **Two judges per fix:** the project's tests (green before and after) and SonarQube's quality gate on the exact SHA.
- **Trust as Beta(1 + good, 1 + bad) per rule**, benching after 3 judged attempts below 0.35, kept in Omega memory.
- **The demo fakes only SonarQube and Tirion**, at their process/HTTP boundaries; the rest is the real crew.
- **`.env` is loaded only when the CLI runs as a program**, never inside `main()`, so tests cannot pick up a developer's
  real secrets; values already in the environment win.
- **Hold, don't redo:** a fix that passed the Inspector and was committed while the line was down waits on its local
  branch ("held") and goes out once the line is back. Nothing about the fix depends on the network, so nothing is
  thrown away.
- **No unattended repair after the night:** `night-shift sync` sends out what was held and records SonarQube's verdict,
  but a failed gate is left for a person, as it would be on patrol.
- **Outages are dated from the call that failed**, the earliest moment the crew can vouch for, not from when the
  failure was noticed.
- **The demo's cable cut happens outside the crew's process,** in the simulator, so the crew finds out the way it would
  on a real night: by a call that fails.
- **Night Orders are an event-sourced, append-only ledger** (`.nightshift/orders.jsonl`: add, cancel, plan, skip,
  return), folded on every read. Nothing is rewritten, so a kill mid-write loses at most the last line, and no lock is
  needed: an order's number is its place among the `add` lines, and `addOrder` finds its own by a random ref.
- **The plan reaches the orders ledger before the night's state.** A restart re-plans the orders that night already
  holds; a cancel that lands in between wins, and the night drops that order.
- **Orders skip the rule filters, not the guards.** A person chose the task, so rule types, severities, allow/deny lists,
  the trust bench and issue history do not apply. Path rules, protected paths, a missing file, the per-file cap, the fix
  limit and the risk budget do, and the scope guard, tests, SonarSource's rules and SonarQube's gate judge the change.
- **Orders never touch the trust ledger.** It measures how well the crew handles a SonarQube rule; an order is not one.
- **An order the night did not carry out goes back to waiting** (not started, or an error of the crew's own); a rejected
  or failed change is a verdict, so that order stays with its night and the report hands it to a person.
- **A night with orders survives SonarQube refusing to list issues.** If the issue list cannot be had at all, the night
  goes ahead on the orders alone and says so; with no orders it still stops, since there would be nothing to do.
- **Refuse a bad order when it is left,** not in the morning: a missing, protected or excluded file is a usage error.
