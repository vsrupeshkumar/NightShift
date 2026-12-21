import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { capture } from "./capture.ts";
import { fixture } from "./experiment.ts";
import { git } from "./git.ts";
import type { Rescue } from "./salvage.ts";

export const exampleLabels = ["Review copy", "Build copy", "Editor export", "Same-name decoy"];

/** All writes and losses occur under a fresh private directory in the synthetic drill. */
export function example(root: string): Rescue {
  const src = join(root, "checkout");
  const target = join(root, "damaged");
  capture(src, target, fixture(src, 15));
  rmSync(src, { recursive: true });
  rmSync(join(target, "index.json"));
  writeFileSync(join(target, "work.json"), "interrupted copy");
  rmSync(join(target, "drafts.json"));

  const review = join(root, "review");
  const build = join(root, "build");
  fixture(src, 8);
  writeFileSync(join(src, "approved.txt"), "120\n");
  capture(src, review, ["approved.txt", "draft.txt"]);
  rmSync(src, { recursive: true });
  fixture(src, 10);
  git(src, ["add", "price.txt"]);
  capture(src, build, ["draft.txt"]);
  rmSync(src, { recursive: true });

  const editor = join(root, "editor-copy.txt");
  const decoy = join(root, "other", "price.txt");
  mkdirSync(join(root, "other"));
  writeFileSync(editor, "125\n");
  writeFileSync(decoy, "999\n");
  return { target, sources: [
    { kind: "snapshot", path: review }, { kind: "snapshot", path: build },
    { kind: "file", path: editor }, { kind: "file", path: decoy },
  ] };
}
