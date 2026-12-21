# Language-aware rollback

Use [Guard](guard.md) to capture a baseline and one labeled editing turn per agent. Syntax replay restores a changed function or a single direct statement from one checkpoint, preserves the other edits and verifies a separate checkout. The original repository stays in place. [GitHub extension setup](../extension/README.md) and [reviewed delivery](causal.md) use the same engine.

| Language | File extensions | Typical selector |
| --- | --- | --- |
| JavaScript and TypeScript | js, mjs, cjs, jsx, ts, mts, cts, tsx | quote, Cart.sum |
| Python | py, pyw, pyi | quote, Cart.total |
| Java | java | StringUtils.isEmpty |
| C and C++ | c, C, cpp, cc, cxx, h, hh, hpp, hxx | foo, Cart.sum |
| Go | go | Labels.Less |
| Rust | rs | escape |
| OCaml | ml | length |
| C# | cs | Cart.quote |
| Ruby | rb | quote |
| PHP | php | quote |

For other file types use checkpoint rollback with explicit whole-file exceptions. Binary edits that overlap may require manual resolution. Syntax projection refuses unknown extensions. C headers use the C++ grammar. A valid function body is required.

## Rehearse first

With STILLGONE_STATE and STILLGONE_KEY set, substitute a checkpoint, file, function and trusted command from your own project.

```sh
npm run guard -- slice --id 2 --path shop.py --symbol quote --statement 1
npm run guard -- trials --id 2 --path shop.py --symbol quote --statement 1 --test -- python -m unittest
npm run guard -- review --skip 2 --path shop.py --symbol quote --statement 1 --request quote-fix
```

Count direct named statements from one after the selected change. Python docstrings count. In OCaml, simple nested local let definitions count in order followed by the final expression. Omit --statement to restore a whole function. The lookup must identify a unique existing definition in both versions. Overloads and repeated statement keys can block the replay. Resolve them manually. Selectors currently use ASCII identifiers and at most one owner qualifier.

## What the checks establish

The CLI and browser worker load a packaged Tree-sitter WebAssembly grammar for the ten new languages. Callers of the synchronous library API must first await prepareLanguage(path) from src/guard/structural.ts. JavaScript and TypeScript retain their compiler parser. Inputs are valid UTF-8 up to 1 MiB per analyzed file. The parser reads syntax without executing repository code.

The engine builds directed edges from referenced names to local bindings across old and new statements. It follows chains, including reversed declaration order, and checks changed and removed consumers. A second, conservative pass follows simple assignments and import aliases in changed sources. Conflicts identify the editing checkpoint, agent, path and Git layer. Dynamic dispatch, macros, re-exports across multiple modules, runtime configuration, mutation and scope shadowing can produce missed or unnecessary conflicts. Tests and human review remain essential. Project checks run with host privileges only when explicitly requested.

## Release snapshot tests

The [drill](../scripts/language-drill.ts) takes unpacked upstream release archives, copies regular files to scratch and creates a new local Git baseline. It records a deliberate one-statement mutation and a second agent's independent function in the same file. It undoes the first change and asserts that the exported file matches the upstream bytes plus the second function, the file count matches, and the edited source remains unchanged.

| Upstream release | Target | Files | Symlinks skipped | Result |
| --- | --- | ---: | ---: | --- |
| [spring-framework v6.2.1](https://github.com/spring-projects/spring-framework/blob/v6.2.1/spring-core/src/main/java/org/springframework/util/StringUtils.java) | StringUtils.isEmpty · statement 1 | 10,873 | 1 | Verified |
| [django 5.2](https://github.com/django/django/blob/5.2/django/utils/text.py) | normalize_newlines · statement 2 | 6,881 | 4 | Verified |
| [ocaml 5.3.0](https://github.com/ocaml/ocaml/blob/5.3.0/stdlib/list.ml) | length · statement 1 | 4,487 | 0 | Verified |
| [prometheus v2.55.1](https://github.com/prometheus/prometheus/blob/v2.55.1/model/labels/labels.go) | Labels.Less · statement 1 | 1,300 | 0 | Verified |
| [ripgrep 14.1.1](https://github.com/BurntSushi/ripgrep/blob/14.1.1/crates/cli/src/escape.rs) | escape · statement 1 | 212 | 1 | Verified |
| [fmt 11.1.4](https://github.com/fmtlib/fmt/blob/11.1.4/test/static-export-test/library.cc) | foo · statement 1 | 132 | 0 | Verified |

These are controlled rollback tests against real source releases. They do not cover upstream histories, build systems or application suites. The C++ target comes from fmt's static export test. The encrypted snapshots include the regular files in each release. The drill skips symlinks and never runs upstream code. Results were observed on Linux with Node 24.

To repeat, download each linked release tag as a source archive and unpack into a folder named for the repository without the version suffix, for example ../releases/django. Use a fresh copy without build outputs or local changes. The script reads those source folders and runs in scratch.

```sh
npm run drill:languages -- ../releases django
npm run drill:languages -- ../releases
```

Each successful case prints JSON with the release, path, statement number, file and link counts, elapsed milliseconds and verification result. Timings include snapshot creation and are sensitive to filesystem performance.
