import { parseArgs } from "node:util";
import { resolve, join } from "node:path";
import { capture } from "./capture.ts";
import { createRun, executeRun, handover } from "./run.ts";
import { readPackage, restore } from "./restore.ts";
import { verify } from "./verify.ts";
import { RecoveryDesk, drill, resumeDir } from "./desk.ts";
import { RescueLab } from "./rescue-lab.ts";
import { salvage, type Rescue } from "./salvage.ts";
import { defaultConfig } from "../config.ts";

const help = [
  "StillGone · rehearse a Git workspace restore locally",
  "npm run lab [-- --package DIR | --id UUID]  Open the recovery lab",
  "npm run salvage                          Open the missing-layer drill",
  "npm run salvage -- --package DAMAGED [--donor OTHER] [--piece FILE]",
  "npm run recovery -- salvage --package DAMAGED [--donor OTHER] [--piece FILE] [--out NEW_PACKAGE]",
  "npm run recovery -- suite                 Run 16 cases × 3 strategies",
  "npm run recovery -- case --mask 15        Replay one case (0–15)",
  "npm run recovery -- omissions             Withhold each layer in turn",
  "npm run recovery -- drill                 Kill and resume a real worker",
  "npm run recovery -- resume --id UUID      Continue an interrupted run",
  "npm run recovery -- capture --repo ROOT --out NEW_DIR --include-history [--draft RELATIVE_PATH]",
  "npm run recovery -- rehearse --package DIR",
  "npm run recovery -- restore --package DIR --to NEW_DIR",
  "npm run recovery -- verify --package DIR --repo RESTORED_ROOT",
  "Use only your own trusted snapshots. Packages contain private Git history in plaintext.",
].join("\n");

function required(key: string, value?: string) {
  if (!value) throw new Error("Provide --" + key + ". Run npm run recovery for usage.");
  return value;
}

export async function recovery(args: readonly string[]) {
  process.env.OMEGA_TELEMETRY ??= "0";
  const { values: opts, positionals } = parseArgs({ args: [...args], allowPositionals: true, options: {
    repo: { type: "string" }, out: { type: "string" }, package: { type: "string" }, to: { type: "string" },
    "include-history": { type: "boolean" }, draft: { type: "string", multiple: true },
    salvage: { type: "boolean" }, donor: { type: "string", multiple: true }, piece: { type: "string", multiple: true },
    mask: { type: "string" }, port: { type: "string" }, id: { type: "string" }, help: { type: "boolean" },
  } });
  const [command] = positionals;
  if (!command || opts.help) { console.log(help); return 0; }
  if (positionals.length !== 1) throw new Error(help);
  const home = resolve(".stillgone", "runs");
  const rescueLab = command === "lab" && opts.salvage;
  if ((opts.salvage && !rescueLab) || ((opts.donor || opts.piece) && !rescueLab && command !== "salvage")) {
    throw new Error("Use the salvage command or run npm run salvage for the browser.");
  }
  let rescue: Rescue | undefined;
  if (rescueLab || command === "salvage") {
    if (opts.id || opts.to || opts.repo || opts.draft || opts["include-history"] || opts.mask || (rescueLab && opts.out)) {
      throw new Error("Choose --package, --donor and --piece. Only CLI salvage can save a new package with --out.");
    }
    if (opts.package || opts.donor || opts.piece || command === "salvage") {
      rescue = { target: required("package", opts.package), sources: [
        ...(opts.donor ?? []).map(path => ({ kind: "snapshot" as const, path })),
        ...(opts.piece ?? []).map(path => ({ kind: "file" as const, path })),
      ] };
    }
    if (command === "salvage" && rescue) {
      const proof = salvage(rescue, opts.out);
      console.log(JSON.stringify(proof, null, 2));
      return proof.status === "verified" ? 0 : 2;
    }
  }
  if (command === "capture") {
    if (!opts["include-history"]) throw new Error("This saves all history reachable from HEAD and tracked edits, in plaintext. Review them, then pass --include-history.");
    const out = required("out", opts.out);
    const contract = capture(required("repo", opts.repo), out, opts.draft);
    console.log("Captured", contract.head, "in", resolve(out), "·", contract.drafts.length, "approved drafts. Keep this private.");
    return 0;
  }
  if (command === "restore" || command === "verify") {
    const source = required("package", opts.package);
    const verdict = command === "restore" ? restore(source, required("to", opts.to)) : verify(required("repo", opts.repo), readPackage(source));
    console.log(JSON.stringify(verdict, null, 2));
    return verdict.exact ? 0 : 2;
  }
  if (command === "drill") {
    console.log(await drill(home));
    return 0;
  }
  if (command === "lab") {
    const { startControlRoom, stopSignal } = await import("../serve.ts");
    const desk = new RecoveryDesk(home, rescueLab ? undefined : opts.package);
    const port = Number(opts.port ?? 4747);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid port.");
    const room = await startControlRoom({ config: defaultConfig(), desk, port, labOnly: true, rescue: new RescueLab(rescue, !!rescueLab) });
    try {
      if (opts.id) desk.open(opts.id);
      else if (!rescueLab) desk.start(opts.package ? "package" : "case", 15);
      console.log("StillGone recovery lab • open this private local link\n" + room.url);
      await stopSignal();
    } finally {
      await room.close();
    }
    return 0;
  }
  let dir: string;
  if (command === "resume") dir = resumeDir(home, required("id", opts.id));
  else if (command === "rehearse") dir = createRun(home, { kind: "package", snapshot: required("package", opts.package) });
  else if (command === "omissions" && opts.package) dir = createRun(home, { kind: "omissions", snapshot: opts.package });
  else if (command === "suite" || command === "case" || command === "omissions") {
    dir = createRun(home, { kind: command, mask: Number(opts.mask ?? 15) });
  } else throw new Error(help);
  console.log("Evidence directory", dir);
  const run = await executeRun(dir);
  console.log(handover(run).report, "\nSaved", join(dir, "report.md"));
  return run.results.some(r => r.strategy === "layered" && !r.omit && !r.verdict.exact) ? 2 : 0;
}
