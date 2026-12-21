# Rescue a damaged StillGone package

A developer staged a price of 120, kept editing to 125 and deleted an obsolete file. The checkout disappeared. The backup still has its inventory and Git history, but the staged, working and draft layers are gone. An older review package has the 120 version under another name. An editor export has the 125 version. Can those pieces reproduce the original workspace?

![A rehearsal showing the two smallest combinations of surviving copies](img/rescue.png)

## Run the loss drill

Use Node.js 22.18+ and Git. After `npm ci`, run `npm run salvage` and open the private link printed by the terminal. The exercise creates disposable Git repositories, removes the source, deletes two layers and corrupts another. It then tests a real restore.

1. Open **Rescue**. The review copy has the staged price under `approved.txt`. The build copy supplies the later edit from its staging area. Both have the note. A same-name decoy holds 999.
2. Choose **Review copy + Editor export**. StillGone drops the other two inputs and actually rehearses this smaller set.
3. Turn off **Review copy** and select **Rehearse rescue**. Only the editor export remains. The staged version and note are missing. [See the blocked mobile view](img/rescue-mobile.png).
4. In **Crew room** ask `@inspector gaps` or `@scout copies`. These local commands read the current receipt. **Evidence** lets you inspect or download it. Changing the selection invalidates the previous receipt.

The four inputs give 16 subsets. The planner predicts six sufficient subsets. The two smallest are review plus build and review plus editor. The review copy is essential. The decoy covers nothing. The [integration test](../test/salvage.test.ts) executes all 16 subsets and compares the actual outcomes and output directories to those predictions.

## Recover a real package

Start with a trusted v1 `contract.json` and any surviving package files in a private directory. An independent copy of the contract is useful before a loss. It names paths, file modes, object identities, staged tree and artifact digests. It cannot regenerate missing content by itself.

Use up to eight optional inputs that you own or have permission to copy. Repeat `--donor` for StillGone snapshot directories and `--piece` for individual raw files. The order in the receipt is all snapshots first, then files, in argument order within each group. Only explicitly chosen inputs are considered.

### 1. Rehearse without keeping a new package

```sh
npm run salvage -- --package ../damaged --donor ../review --piece ../export.txt
```

In the browser, toggle a copy and select **Rehearse rescue**. The server accepts a selection from the inputs chosen at launch. It never accepts paths or output locations from the browser. Local inputs display numbered labels. Rehearsals read local code and create disposable plaintext files. Use trusted inputs on private storage.

For JSON on the command line, run the following.

```sh
npm run --silent recovery -- salvage --package ../damaged --donor ../review --piece ../export.txt
```

### 2. Write the verified package to a new private directory

```sh
npm run recovery -- salvage --package ../damaged --donor ../review --piece ../export.txt --out ../repaired
```

The command runs a new rehearsal against the current files. It never edits a selected input. It refuses an existing output or a destination inside an input package. The parent directory must already exist. After verification, it copies the four artifacts and writes the contract last. Keep an independent copy before discarding any original material.

### 3. Restore to a new checkout

```sh
npm run recovery -- restore --package ../repaired --to ../recovered
npm run recovery -- verify --package ../repaired --repo ../recovered
```

For a normal restore all original layer checks still apply. Read the [workspace contract and limits](recovery.md#what-the-contract-covers).

## Interpret the receipt

| Field | Meaning |
| --- | --- |
| `status` | `verified` means the reconstructed artifacts passed their size and digest checks and a fresh Git restore matched the contract. `blocked` means required evidence was absent. |
| `saved` | True only after a new package was written and reread. A browser result is always a rehearsal. |
| `fingerprint` | SHA-256 of the input contract. Compare against a trusted separate record if available. It does not authenticate an unknown source. |
| `rows` | One entry per needed payload in damaged layers. Each entry shows the file identity, the matching sources and a selected witness. Source 0 means the target or its required HEAD. A null witness marks a gap. |
| `minimum` | All smallest source sets covering the required items. An empty set inside this list means the target alone was sufficient. An empty list means no available set was sufficient. |
| `essential` | Sources in every sufficient combination. This is a dependency result for these particular inputs, with no claim that different copies live on independent devices. |
| `sufficient` | Number of subsets predicted to contain all necessary data. The current selection is rehearsed in Git. Choose a smaller set to test that selection separately. |
| `expectedTree`, `tree` | The reference and restored Git staging tree IDs. The restore also checks the current branch, HEAD, files, deletions and drafts. |

A CLI rehearsal returns exit code 0 for a verified restore, 2 for missing evidence and 1 for a failed operation. A blocked run creates no output package. If history is unavailable, the receipt stops at the bundle requirement. Supply an exact copy of the original bundle first.

## How reconstruction works

1. Validate the trusted contract, including paths, identities and size limits. Check the current package against its recorded artifact digests. Skip damaged layers as sources.
2. Require the original history bundle, either in the target or as a byte-identical copy from a donor. Extract its HEAD in isolation. An equivalent branch in a differently packed bundle does not count.
3. Use the original inventory and the capture writer's ordering to determine which changes need bytes, which need modes, and which are deletions. A deletion needs no payload.
4. Look for matching Git blob identities in the selected HEAD, intact deltas and explicitly supplied raw files. Donor snapshots can supply bytes from a different layer or path. A partial donor directory without a contract may supply only complete artifacts matching the target's own digests. A damaged donor contract must be resolved or omitted before use.
5. Enumerate at most 256 subsets over the candidate sources. Equal-size sets use a stable numeric order. Never infer file content from a similar name, timestamp or model output.
6. Rebuild the serialized v1 layers. Require every original byte count and SHA-256 digest. Run the ordinary restore and verify the result independently before writing a new package.

The tool does not search account sessions, remote hosts, unrelated directories, arbitrary Git history or ignored files. It reads explicitly supplied files as raw bytes, including line endings. Avoid supplying secrets. The filename filter can only catch common names. Packages are plaintext and receipts include relative paths and object identifiers. This workflow requires trusted snapshots from a stable filesystem and does not authenticate a replaced contract. It cannot repair a missing contract or invent bytes that have no surviving copy.
