import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture } from "../recovery/experiment.ts";
import { git } from "../recovery/git.ts";
import { newKey } from "../vault/format.ts";
import { checkpoint, init } from "./guard.ts";

export const settings = (cost: number, currency: string) =>
  ["[pricing]", "cost=" + cost, "vat=0", "tax=local", "", "[locale]", "currency=" + currency, "language=en", ""].join("\n");

/** The names label simulated turns in a real, disposable Git repository. No agent service is called. */
export function sampleTimeline(root: string) {
  const repo = join(root, "shop"), key = join(root, "demo.sgkey"), state = join(root, "archive");
  const loc = { key, state };
  fixture(repo, 0);
  const write = (file: string, data: string) => writeFileSync(join(repo, file), data);
  write("store.ini", settings(100, "USD"));
  git(repo, ["add", "store.ini"]);
  git(repo, ["-c", "user.name=Fixture", "-c", "user.email=sample@example.invalid", "commit", "-qm", "Store settings"]);
  newKey(key);
  init({ ...loc, repo, drafts: ["design.md"] });
  checkpoint(loc, { begin: "Claude" });
  write("store.ini", settings(120, "USD"));
  write("price.txt", "120\n");
  git(repo, ["add", "price.txt"]);
  rmSync(join(repo, "retired.txt"));
  checkpoint(loc, { end: "Claude" });
  checkpoint(loc, { begin: "Codex" });
  write("store.ini", settings(120, "INR"));
  write("design.md", "Preserve the currency selection.\n");
  checkpoint(loc, { end: "Codex" });
  checkpoint(loc, { begin: "Reviewer" });
  write("price.txt", "140\n");
  checkpoint(loc, { end: "Reviewer" });
  return { ...loc, repo };
}
