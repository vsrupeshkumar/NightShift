# Undo one change inside an agent turn

Run `npm ci` with Git and Node 22.18+, then `npm run drill:causal`. The drill creates a disposable repository with labeled, simulated agents. It checks the exported source, leaves the working copy intact, adds one encrypted backup generation, restores it, and rehearses three volume losses.

| Stage | Cost | Tax | Unit | Expected quote |
| --- | ---: | ---: | --- | --- |
| Baseline | 100 | 0 | USD | 100 USD |
| Claude changes two statements and another file | 120 | 5 | USD | 125 USD |
| Codex changes currency on the same line | 120 | 5 | INR | 125 INR |
| Undo statement 1 of Claude's turn | 100 | 5 | INR | 105 INR |

The test asserts both the amount and currency. In this history the later currency edit overlaps the whole function and whole checkpoint alternatives. Both stop for review. The narrower replay also preserves Claude's change to price.txt.

## Use a protected checkout

Follow [Guard setup](guard.md) and set STILLGONE_STATE and STILLGONE_KEY to the archive and key paths. Run `npm run guard -- lab` with those settings to open your timeline. Choose a single checkpoint, choose **One statement** or **One function**, enter a repository-relative path and symbol, then rehearse. The browser cannot launch commands or export files. The default demo without settings uses text files and the checkpoint controls.

The commands below illustrate a repository with quote.cjs, a function named quote and tests runnable with Node. Substitute your own checkpoint, path and check. Statement numbers start at 1 in the function body **after** the selected checkpoint. Omit --statement for a whole function. Pin --through when comparing repeated runs.

```sh
npm run guard -- slice --id 2 --path quote.cjs --symbol quote --statement 1 --through 3
npm run guard -- trials --id 2 --path quote.cjs --symbol quote --statement 1 --through 3 --test -- node --test
npm run guard -- slice --id 2 --path quote.cjs --symbol quote --statement 1 --through 3 --to ../candidate --test -- node --test
```

Each trial independently reconstructs the original and candidate. The receipt shows conflicts, exit codes, timings, signatures and the narrowest changed candidate that passed. Inconsistent original pass/fail outcomes, launch errors or signals on the original suppress a recommendation. Blocked trials skip the check. Verify that your test actually exercises the affected behavior. A passing exit code alone cannot establish correctness.

Only use trusted commands and workspaces. Tests run with host privileges, a reduced environment and a two-minute timeout per invocation. The disposable checkouts contain protected files and history. Ignored dependencies may need a separate test harness. A failed candidate check prevents export. Without --test, verification covers Git and file identity only.

To bind the selection to a one-time [review](review.md), run the following at the latest stable checkpoint, then approve and deliver using the returned code and current revision.

```sh
npm run guard -- review --skip 2 --path quote.cjs --symbol quote --statement 1 --through 3 --request incident-22
```

## How dependency checks work

See [language support and release drills](languages.md) for the additional Tree-sitter grammars and [the Chrome extension](../extension/README.md) to send a GitHub selection into this workflow.

The TypeScript parser reads valid UTF-8 JavaScript and TypeScript up to 1 MiB per source file. Supported selectors are named top-level functions, single-variable block-bodied arrows or function expressions, and named class methods such as Cart.sum. Use a simple identifier or Class.method. Select a changed node that exists in both versions. For a statement the parser matches a unique direct child by syntax kind and simple binding where available. Repeated ambiguous expressions, structural additions, deletions and renames need a broader manual review.

The projection replaces the selected span with its earlier text, reparses it and replays subsequent edits across the working tree, index and commits. Later direct overlap, possible new readers of a changed binding, and changed references to the symbol can stop export. The receipt identifies the checkpoint, agent, file, Git layer and reason. Paths and symbol names may be sensitive. Keep receipts private.

This is conservative static analysis. Names can coincide in different scopes. Dynamic dispatch, aliases, side effects, reflection, changed contracts and dependencies outside the tracked sources can evade the checks. Use actual project tests and inspect the diff. Agent identity still comes from exclusive labeled turns.

## Prove recovery after volume loss

```sh
npm run guard -- resilience --id 3
npm run guard -- watch --every 15 --verify-every 300
```

The watcher continues regular restore audits and rotates an additional checkpoint through the three possible two-volume combinations. A mask excludes A, B or C without changing files. Each result is stored in the encrypted catalog and shown on the timeline after refresh. The manual command exits with code 2 if any pair fails. Shared disks remain a common failure point. These extra rehearsals increase I/O and can lengthen polling intervals.

## Update a portable backup

```sh
npm run guard -- pack --to ../portable
npm run guard -- sync --to ../portable
npm run guard -- unpack --state ../portable --id 3 --to ../restored
```

Sync requires a matching ordered checkpoint prefix and the same key. It authenticates existing blocks, retains a digest and length index, reads new packages in 1 MiB chunks and compares matching bytes before reuse. It writes new immutable blocks, verifies the new checkpoint packages and renames a checked encrypted manifest into place. An unchanged sync reports zero archive bytes written. Existing blocks are still read. Memory for the lookup index grows with the number of blocks. Lost shared blocks can affect several generations.

Keep the original volumes. An interrupted write can leave unreferenced blocks, a temporary manifest or a guard.lock file. Check that no writer remains before removing a stale lock. Rehearse restore before retiring any copy.

## Adapt agent admission to observed outcomes

```sh
npm run guard -- policy --agent Codex --strategy bucket --capacity 6 --interval 60 --adaptive
npm run guard -- run --agent Codex -- node --test
npm run guard -- policy --agent Codex
```

Only opted-in buckets learn from the last eight completed Guard run commands. Exit zero counts as success. Effective capacity is the configured capacity times (successes + 2) divided by (observations + 2), rounded down with a minimum of one. A first failure reduces six starts per minute to four. Eight subsequent successes restore six. Limits govern new turn starts. They do not measure model quality or control CPU, token spend or external processes. Manual begin/end turns supply no outcome. Reconfigure without --adaptive to return to a fixed policy.
