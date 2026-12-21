# StillGone Guard

Recover a protected Git workspace after excluding one agent, one turn or one checkpoint. Inspect the result in an isolated rehearsal, then export a separate checkout. The original checkout and archive stay in place. Guard records explicit editing windows. It has no access to private agent sessions or hosting accounts.

[Narrow a rollback](causal.md) · [Compare fixes and approve delivery](review.md) · [Source](../src/guard) · [Known-answer experiment](../scripts/guard-drill.ts) · [Test cases](../test/guard.test.ts) · [Storage format](vault-engineering.md) · [Git limits](recovery.md#what-the-contract-covers)

## Try the three-agent example

Use Node 22.18 or later and Git. From the StillGone checkout, run these commands.

```sh
npm ci
npm run guard
```

Open the private loopback link. The sample uses local Git repositories, simulated author labels and actual encrypted snapshots. These commands assume no existing `STILLGONE_STATE` or `STILLGONE_KEY` variables.

1. **Through #3**, exclude Claude. In `store.ini`, the cost goes back to 100 while Codex's INR currency survives. The removed price change disappears from staging, a deleted file comes back and the design draft survives.
2. **Through #4**, click **Rehearse rollback**. A reviewer edited the same price line. The replay stops at that checkpoint and identifies the file and layer.
3. Choose **Keep entire file** to retain the complete original sequence for that path, including the excluded edits. Alternatively, remove the dependent checkpoint as well. Save the JSON receipt to compare attempts.

![Selective rollback of a shared configuration file](img/guard.png)

[See the conflict on a phone](img/guard-mobile.png). The browser never accepts an executable, key, source directory or export destination. It shows paths relative to the repository, checkpoint labels, commit identifiers and health. Treat these and downloaded receipts as sensitive. Refresh to see changes since the last load.

## Protect a real repository

Use only local projects you control and are authorized to copy. Review history and tracked files first. This release takes **full snapshots**. Every snapshot includes history reachable from HEAD, the staging area, working changes, tracked deletions and only the untracked drafts you allow. A later `git add` makes a file tracked. History and tracked files may contain secrets.

From your StillGone checkout, choose a new state directory outside the project and an independent key file. The following PowerShell example assumes the parent directory exists and your project is `../app`. Environment variables hold paths only. Set them in each terminal, or pass `--state DIR --key FILE` to every Guard command.

```powershell
$env:STILLGONE_STATE = "../work-archive"
$env:STILLGONE_KEY = "../work.sgkey"
npm run vault -- keygen --key $env:STILLGONE_KEY
npm run guard -- init --repo ../app --include-history --draft notes.txt --limit 64
npm run guard -- watch --every 15 --verify-every 300
```

On bash use `export STILLGONE_STATE=../work-archive` and `export STILLGONE_KEY=../work.sgkey` instead of the first two lines. Use a stable absolute path when running from different directories. Omit key generation if using an existing vault key.

- A draft may be created later. Repeat `--draft` for additional names. Ignored and sensitive draft names are refused. Unlisted untracked files remain outside coverage.
- The quick start creates three directories on the **same disk**. For independent storage, add `--store DIR_A --store DIR_B --store DIR_C` to **init**. Choose three existing storage directories outside the source and keep the key separate.
- Back up the key and the encrypted `timeline.sgc` catalog independently. Keep a copy of the catalog after changes. It records the absolute storage paths. Restore those mount paths for timeline recovery. If only the catalog is lost, matching parts and the key can still be used with [Vault](vault.md) to recover a whole snapshot.
- Watch runs in the foreground until Ctrl+C. Intervals are seconds between completed passes. Each poll reads the index and hashes workspace contents. Unchanged states skip bundle creation. A change triggers capture, three encrypted part writes and a full isolated restore. Unstable or unsupported checkouts produce a capture error and retry on a later poll. A short edit between polls can be missed.
- The default cap is 64 checkpoints, including the baseline. No older copy is automatically deleted. Check space first, then use `npm run guard -- extend --limit 128` if needed. The maximum is 4096. If a turn could not close, retry its end after fixing the storage issue.
- The archive needs stable, private local storage and space for temporary plaintext checkouts. No login service or scheduled OS task is installed. Closing the watcher stops automatic protection.

### Attribute each turn

Use another terminal with the same path variables. Keep a single writer active in **this checkout**. Begin captures pending outside edits as unassigned before starting the named turn. End captures any remaining changes before releasing it.

```sh
npm run guard -- begin --agent Claude
# Let the first agent edit, then wait for it to finish.
npm run guard -- end --agent Claude
npm run guard -- begin --agent Codex
# Let the second agent edit.
npm run guard -- end --agent Codex
npm run guard -- status
npm run guard -- lab
```

For a trusted foreground executable, the equivalent wrapper is `npm run guard -- run --agent Claude -- PROGRAM ARG...`. The program runs in the selected source directory without a shell. It receives your normal environment except the two Guard path variables. Use an actual executable. The wrapper captures after normal completion or a nonzero exit and forwards the exit status when capture succeeds. The watcher is optional during a turn and can add intermediate checkpoints. A force-killed wrapper may leave the turn open. Check status and close it manually after the writer stops.

Agent names are case-sensitive labels supplied by the operator. A second simultaneous editor, formatter or background task inside a turn will share that label. Do not use this as proof of authorship. No model or transcript is consulted.

## Selective rollback

First pin a checkpoint number from `status`. The following are independent examples for a timeline with at least four checkpoints.

```sh
npm run guard -- checkpoint
npm run guard -- rollback --drop Claude --through 4
npm run guard -- rollback --turn 1 --through 4
npm run guard -- rollback --skip 2 --skip 4
npm run guard -- rollback --drop Claude --through 4 --keep price.txt
npm run guard -- rollback --drop Claude --through 3 --to ../review-copy
```

| Option | Effect |
| --- | --- |
| `--drop NAME` | Exclude every captured change by an agent within the selected range |
| `--turn N` | Exclude one numbered turn, including intermediate watcher checkpoints |
| `--skip N` | Exclude one checkpoint's transition from the preceding checkpoint |
| `--through N` | End the replay at that checkpoint. The default uses the latest protected state. Newer edits remain in the original checkout. |
| `--keep PATH` | Preserve **all** turns for a relative path affected by the removal, even the selected agent's changes |
| `--to NEW` | Write a separately verified checkout to a fresh directory, outside the original and backup locations |

The first three selectors combine by union and may be repeated. The first checkpoint is an immutable baseline. Without `--to` the candidate exists only in temporary storage. A blocked replay reports the first conflicting checkpoint and its conflicting paths. Later turns have not yet been evaluated. Receipts show counts and up to 500 file-layer decisions. Running a preview cannot update your branch.

### Test both versions before export

For trusted projects only, request the same check in the original snapshot and in the proposed rollback. Supply an executable after the second separator. This example uses Node's test runner for a project with self-contained tests.

```sh
npm run guard -- rollback --drop Claude --through 3 --to ../tested-copy --test -- node --test
```

The original exit status is a comparison. A candidate failure, missing executable or timeout prevents export. Temporary test files stay out of the result because export uses a fresh copy of the sealed candidate. Both executions have a two-minute timeout, a limited environment and discarded stdout and stderr. Supply a trusted, self-contained check. There is no automatic dependency install. These processes run with your OS privileges, can use the network and **are not sandboxed**. Only run checks on code you trust. With no `--test`, verification covers Git and file state only.

## Continuous verification and full restore

```sh
npm run guard -- status
npm run guard -- check
npm run guard -- check --id 2
npm run guard -- restore --id 2 --to ../complete-copy
```

At startup and every verification interval, the watcher rereads the latest generation and the least recently checked older generation. Verification continues when the source disappears. A manual check covers every generation by default. A successful read requires authenticated storage, matching generation identity, validated artifact digests and an independent Git checkout. Consult each timestamp. A prior check describes the last rehearsal only.

| Status | Interpretation |
| --- | --- |
| healthy | All three parts were intact and the rehearsal passed |
| degraded | Restorable with fewer intact parts. Replace failing storage and create another verified copy. |
| blocked | Too little information survived for a complete restore |
| unavailable | The generation could not be read or verified. Check the key, part locations, Git installation and available disk space. |

CLI exit codes are 0 for success, 2 for a blocked replay, a failing candidate or any non-healthy audit, and 1 for an invalid request or operational error. The foreground command wrapper forwards the command's own code. The watcher emits JSON events and retries transient failures. Check `issue` in status if a capture failed. An interrupted writer can leave `guard.lock`. Check its PID and confirm all writers have stopped before removing a stale lock. Do not delete encrypted parts to free space unless you have independently verified a replacement.

## How replay works

Each checkpoint is a separately restorable Vault generation. An authenticated catalog stores the generation, HEAD, branch, staging tree, workspace fingerprint, agent label, numbered turn and verification result. A writer holds an exclusive file lock. The new catalog is written to a synced temporary file and renamed after successful readback of the new parts. An interruption can leave orphan parts. The catalog cannot detect an intentional rollback to an older valid catalog.

The engine opens the checkpoint immediately before the first omission. It then walks the original transitions in order. Committed entries, index entries and visible files each have a projected version. Unchanged paths retain the projected value. A retained edit on an unaffected path transfers directly. On a shared text path, Git performs a three-way merge using the previous actual version as the base, the projection as the local version and the later snapshot as incoming. Exact transfers between layers are mapped to the projected source to avoid reintroducing a discarded edit through staging or committing. Ambiguous partial staging, conflicting binary edits and incompatible deletes can require manual review. Renames are treated as deletion and addition.

For a linear history, retained committed changes after the anchor are reconstructed as **one synthetic commit per changed checkpoint**, with a StillGone identity. Original commit IDs, author metadata, messages and signatures after the anchor are not preserved in that projection. Empty transitions are omitted. Branch switches, non-linear changes and intervening merges stop replay. Use full restore to preserve an original checkpoint's history exactly.

A structural check compares the computed target against the new checkout, then repacks and restores it independently before optional tests and export. This establishes byte and Git consistency with the plan. A clean text merge cannot establish behavioral independence, particularly across files. Inspect the result and run application tests. Unsupported Git features and size limits from [the recovery contract](recovery.md) still apply. This local beta has no independent security audit.

## Reproduce the 47 / 23 / 11 experiment

```sh
npm run drill:guard
```

The [script](../scripts/guard-drill.ts) creates 59 synthetic files. One agent edits prices in 47 files and another edits currencies in 23. Eleven paths overlap. Each agent creates distinct staged and working values. The script removes the disposable checkout and part A of all four checkpoints. It omits the first agent through #3, verifies 59 staging versions and 59 visible files against independent expected strings, then includes a reviewer's colliding edit at #4. It asserts that the conflict identifies the correct path and creates no destination. This is a controlled test on one machine, with simulated agent labels and storage loss.
