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
- **The control room is its own process, and only reads what the crew writes** (`state.json`, `events.jsonl`,
  `drills.jsonl`, the orders ledger). It never talks to the crew, so it needs no network, works during and after a night,
  and keeps running while drills kill the crew.
- **The page changes only the Night Orders, through the same `leaveOrder` and `cancelOrder` as the CLI,** so a browser
  can do nothing `night-shift order` cannot, and the refusals read the same.
- **Locked to this machine and to the link's key:** bound to 127.0.0.1, a `Host` check against DNS rebinding, and a key
  in the printed link traded for an `HttpOnly`, `SameSite=Strict` cookie (303 to `/`, so the key leaves the address
  bar). Writes also need JSON, `Sec-Fetch-Site`/`Origin` from the page, and a token from the page, because cookies
  ignore ports: another local server's page counts as the same site.
- **No inline code and no `innerHTML`:** the page's CSP allows scripts, styles and requests only from itself, every
  value is written with `textContent`, and the browser test fails on any CSP violation. The morning report is served
  with its inline styles and no script.
- **The page's script is left out of coverage, not of analysis** (`sonar.coverage.exclusions=src/control-room/**`): it
  runs in a browser, which Node's coverage cannot measure. `test/browser/control-room.e2e.ts` drives it in Chromium;
  its server, `src/serve.ts`, is measured like the rest.
- **The browser test is not part of `npm test` or CI:** CI has no browser, and Playwright is not a dependency.
  `test/serve.test.ts` covers the server over HTTP in CI.
- **The page shows the morning report's own plan sentence** (`planSentence`), so the two cannot disagree.


## 2026-12-18: the control room and the morning report in the first version's look

- **Ported the look, not the old app.** The user asked for the first UI's look with the current features. The tokens
  come from the old `web/src/theme.css` (commit 0b11b47): cream paper with grain, ink rules, 2px corners, hard 3px
  shadows, deep blue, coral and chrome yellow, the dither strip on the bar, mono uppercase nav with a yellow active tab,
  a serif headline and a giant wordmark. Every id, route, check and behaviour of the control room is unchanged.
- **Fonts are bundled, not fetched** (EB Garamond, Figtree, Geist Mono; Fontsource 5.3.1 variable Latin subsets, OFL
  1.1, licences beside them): the control room must work with no network. The page loads them from `/fonts/`
  (`font-src 'self'`); the morning report inlines them as data URLs so the file stays self-contained.
- **The help button lives in the bar**, not bottom-left as in the old app: on this page the corner button covered the
  table and log text. Its panel is anchored under it (CSS anchor positioning, with a fixed fallback).
- **Status pills drop the emoji** in the control room and the HTML report; the square already carries the tone. The
  Markdown report keeps them.
- **The browser test runs with reduced motion**, so a smooth scroll is never caught half-way in a screenshot.

## 2026-12-18: setup that follows the repository

- **Settings are detected, not typed.** The user asked for nothing static. `loadConfig` now merges, lowest first:
  defaults, what `detect.ts` reads from the target repository (git remote, base branch, `sonar-project.properties` or
  SonarQube Cloud's `owner_name` import key, the setup and test commands from the lockfile or build file), the config
  file, then the environment. Detection never overrides a value someone wrote down. `NIGHTSHIFT_DETECT=0` turns it off,
  and the tests that check precedence use it.
- **`night-shift init` writes only what it found** and never replaces a file without `--force`. The `.env` it writes has
  every key empty and mode 0600, and it is added to `.gitignore`. The command reports a key as set or missing by
  presence only; it never prints a value.
- **Detection stays synchronous.** `loadConfig` is sync and has many callers, so `detect.ts` runs its read-only git
  lookups with `execFileSync`, under the same guards as `git.ts` (no shell, no credential prompt, no optional locks) and
  a 5-second timeout. SonarJS flags the bare `git` name (`no-os-command-from-path`); every git call in the project runs
  git from `PATH` by design, as the README's requirements say.
- **`doctor` names the page** for a missing SonarQube or GitHub token, from the same key list `init` prints.
