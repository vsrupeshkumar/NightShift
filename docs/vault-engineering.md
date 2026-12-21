# Workspace vault design and validation

[User guide](vault.md) · [Raw reproducible experiment](../scripts/vault-drill.ts) · [Vault tests](../test/vault.test.ts) · [Browser tests](../test/browser/vault.e2e.ts)

## Decision

The original recovery tool could identify a valid file version under another name and assemble a minimal set of donors. It still required an intact v1 inventory and either the original history bundle or an exact copy. On the previous revision, deleting every available history bundle returned a blocked result. Removing the inventory prevented loading the contract. Git could not determine the intended staging area from the latest visible files.

The new protection boundary includes the inventory itself, reachable history, staging changes, later edits and explicitly selected drafts. It preserves the v1 wire format inside a separate storage format. It also allows the old recovery logic to fill a gap **after** the original authenticated contract has been recovered.

### Alternatives examined

| Placement | Space for a package of S bytes | Failure model | When to choose it |
| --- | --- | --- | --- |
| One v1 directory | S | Depends on each artifact or external donors | Local rehearsal and interoperability |
| Two complete replicas | 2S before encryption | Either intact replica is enough | Simpler operations, two locations or fast direct reads |
| Three encrypted parts | Approximately 1.5S plus headers, padding and tags | Any two intact parts, or two valid pieces per stripe | Three independent locations and recovery from scattered corruption |
| More general erasure codes | Variable | Can tolerate more concurrent failures | Revisit with an established codec when two simultaneous losses are a requirement |

The system does not deduplicate different snapshots. It adds a key dependency, another location, verification I/O and operational complexity. Full copies can be preferable for very small projects or when losing the key is more likely than losing storage. A fixed two-of-three design keeps the small failure state space exhaustively testable.

## Format and invariants

All five artifacts have a fixed order. The header stores the byte length and SHA-256 digest of each in an encrypted directory. No user paths are part of the public prefix. The generation ID, format version, role and overall file lengths are observable. Every operation which writes a set generates a fresh 128-bit random generation ID.

| Region | Encoding |
| --- | --- |
| Key file | Eight-byte format marker and 32 random key bytes. Store independently. |
| Public prefix | Eight-byte format marker, 16-byte generation ID, one role byte |
| Authenticated directory | Five entries of 4-byte big-endian length and 32-byte digest, plus 16-byte tag |
| Payload | For each layer, sequential stripes of up to 131072 bytes. Each part stores half of each stripe rounded up and a 16-byte tag. |
| Part roles | A carries the first half, B the second with at most one zero pad byte, C their bytewise exclusive OR. |

The implementation uses Node's [HKDF](https://nodejs.org/api/crypto.html#cryptohkdfsyncdigest-ikm-salt-info-keylen) with SHA-256, the per-generation salt and a fixed format label. [AES-256-GCM](https://nodejs.org/api/crypto.html#class-decipher) protects each record separately. The public prefix is additional authenticated data. The 12-byte IV has the part number, a zero word and the ordinal as three big-endian 32-bit integers. The directory uses ordinal zero. No generation is updated in place. The 384 MiB maximum input across five artifacts is safely below ordinal exhaustion. Do not reuse a generation ID with a key or expose unauthenticated plaintext as recovered data.

The decoder treats a failed authentication tag or short record as a missing piece. It checks identity and layout before combining inputs. A repeated part contributes no new information and is rejected. Mixed generations fail even when the working copies would look identical. A malformed header is excluded if another header authenticates. The decoder reads only the declared extents. Trailing bytes outside them convey no application data.

### Reconstruction

For each stripe, the reader authenticates available records independently. With A and B, it concatenates the halves. With one data record and C, it reconstructs the absent half using the inverse XOR operation. With three healthy records, it also checks parity consistency. It removes the declared padding and compares the reconstructed layer digest. All five layer checks precede an ordinary v1 restore and a separate comparison of Git and filesystem state.

For a stripe with availability mask M and selected role mask R, recovery requires at least two set bits in M AND R. There are only seven nonempty three-bit availability patterns. Recording the distinct patterns and testing the three pairs and the full set yields the minimum role sets and the roles essential across them. A recoverable stripe with exactly two pieces is fragile. Counts are calculated from actual record validation. The user can rerun each combination against Git.

When a stripe lacks a second valid piece, the decoder records up to 16 exact byte intervals per layer and reports the full number of gaps. If the contract survived and the caller explicitly supplied external evidence, [Rescue](rescue.md) may reconstruct the affected layers. It never substitutes a donor contract for the authenticated inventory. Acceptance requires original v1 artifact digests, agreement with the vault directory and an exact fresh Git restore. Vault-only gaps remain visible even after assisted success.

### Costs and resources

For S input bytes, K stripes and F workspace entries, parity processing is O(S) time with O(128 KiB) block buffers and a constant number of descriptors. Recovery makes a fixed number of passes. The role planner is O(K) time and O(1) mask storage. Stripe offsets and counts fit exact JavaScript integers at the enforced bounds. There are no floating-point decisions about correctness.

Total storage for three roles is 3 × (221 + sum of ceil(stripe length / 2) + 16K) bytes, excluding the 40-byte key. Allocation units, backups of the key and temporary space are extra. The entire process is **not** constant-memory. The underlying v1 reader materializes the bundle for hashing and parses complete JSON deltas. Git uses temporary disk space, a staging index and its own memory. Workspace verification walks F files and their bytes. Fragment assistance may additionally evaluate up to 256 donor combinations.

The CLI creates new parts exclusively, syncs written descriptors, reopens all files and proves the resulting Git state. On ordinary write or verification failure, the writer removes paths that it successfully created. Interrupted processes can leave partial files. Each new attempt uses a fresh generation. The design provides neither a multi-device atomic commit nor a guarantee that cached directory metadata survived power loss. Use a verified set until a replacement passes. Paths should be on stable, trusted filesystems. Concurrent changes to storage are outside the guarantee.

## Measured behavior

Run `npm run drill:vault` on Linux with Node 24.24.0 and Git 2.56.1 to reproduce the procedure. Byte counts and timings can vary with platform, packing and tool versions. The fixture has one small committed catalog, a change staged and then edited, a tracked deletion and two drafts, including a 256 KiB binary. Three parts hold seven stripes each. The baseline unpacks a v1 package, copies it, removes the first directory and independently restores the second.

| Condition | Role sets that reproduced the baseline tree | Verified | Blocked |
| --- | --- | ---: | ---: |
| Intact | AB, AC, BC, ABC | 4 | 4 |
| Separate losses in inventory, history and drafts | ABC | 1 | 7 |
| Second loss in the same draft stripe | None | 0 | 8 |
| Same second loss with the approved file | ABC | 1 | 7 |

Each row includes the empty selection. These are deliberately chosen failure cases. The counts measure whether the predicted **decision** was correct. They provide no estimate of real-world disaster frequency. A successful decision also requires the application's independent workspace verifier to pass.

| Quantity | Observed result |
| --- | ---: |
| Five v1 package files | 351,543 bytes |
| Two full replicas | 703,086 bytes |
| Three vault parts and one key | 528,355 bytes |
| Reduction versus two full replicas | 24.85% |
| Correct decisions | 32/32 |
| Median of six successful rehearsal times | 587.5 ms |

Timing is from one local run under concurrent test load. It excludes initial snapshot creation and includes disposable file copies in damage scenarios. It is not a service latency guarantee or a head-to-head speed benchmark.

A separate disposable checkout of NightShift at `fa9f527` had 157 tracked files. An edit was staged in README, a second edit was made to the same file, a document was removed and a draft was added. The 24,036,405-byte v1 package produced 36,064,248 bytes of parts plus the key. The source was moved away and part A deleted. With B and C, independent checks of HEAD, index entries, Git tree and recursive files passed. The original v1 verifier accepted the unpacked package. A fresh generation passed readback and a one-part restore exited with code 2 without creating a destination. These paths shared one filesystem. No physical disk failure was tested.

## Larger binary trial

Run `npm run drill:vault -- --stress` to stage an 8,388,707-byte binary with a non-ASCII name, change one working byte, discard the source, and lose one piece per stripe, rotating across A, B and C. This is a separate workload from the 32 cases. It compares both the staged blob and the full raw working file after recovery.

| Trial | Stripes with damage | Intact roles | Protect and verify | Check and restore | Process peak RSS |
| --- | ---: | ---: | ---: | ---: | ---: |
| Initial local exercise | 175/175 | 0 | 7.838 s | 3.443 s | 230,240 KiB |
| Repeat under concurrent test load | 175/175 | 0 | 13.310 s | 11.329 s | 240,132 KiB |

Both returned exact content. The large timing spread is a reason to benchmark on target hardware. RSS is for the Node process and excludes child Git processes. Fault injection and setup are outside the timed intervals.

## Review boundaries

- [Format and record I/O](../src/vault/format.ts), [decode and coverage](../src/vault/decode.ts), [write and recover](../src/vault/vault.ts).
- [CLI](../src/vault/cli.ts), [isolated rehearsal worker](../src/vault/worker.ts), [drill](../src/vault/drill.ts), [control room](../src/serve.ts) and [browser behavior](../src/control-room/vault.js).
- No new runtime package. The earlier v1 CLI, Rescue, repair lab, and Night Shift maintenance remain available. Key and vault suffixes are excluded from Git and from loose evidence selection.
- Tests check wrong keys, altered and short records, repeated roles, mixed generations, protected output paths, non-ASCII paths, case-specific diagnostics, source selection and concurrent lab requests.
- Independent cryptographic review, native Windows, interrupted physical-device writes, storage quotas, rollback detection and long-term format interoperability remain open. This is a local beta.
