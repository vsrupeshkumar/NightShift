# StillGone operator guide

StillGone answers a narrow question. If the original checkout and remote disappear, can the selected files and staged changes be restored from this package alone?

If your contract survives and some package files are missing or damaged, see [Rescue a damaged package](rescue.md).

## Five minutes with the lab

Run `npm ci` in this repository, then `npm run lab`. Open the private URL in your terminal on the same machine. The standalone lab binds to loopback, requires a random key, and exposes no maintenance commands. In the existing Night Shift control room, select **Recovery lab** to use the same experiments.

Start with case 15. The original commit contains 100. The developer staged 120, edited the file again to 125, deleted a tracked file, and approved one untracked note.

1. **History only** recovers the commit, reversing the deletion and losing the note.
2. **Visible files** restores the editor view, including 125. The staging area still contains 100.
3. **Layered restore** also reconstructs the index. The next ordinary staged tree contains 120.

The price check reads the restored file and asks only whether it contains a positive integer. A pass with a mismatching workspace is a false green. This deliberately small check makes the limitation easy to see. It measures no general application correctness.

Select **Run 16 cases** to exercise every combination of staged change (1), working edit (2), deletion (4) and approved draft (8). Select any cell to compare results or **Evidence** for the smallest observed failure per method and property. A mask is the sum of the active bits. Compare runs only on the same cases. The synthetic suite documents behavior on these fixtures, not reliability across arbitrary repositories.

**Withhold a layer** skips applying each delta in turn. StillGone verifies the complete input first. This measures the effect of skipping a layer, while a physically missing or damaged artifact blocks a normal restore. The original package is unchanged. **Crew room** provides four deterministic commands for explanations, inventory, report status and replay. It has no general-purpose prompt executor or external model connection.

## Native Git comparison

Run `npm run baseline` to test a stronger alternative on 16 disposable repositories. The script takes no paths. It prints the local Git version, the total counts and a JSON record per case. On Git 2.56.1 on Linux the measured results were as follows.

| Procedure | Exact restores | Source workspaces changed during capture |
| --- | ---: | ---: |
| Git stash including untracked files, all-refs bundle, apply with index | 16/16 | 15/16 |
| StillGone package and layered restore | 16/16 | 0/16 |

The [benchmark](../scripts/git-baseline.ts) creates the same four kinds of pending work as the lab. It removes the ignored test marker from both inputs. It captures a StillGone package and checks the source against the contract, including an extra byte comparison of the source index. It then runs [Git stash](https://git-scm.com/docs/git-stash) with `--include-untracked` on that disposable source and measures the live workspace again. The script bundles all refs including the stash if present, removes the fixture and reconstructs each result in a fresh directory. It applies the stash with `--index`. Both outputs go through the same verifier.

Only case 0 starts clean. Stashing deliberately clears pending changes in the other 15 cases. That is expected behavior and does not imply data loss. The experiment compares this specific procedure. Other Git workflows can keep work in place. StillGone automates the capture, independent rehearsal and mismatch report while the active checkout stays available. These fixtures give both methods the same intended draft set. A real stash with `--include-untracked` has broader scope than explicit draft selection.

## Bring a trusted local repository

Use a stable, **trusted** Git working tree you are authorized to copy. Quit other writers first. Choose an existing private parent directory and new package and destination names. From the NightShift checkout, use paths appropriate to your machine.

```sh
npm run recovery -- capture --repo ../my-app --include-history --out ../my-app-snapshot --draft notes/idea.md
npm run recovery -- rehearse --package ../my-app-snapshot
npm run lab -- --package ../my-app-snapshot
```

Omit `--draft` to exclude all untracked files, or repeat it with exact repository-relative paths using forward slashes. An ignored file is ineligible. Common credential filenames are refused for drafts. **All tracked files and history reachable from HEAD can contain secrets.** There is no secret detection guarantee, encryption, remote upload or off-device redundancy. Protect the package with access controls and encrypted storage. Keep an independent copy on storage that will survive the loss you are rehearsing.

The CLI above requires explicit approval to capture history. The browser cannot select an arbitrary source path. With a local package selected, its comparisons include paths and Git object IDs. The JSON download is private. The lab does not execute the recovered application's scripts or publish anything to GitHub. Only open trusted local packages. Digests catch accidental damage, not an attacker replacing both the package and its manifest.

## Restore and check

```sh
npm run recovery -- restore --package ../my-app-snapshot --to ../my-app-recovered
npm run recovery -- verify --package ../my-app-snapshot --repo ../my-app-recovered
npm run recovery -- omissions --package ../my-app-snapshot
```

A new destination is mandatory. No remote is configured. Inspect the output before you continue work. A completed comparison exits with code 2 if the layered restore differs, 1 on execution failure and 0 on a match. A differing completed restore is kept for inspection. The verifier counts **all** unexpected files, including ignored files created after restore. Verify before running tools that create caches.

## What the contract covers

- One current local branch or detached HEAD and reachable history in a Git bundle.
- File modes and blob identities in a fully merged index. The reference tree is built using scratch Git objects and an alternate index. No commit is made. Matching a tree does not predict the commit message, author, timestamp or commit SHA.
- Raw visible tracked files, deleted tracked paths and explicitly selected drafts. Separate files store staged, working and draft changes. The verifier independently walks the restored directory and reads Git's index.
- Per-artifact SHA-256 digests, Git version, timestamps, recovery duration and exact mismatch lists. The manifest and all four artifacts are required.
- Same-platform ordinary checkouts are the target. Windows uses Git's mode for tracked files. ACLs, owners, timestamps and empty directories are outside the contract. A capture checks state twice to detect ordinary concurrent edits. This is not a filesystem snapshot.

This release does not capture other branches, stashes, multiple worktrees as a unit, ignored data, remote issues, pull requests, hooks, hosting credentials or AI sessions. It does not restore account access. Deletions apply to the restored working directory. Git history retains earlier content.

Use regular UTF-8 paths. Conflicts, sparse or partial clones, shallow history, active merges, submodules, symlinks, LFS and complex file/directory replacements are outside the supported scope. Some such inputs are rejected at capture. A rehearsal is the check for a specific package. Limits include 30,000 records per inventory, 32 MiB per workspace file or serialized delta, 256 MiB for the bundle and the scanned workspace each, and a 60-second timeout per Git command. This prototype targets modest workspaces. Large repositories can require substantial RAM and disk.

## Persistence and interruption

```sh
npm run experiment
npm run recovery -- case --mask 1
npm run drill:crash
npm run recovery -- resume --id RUN_UUID
npm run lab -- --id RUN_UUID
```

Replace RUN_UUID with the directory name printed by the standalone CLI. Standalone runs live in `.stillgone/runs/`. The embedded control room uses its configured state directory's `recovery/` folder. Each run contains an atomically replaced run.json, file-backed Omega journal, temporary trial directory and Markdown report. The local package path is kept separately from exported receipts. Closing the lab stops an active worker. After a forced stop the private scratch directory can contain partial material until resume or local cleanup. Retain evidence only as long as necessary.

The drill terminates a child process during the second trial, resumes it with the same run ID, and compares the first observation byte for byte. Completed observations are reused. A trial interrupted before a result is persisted can be repeated in a new directory. This checks process interruption, not hardware power failure.

## Reproduce the checks

```sh
npm run typecheck
node --test test/recovery.test.ts test/sonar.test.ts
node --test test/browser/recovery.e2e.ts
```

The browser test needs Playwright resolvable by Node and its Chromium installed, or a compatible browser at `CHROMIUM_PATH`. Set `SCREENSHOTS` to a private directory for desktop and mobile captures. The bundled screenshots show synthetic data only.
