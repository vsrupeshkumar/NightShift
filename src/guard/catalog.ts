/** An authenticated local timeline. Keys and source contents never go into the command receipts. */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { closeSync, fsyncSync, openSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_BYTES, regularFile } from "../recovery/git.ts";
import { readKey, roles } from "../vault/format.ts";

export type Location = { state: string; key: string };
export type Health = { at: string; status: "healthy" | "degraded" | "blocked" | "unavailable";
  intact: string[]; missing: number | null; fragile: number | null };
export type Frame = {
  resilience?: { at: string; scenarios: { missing: string; status: string }[]; survives: boolean };
  id: number; agent: string; turn: number; at: string; generation: string; signature: string;
  head: string; ref: string; tree: string; bytes: number; paths: number; health: Health;
};
export type Catalog = {
  limits?: import("./admission.ts").AgentLimit[];
  reviews?: import("./review.ts").Ledger;
  version: 1; repo: string; stores: string[]; devices: number; drafts: string[]; limit: number;
  frames: Frame[]; active: string | null; turn: number; observed: string; issue: string | null;
};
export const partsFor = (book: Catalog, frame: Frame) =>
  book.stores.map((dir, i) => join(dir, "stillgone-" + frame.generation + "-" + roles[i] + ".sgv"));

const file = "timeline.sgc";
const label = Buffer.from("StillGone guard catalog v1");
function derive(secret: Buffer, salt: Buffer, domain: Buffer) {
  return Buffer.from(hkdfSync("sha256", secret, salt, domain, 32));
}

export function unseal(secret: Buffer, domain: Buffer, raw: Buffer) {
  if (raw.length < 44) throw new Error("Truncated encrypted data.");
  const decipher = createDecipheriv("aes-256-gcm", derive(secret, raw.subarray(0, 16), domain), raw.subarray(16, 28));
  decipher.setAAD(domain);
  decipher.setAuthTag(raw.subarray(-16));
  return Buffer.concat([decipher.update(raw.subarray(28, -16)), decipher.final()]);
}

export function seal(secret: Buffer, domain: Buffer, bytes: Buffer) {
  const salt = randomBytes(16), iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", derive(secret, salt, domain), iv);
  cipher.setAAD(domain);
  return Buffer.concat([salt, iv, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
}

export function readCatalog(loc: Location): Catalog {
  const raw = regularFile(realpathSync(loc.state), file, MAX_BYTES);
  try {
    const book: Catalog = JSON.parse(unseal(readKey(loc.key), label, raw).toString());
    if (book.version !== 1 || !book.frames.length || book.stores.length !== 3) throw new Error();
    return book;
  } catch {
    throw new Error("Cannot authenticate this timeline. Check the key and catalog.");
  }
}

export function save(loc: Location, book: Catalog) {
  const data = seal(readKey(loc.key), label, Buffer.from(JSON.stringify(book)));
  if (data.length > MAX_BYTES) throw new Error("Timeline is full. Start a new archive.");
  const salt = data.subarray(0, 16);
  const temp = join(loc.state, salt.toString("hex") + ".tmp");
  const fd = openSync(temp, "wx", 0o600);
  try {
    try { writeFileSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temp, join(loc.state, file));
  } finally { rmSync(temp, { force: true }); }
}

/** Serialize short state transitions. A crashed writer leaves an explicit lock, never silently stolen. */
export function exclusive<T>(loc: Location, operation: () => T): T {
  const path = join(loc.state, "guard.lock");
  let fd: number;
  try { fd = openSync(path, "wx", 0o600); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new Error("Guard is busy. Retry after the current operation.");
    throw e;
  }
  try { writeFileSync(fd, String(process.pid)); return operation(); }
  finally { closeSync(fd); rmSync(path, { force: true }); }
}

export function frameAt(book: Catalog, id = book.frames.length): Frame {
  const frame = book.frames[id - 1];
  if (!frame || frame.id !== id) throw new Error("Unknown checkpoint.");
  return frame;
}

export function view(book: Catalog) {
  const { active, turn, observed, issue, devices, frames, limit } = book;
  return { active, turn, observed, issue, devices, limit, frames: frames.map(({ signature, ...frame }) => frame),
    bytes: frames.reduce((sum, f) => sum + f.bytes, 0) };
}
