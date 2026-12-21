import { parseArgs } from "node:util";
import { defaultConfig } from "../config.ts";
import { newKey } from "./format.ts";
import { VaultLab } from "./lab.ts";
import { protect, recover } from "./vault.ts";

const help = [
  "StillGone Vault · encrypted local workspace recovery",
  "npm run vault                                     Open the synthetic loss drill",
  "npm run vault -- keygen --key NEW.sgkey            Create a private key outside the project",
  "npm run vault -- protect --key KEY --repo ROOT --include-history [--draft FILE] --store DIR_A --store DIR_B --store DIR_C",
  "npm run vault -- protect --key KEY --package SNAPSHOT --store DIR_A --store DIR_B --store DIR_C",
  "npm run vault -- check --key KEY --part A --part B [--part C]",
  "npm run vault -- lab --key KEY --part A --part B [--part C]",
  "npm run vault -- restore --key KEY --part A --part B [--part C] --to NEW_CHECKOUT",
  "npm run vault -- unpack --key KEY --part A --part B [--part C] --to NEW_PACKAGE",
  "npm run vault -- heal --key KEY --part A --part B [--part C] --store DIR_A --store DIR_B --store DIR_C",
  "To supplement missing layers during lab, check, restore, unpack or heal, add --donor SNAPSHOT or --piece FILE.",
  "Use trusted inputs. Keep the key separately. A restore and an unpack write plaintext.",
].join("\n");

function requireValue(value: string | undefined, flag: string) {
  if (!value) throw new Error("Provide --" + flag + ". See npm run vault -- --help.");
  return value;
}

export async function vault(args: readonly string[]) {
  const single = { type: "string" } as const;
  const list = { ...single, multiple: true } as const;
  const { values: opts, positionals } = parseArgs({ args: [...args], allowPositionals: true, options: {
    donor: list, piece: list, key: single, store: list, part: list, to: single, repo: single, package: single, draft: list, port: single,
    "include-history": { type: "boolean" }, help: { type: "boolean" },
  } });
  if (opts.help) { console.log(help); return 0; }
  const cmd = positionals[0] ?? "lab";
  const inputs = ["key", "part", "donor", "piece"];
  const allowed: Record<string, string[]> = {
    keygen: ["key"], lab: [...inputs, "port"], protect: ["key", "repo", "package", "draft", "store", "include-history"],
    check: inputs, restore: [...inputs, "to"], unpack: [...inputs, "to"], heal: [...inputs, "store"],
  };
  if (!Object.hasOwn(allowed, cmd) || positionals.length > 1 || Object.keys(opts).some(k => !allowed[cmd]!.includes(k))) throw new Error(help);
  const sources = [
    ...(opts.donor ?? []).map(path => ({ kind: "snapshot" as const, path })),
    ...(opts.piece ?? []).map(path => ({ kind: "file" as const, path })),
  ];
  const key = cmd === "lab" && !sources.length && !opts.part && opts.key === undefined ? undefined : requireValue(opts.key, "key");
  const parts = opts.part ?? [];
  if (key && cmd !== "keygen" && cmd !== "protect" && (parts.length < 1 || parts.length > 3 || parts.some(p => !p))) {
    throw new Error("Select one to three parts with --part. Include two distinct roles for a restore.");
  }
  if (cmd === "lab") {
    const { startControlRoom, stopSignal } = await import("../serve.ts");
    const port = Number(opts.port ?? 4747);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid port.");
    const room = await startControlRoom({ config: defaultConfig(), port, labOnly: true, vault: new VaultLab(key ? { key, parts, sources } : undefined) });
    try {
      console.log("StillGone Vault · open this private link locally\n" + room.url);
      await stopSignal();
    } finally { await room.close(); }
    return 0;
  }
  if (!key) throw new Error("Choose a key file.");
  if (cmd === "keygen") {
    newKey(key);
    console.log("Key created. Keep a separate protected copy. Losing every copy makes recovery impossible.");
    return 0;
  }
  const stores = opts.store ?? [];
  if (cmd === "protect") {
    if (Boolean(opts.repo) === Boolean(opts.package)) throw new Error("Choose one --repo or --package.");
    if (opts.repo && !opts["include-history"]) throw new Error("Review tracked content and reachable history before passing --include-history.");
    if (opts.package && (opts.draft || opts["include-history"])) throw new Error("Draft and history selection apply only to new captures.");
    const receipt = opts.repo ? protect({ key, stores, repo: opts.repo, drafts: opts.draft ?? [] })
      : protect({ key, stores, snapshot: requireValue(opts.package, "package") });
    console.log(JSON.stringify(receipt, null, 2));
    return 0;
  }
  const result = recover({ key, parts, sources }, cmd === "restore" || cmd === "unpack" ? { kind: cmd, to: requireValue(opts.to, "to") } :
    cmd === "heal" ? { kind: "heal", stores } : { kind: "check" });
  console.log(JSON.stringify(result, null, 2));
  return result.status === "verified" ? 0 : 2;
}
