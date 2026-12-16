# Security

## Reporting

Please report a vulnerability privately, not in a public issue: use "Report a vulnerability" on this repository's
Security tab if private reporting is enabled, or contact the repository owner directly.

## How Night Shift handles access

- **Secrets come only from the environment** (or a local `.env`, which git ignores). They are never read from the
  config file. `night-shift doctor` says whether each one is set, never its value.
- **Tirion gets an allow-list.** It runs in Omega's `LocalSandbox` with `inheritEnv: false` and only the variables in
  `tirion.passEnv`. `GITHUB_TOKEN`, `GH_TOKEN`, `SONAR_TOKEN`, `SLACK_WEBHOOK_URL` and `DISCORD_WEBHOOK_URL` are always
  removed from that list. The exception is
  the SonarQube token, which Tirion receives as `TIRION_VORTEX_TOKEN` when `tirion.vortex` is on. Use a token whose
  account can see only this project, or turn Vortex off.
- **Least privilege on GitHub.** The crew needs a fine-grained token for one repository, with Contents and Pull requests
  set to read and write. It has no merge call. Protect `main` and require the CI and SonarQube checks.
- **Logs are redacted** of the tokens it knows. A test asserts that the GitHub token never reaches any file a night
  writes.
- **Fixes are confined.** Tirion works in a git worktree with workspace access, and asks nothing interactively
  (`fail-on-ask`). The Inspector rejects any change outside the issue's file, any change over the size limits, and any
  edit to tests, CI, lockfiles or settings.
- **Spawned tools** (`git`, `tirion`, the project's test command) are found on `PATH` or set in the config. Run Night
  Shift as a user whose `PATH` you control.
