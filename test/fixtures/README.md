# Fixtures captured from real tools

These files are real output, captured on 2026-12-16 in this repository's cloud session, not written by hand:

- `tirion-0.4-no-provider.result.json` and `tirion-0.4-no-provider.stderr.txt`: standard output and standard error of
  Tirion 0.4.0.980 (`tirion --prompt … --format result-json --prompt-permission-mode fail-on-ask`) on a machine where no
  model provider was set up. Note that `outcome` is an object and the reason is in `error`.
- `tirion-0.4-auth-status.json`: three of the providers `tirion auth status --json` listed on that machine.
