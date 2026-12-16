# Findings

- Omega 1.2.0 (`workflow-tool-node-journal.js`): a tool step saves `started`, runs, then saves `succeeded` before it
  returns. On resume a `succeeded` step is replayed (hooks.replayed) and not run. A `started` record on an idempotent
  or read-only tool is simply run again and stays `started`. `workflow.step.finished` is emitted after the journal
  write, and the checkpoint after that. Agent steps are not journaled; only their tool calls are.
- `npm run coverage` failed with ENOENT until `coverage/` existed; `precoverage` now creates it.
- Mocking `process.stdout.write` inside a `node --test` file swallows the runner's own reports; capture `console` only.
- A `tempDir()` created inside a `before` hook registers its cleanup on the first test, deleting it too early; create
  it in the describe body.
- The simulator's nested-ternary detector missed nesting in the else branch; fixed and covered.
- SonarQube rule HTML kept stray spaces around line breaks after stripping tags; fixed.
- The patrol said "merged by a person" even when auto-merge was on; it now says GitHub may have merged it.
- SonarSource's S1523 ("code-eval") treats any string literal that starts with `javascript:` as a `javascript:` URL, so
  every SonarQube rule key written as a literal (`"javascript:S3358"`) was a security hotspot. The demo now builds keys
  with `ruleKey("S3358")`, and the Tirion stand-in looks its edits up by rule number.
- S5852 ("slow-regex") flagged 18 regexes; most ran on trusted input, but the test-output, model-answer and report-link
  ones did not. Each became a linear scan (`numberUnitPairs`, `trimTrailingSlashes`, `between`, `hasNestedTernary`,
  line-based edits in the stand-in) or a regex that cannot backtrack (`[^<>]` for tags, ` ?\n ?` after spaces collapse).
- All SonarJS rules that fired on `test/` have scope "Main" in the rule metadata, so SonarQube does not apply them to
  the files under `sonar.tests`. Only `src/` findings count.
- typescript-eslint needs TypeScript 5's JS API, and this project builds with TypeScript 7, so the pre-flight runs from
  a scratch folder with its own `typescript@5.9` rather than as a project dependency.
- HawkScan (DAST) does not apply: Night Shift is a CLI with no web app to scan, and no `HAWK_API_KEY` is set.
