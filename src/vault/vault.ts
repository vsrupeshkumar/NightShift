import { randomBytes } from "node:crypto";
import { closeSync, constants, copyFileSync, fsyncSync, lstatSync, openSync, realpathSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { capture, artifacts } from "../recovery/capture.ts";
import { digest, inside, MAX_BYTES, newDirectory, regularFile, scratch } from "../recovery/git.ts";
import { readPackage, restore } from "../recovery/restore.ts";
import { decode, type VaultInput } from "./decode.ts";
import { header, layers, parity, readAt, readKey, roles, seal, send, stripes, volume, type Metadata } from "./format.ts";

export interface Destinations { key: string; stores: string[] }
export type Protection = Destinations & ({ repo: string; drafts: string[] } | { snapshot: string });

function destinations(options: Destinations, source?: string) {
  const dirs = options.stores.map(dir => realpathSync(dir));
  if (dirs.length !== 3 || new Set(dirs).size !== 3 || dirs.some(dir => !statSync(dir).isDirectory())) {
    throw new Error("Select three distinct existing storage directories.");
  }
  const keyPath = realpathSync(options.key);
  if (dirs.some(dir => inside(dir, keyPath))) throw new Error("Keep the recovery key outside the part directories.");
  if (source && [keyPath, ...dirs].some(path => inside(source, path))) throw new Error("Keep key and parts outside the source.");
  return dirs;
}

function metadata(dir: string) {
  const contract = readPackage(dir);
  const raw = regularFile(dir, "contract.json", MAX_BYTES);
  const meta: Metadata[] = [{ name: "contract.json", bytes: raw.length, sha256: digest(raw) }];
  for (const name of artifacts) meta.push({ name, ...contract.artifacts[name] });
  return { contract, meta };
}

function encode(dir: string, meta: Metadata[], secret: Buffer, id: Buffer, files: number[]) {
  const volumes = files.map((fd, i) => ({ fd, ...volume(secret, id, i) }));
  for (const v of volumes) send(v.fd, header(v, meta));
  let input: number | undefined, previous = "";
  try {
    for (const s of stripes(meta)) {
      if (previous !== s.name) {
        if (input !== undefined) { closeSync(input); input = undefined; }
        const path = join(dir, s.name);
        if (!lstatSync(path).isFile()) throw new Error("Expected regular recovery artifacts.");
        input = openSync(path, "r");
        previous = s.name;
      }
      const bytes = readAt(input!, s.start, s.bytes);
      if (!bytes) throw new Error("Snapshot changed while protecting it.");
      const a = bytes.subarray(0, s.half);
      const b = Buffer.alloc(s.half);
      bytes.copy(b, 0, s.half);
      const parts = [a, b, parity(a, b)];
      for (const v of volumes) send(v.fd, seal(v, s.ordinal, parts[v.role]!));
    }
  } finally { if (input !== undefined) closeSync(input); }
}

/** Build a new generation on every write. Publish a success receipt only after reading the files back. */
function distribute(dir: string, stores: string[], secret: Buffer) {
  const { contract, meta } = metadata(dir);
  const id = randomBytes(16);
  const generation = id.toString("hex");
  const parts = stores.map((store, i) => join(store, "stillgone-" + generation + "-" + roles[i] + ".sgv"));
  const descriptors: number[] = [];
  try {
    try {
      for (const path of parts) descriptors.push(openSync(path, "wx", 0o600));
      encode(dir, meta, secret, id, descriptors);
      for (const fd of descriptors) fsyncSync(fd);
    } finally {
      for (const fd of descriptors) closeSync(fd);
    }
    const proof = scratch(root => decode(root, parts, secret));
    if (proof.status !== "verified" || proof.completeParts.length !== 3 || proof.tree !== contract.tree ||
        proof.head !== contract.head || proof.generation !== generation) throw new Error("Vault readback failed.");
    const storedBytes = parts.reduce((n, file) => n + statSync(file).size, 0);
    const devices = new Set(parts.map(file => statSync(file).dev)).size;
    return { ...proof, parts, storedBytes, devices,
      warning: devices < 3 ? "Storage paths share a filesystem. One device loss could remove multiple parts." :
        "Device identifiers differ. Confirm physical independence and keep the key separately." };
  } catch (error) {
    for (let i = 0; i < descriptors.length; i++) rmSync(parts[i]!, { force: true });
    throw error;
  }
}

export function protect(options: Protection) {
  const source = realpathSync("repo" in options ? options.repo : options.snapshot);
  const secret = readKey(options.key);
  const stores = destinations(options, source);
  if ("snapshot" in options) return distribute(source, stores, secret);
  return scratch(root => {
    const dir = join(root, "capture");
    capture(source, dir, options.drafts);
    return distribute(dir, stores, secret);
  });
}

export type Action = { kind: "check"; mask?: number } | { kind: "restore" | "unpack"; to: string } |
  { kind: "heal"; stores: string[] };

export function recover(input: VaultInput, action: Action = { kind: "check" }) {
  const secret = readKey(input.key);
  return scratch(root => {
    const report = decode(root, input.parts, secret, action.kind === "check" ? action.mask : 7, input.sources);
    if (report.status === "blocked" || action.kind === "check") return report;
    const pkg = join(root, "package");
    if (action.kind === "heal") {
      const stores = destinations({ key: input.key, stores: action.stores });
      const replacement = distribute(pkg, stores, secret);
      return { ...report, replacement };
    }
    if (action.kind === "restore") {
      const result = restore(pkg, action.to);
      if (!result.exact) throw new Error("Destination differs from rehearsal. Inspect the new checkout before use.");
      return { ...report, restored: true };
    }
    const out = newDirectory(action.to, root);
    try {
      for (const file of [...artifacts, "contract.json"]) copyFileSync(join(pkg, file), join(out, file), constants.COPYFILE_EXCL);
      readPackage(out);
      if (!regularFile(pkg, "contract.json", MAX_BYTES).equals(regularFile(out, "contract.json", MAX_BYTES))) {
        throw new Error("Exported contract differs.");
      }
    } catch (error) {
      rmSync(out, { recursive: true, force: true });
      throw error;
    }
    return { ...report, unpacked: true };
  });
}
