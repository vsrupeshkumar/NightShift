/** A native Git comparison on disposable fixtures only. No repository or package arguments. */
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { capture } from "../src/recovery/capture.ts";
import { fixture } from "../src/recovery/experiment.ts";
import { git, line, scratch } from "../src/recovery/git.ts";
import { restore } from "../src/recovery/restore.ts";
import { verify } from "../src/recovery/verify.ts";

if (process.argv.length > 2) throw new Error("This benchmark only accepts its own disposable workspaces.");

function trial(root: string, mask: number) {
  const src = join(root, "fixture");
  const drafts = fixture(src, mask);
  // The normal verifier counts unexpected files. Leave the synthetic ignored
  // marker out of both inputs so it doesn't distort the before/after measurement.
  rmSync(join(src, "ignored.txt"));
  const pkg = join(root, "package");
  const bundle = join(root, "native.bundle");
  const index = join(src, ".git", "index");
  const before = readFileSync(index);
  const contract = capture(src, pkg, drafts);
  const untouched = readFileSync(index).equals(before) && verify(src, contract).exact;
  if (!untouched) throw new Error("Capture changed the fixture in case " + mask);

  // Use the full stash procedure, including untracked files and staged changes.
  git(src, ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
    "stash", "push", "--include-untracked", "--quiet"]);
  const stashChanged = !verify(src, contract).exact;
  git(src, ["bundle", "create", bundle, "--all"]);
  rmSync(src, { recursive: true });

  const dest = join(root, "native");
  mkdirSync(dest);
  git(dest, ["init", "-q", "--template=", "-b", "main"]);
  const heads = line(dest, "bundle", "unbundle", bundle).split("\n");
  const oid = (ref: string) => heads.find(row => row.endsWith(" " + ref))?.split(" ")[0];
  const head = oid("refs/heads/main");
  const stash = oid("refs/stash");
  if (!head || (!!mask !== !!stash)) throw new Error("Unexpected Git bundle refs for case " + mask);
  git(dest, ["checkout", "-q", "-B", "main", head]);
  if (stash) git(dest, ["stash", "apply", "--index", stash]);
  const native = verify(dest, contract);
  const layered = restore(pkg, join(root, "layered"));
  return { mask, native: native.exact, layered: layered.exact, stashChanged, captureChanged: !untouched };
}

const cases = Array.from({ length: 16 }, (_, mask) => scratch(dir => trial(dir, mask)));
const count = (key: Exclude<keyof typeof cases[number], "mask">) => cases.filter(c => c[key]).length;
console.log(JSON.stringify({
  git: line(process.cwd(), "--version"), total: cases.length,
  native: { exact: count("native"), changedSource: count("stashChanged") },
  layered: { exact: count("layered"), changedSource: count("captureChanged") },
  cases,
}, null, 2));
if (cases.some(c => !c.layered)) process.exitCode = 2;
