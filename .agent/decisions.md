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
