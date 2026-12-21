# StillGone Vault

Keep a restorable copy of your **next staged commit** and your **later working edits** even when the hosting account, laptop, original backup inventory and Git bundle become unavailable together. Protection needs to happen **before** the loss. An existing [StillGone package](recovery.md) also works as the starting point.

![Scattered damage with all three volumes affected and all seven blocks recoverable](img/vault.png)

## Try the failure in a minute

Run `npm ci` once, then `npm run vault`. Open the private loopback URL. No keys, accounts or real projects are needed for this drill. The lab generates an isolated fixture and temporary key, protects the workspace and removes the source. Scenarios work on separate disposable copies of that same generation.

1. **Scattered** damages A's inventory, B's Git history and C's draft data. Look for zero intact volumes and seven recoverable blocks. Save the receipt.
2. **Intact** restores the undamaged set. Choose **Test A + C**. The staging tree stays the same. Turn off A and click **Rehearse restore** to see why one role cannot recover a snapshot.
3. **Overlap** also removes A's copy of the damaged draft block. The first missing interval is bytes 131072–262143 of the serialized drafts layer. [See the phone view](img/vault-mobile.png).
4. **Try the editor export** adds a previously saved binary with a different filename. Rescue recovers the other draft from an intact working edit. The original layer digests and a fresh checkout must agree before the display returns to verified.

The fixture uses committed price 100, staged 120 and working 125, a deleted file and two explicitly selected drafts. A simulated fault never edits a real volume. The real-input browser disables all damage scenarios. Run `npm run drill:vault` for the complete 32-case experiment.

## Protect your own work

Use Node 22.18 or newer and Git. Close writers. Select a trusted, locally accessible checkout. Read [the supported Git contract](recovery.md#what-the-contract-covers) first. Include only work you are authorized to copy.

### 1. Prepare storage and create a key

Choose three existing directories, ideally on independent storage. Keep a private key directory separate from those destinations and the source. Adjust the example paths to your machine.

```sh
npm run vault -- keygen --key ../private/work.sgkey
```

The key file is created once and never overwritten. Keep a protected independent copy of it. **The key is essential.** Losing every key copy makes the encrypted data unusable. Never commit or send it with the parts. Check the directory permissions on your operating system. File creation modes alone do not guarantee equivalent protection on Windows.

### 2. Capture and protect

```sh
npm run vault -- protect --key ../private/work.sgkey --repo ../app --include-history --draft notes/idea.md --store ../disk-a --store ../disk-b --store ../disk-c
```

Omit `--draft` to exclude untracked files, or repeat it with explicit non-ignored paths relative to the repo. This includes the entire history reachable from HEAD, all tracked changes and the staging area. Tracked files and history can contain sensitive information. A workspace changing during capture may require a retry.

To protect a previously captured package instead, run the following.

```sh
npm run vault -- protect --key ../private/work.sgkey --package ../app-snapshot --store ../disk-a --store ../disk-b --store ../disk-c
```

The receipt lists three new `.sgv` paths, one generation identifier and a readback result. Keep the generation identifier with your private records. Check `devices` and `warning`. Three directories on one disk can fail together. Different device IDs do not prove independence. Protecting an existing package leaves that plaintext package in place.

### 3. Rehearse with the parts that survived

Replace PATH_A, PATH_B and PATH_C with the actual part filenames printed by protect. The role comes from the authenticated header. Renaming files is safe. Never mix generations.

```sh
npm run vault -- check --key ../private/work.sgkey --part PATH_A --part PATH_C
npm run vault -- lab --key ../private/work.sgkey --part PATH_A --part PATH_B --part PATH_C
```

Use `npm run --silent vault -- check ...` for JSON alone. Multiple distinct roles are necessary for a complete restore. Passing the same part twice fails. A missing path or unreadable header is listed by one-based argument number in `rejected` when another valid header is available. If no header authenticates, the operation stops. Supply all available parts when damage is suspected.

### 4. Recover, export or heal

```sh
npm run vault -- restore --key ../private/work.sgkey --part PATH_B --part PATH_C --to ../app-recovered
npm run vault -- unpack --key ../private/work.sgkey --part PATH_B --part PATH_C --to ../app-package
npm run vault -- heal --key ../private/work.sgkey --part PATH_B --part PATH_C --store ../disk-a --store ../disk-b --store ../disk-c
```

- **Restore** verifies in isolation before creating a fresh checkout. Inspect it before continuing work. No Git remote is configured.
- **Unpack** writes a complete v1 package to a new directory. Existing Rescue and Recovery lab workflows can read it.
- **Heal** reads a verified recovery, writes all three parts under a new generation and rechecks them. It retains the old set and uses the same key file. Keep old and new generations separate.

The first two commands release plaintext to disk. Existing destinations are refused. The CLI returns 0 for a verified operation, 2 for a measured evidence gap, and 1 for invalid inputs or an operational failure. A blocked rehearsal produces no destination. After an OS interruption, inspect any unfinished directory or generation. Retry with a new destination and trust only a verified readback. There is no atomic transaction spanning three devices.

### 5. Recover a gap with an approved fragment

If the reconstructed contract is intact, `--piece` supplies an explicit raw file and `--donor` supplies a trusted v1 snapshot. You can repeat these options up to eight inputs in total with check, lab, restore, unpack or heal.

```sh
npm run vault -- check --key ../private/work.sgkey --part PATH_A --part PATH_B --part PATH_C --piece ../saved/export.bin --donor ../earlier
```

Use the same arguments with restore or heal if verification succeeds. Fragments are considered only when the volumes have gaps. No directories are searched for unrelated files. Matching a filename has no weight. Exact content, modes, serialized digests and a complete Git verification determine the outcome. A missing history bundle requires a donor with an exact original bundle. If the inventory itself has an unrecoverable hole, extra fragments are refused.

## Read the evidence

| Field | Interpretation |
| --- | --- |
| `generation`, `available`, `rejected` | Set identity, roles actually used, and missing or unauthenticated input positions |
| `completeParts` | Roles with every declared piece present and authenticated |
| `total`, `missing`, `fragile` | Total stripes, stripes with fewer than two good pieces, and stripes with exactly two |
| `details` | Per-layer valid counts, parity reconstructions and the first 16 missing intervals per layer. Offsets refer to serialized artifacts. |
| `minimum`, `essential` | Smallest sets and indispensable roles using vault pieces alone. Empty when the vault alone is insufficient. |
| `assistance` | Optional fragment outcome. Counts versions reused from surviving content or matched to approved external sources. A successful rescue leaves the original volume gaps visible. |
| `status`, `tree`, `head` | A verified result requires a fresh Git checkout and an independent file and index comparison. Missing evidence cannot yield a verified tree. |

The lab binds to loopback. Its HTTP interface accepts a role mask and a permitted scenario. It accepts no key bytes, file paths or write destination. Browser receipts include sensitive metadata such as commit IDs and artifact sizes. The CLI additionally prints storage paths. Handle receipts privately.

## Trust and operating limits

Use private local storage for temporary files. Capture, checks and recovery use temporary plaintext, normally removed at completion. A crash may leave temporary data behind. Cleanup does not securely erase storage. Avoid shared machines. Local processes with access to the key and enough parts can read the workspace. Key loss, a compromised machine, rollback to an older valid generation, and correlated storage loss are outside the protection offered here. Compare generation IDs against an independent record.

This release supports one current branch or detached HEAD. The v1 limits apply, including no submodules, Git LFS, ongoing merges, shallow clones or full account metadata. There is no scheduled backup, provider login, session import, upload or account recovery. Protect again when work changes. This is a locally tested implementation with no independent security review.

Read the [format, failure model and validation notes](vault-engineering.md).
