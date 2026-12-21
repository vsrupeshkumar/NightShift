import { copyFileSync, closeSync, mkdirSync, openSync, readSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { fixture } from "../recovery/experiment.ts";
import { scratch } from "../recovery/git.ts";
import { newKey, readHeader, readKey, stripes, type Layer } from "./format.ts";
import { protect, recover } from "./vault.ts";
import type { VaultInput } from "./decode.ts";

export const scenarios = ["clean", "scattered", "overlap", "assist"] as const;
export type Scenario = typeof scenarios[number];

/** Only used on throwaway test volumes. The production check never mutates its inputs. */
export function spoil(input: VaultInput, role: number, layer: Layer, stripe = 0) {
  const fd = openSync(input.parts[role]!, "r+");
  try {
    const header = readHeader(readKey(input.key), fd);
    if (!header) throw new Error("Expected a test volume.");
    const record = [...stripes(header.meta)].filter(r => r.name === layer)[stripe];
    if (!record) throw new Error("No such test stripe.");
    const byte = Buffer.alloc(1);
    readSync(fd, byte, 0, 1, record.position);
    byte[0] = byte[0]! ^ 1;
    writeSync(fd, byte, 0, 1, record.position);
  } finally { closeSync(fd); }
}

export function demoVault(root: string) {
  const key = join(root, "recovery.sgkey");
  newKey(key);
  const repo = join(root, "source");
  const drafts = fixture(repo, 15);
  // A draft copied from the working file can be recovered from work.json alone.
  copyFileSync(join(repo, "price.txt"), join(repo, "draft.txt"));
  const exportFile = join(root, "renamed-editor-export.bin");
  const sample = Buffer.alloc(256 * 1024);
  for (let i = 0; i < sample.length; i++) sample[i] = (i * 37 + 17) % 256;
  writeFileSync(join(repo, "design.bin"), sample);
  copyFileSync(join(repo, "design.bin"), exportFile);
  const stores = ["desk", "drive", "archive"].map(n => join(root, n));
  for (const dir of stores) mkdirSync(dir);
  const receipt = protect({ repo, drafts: [...drafts, "design.bin"], stores, key });
  rmSync(repo, { recursive: true });
  return { key, parts: receipt.parts, receipt, stores, exportFile };
}

export function damage(input: VaultInput, scenario: Scenario) {
  if (scenario === "clean") return;
  spoil(input, 0, "contract.json");
  spoil(input, 1, "history.bundle");
  spoil(input, 2, "drafts.json", 1);
  if (scenario === "overlap" || scenario === "assist") spoil(input, 0, "drafts.json", 1);
}

/** A separate copy per run keeps the original synthetic set identical across decisions. */
export function rehearse(input: VaultInput & { exportFile?: string }, synthetic: boolean, scenario: Scenario, mask: number) {
  if (!synthetic && scenario !== "clean") throw new Error("The damage drill uses synthetic inputs only.");
  if (scenario === "clean") return recover(input, { kind: "check", mask });
  return scratch(root => {
    const parts = input.parts.map((file, i) => {
      const copy = join(root, i + ".sgv");
      copyFileSync(file, copy);
      return copy;
    });
    const copy: VaultInput = { key: input.key, parts };
    if (scenario === "assist" && input.exportFile) copy.sources = [{ kind: "file", path: input.exportFile }];
    damage(copy, scenario);
    return recover(copy, { kind: "check", mask });
  });
}
