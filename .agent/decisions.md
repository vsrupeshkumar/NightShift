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
