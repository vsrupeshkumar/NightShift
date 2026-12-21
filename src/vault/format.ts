/** Version 1. All sizes are bytes. Every record has a distinct (generation, role, ordinal). */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, readSync, writeSync } from "node:fs";
import { artifacts } from "../recovery/capture.ts";
import { MAX_BYTES } from "../recovery/git.ts";

export const layers = ["contract.json", ...artifacts] as const;
export type Layer = typeof layers[number];
export const roles = ["A", "B", "C"] as const;
export const stripeSize = 128 * 1024;
const magic = Buffer.from("SGVAULT1");
const keyMagic = Buffer.from("SGKEY001");
const prelude = magic.length + 16 + 1;
const tag = 16;
const entry = 4 + 32;
export const headerSize = prelude + layers.length * entry + tag;
export const limit = (name: Layer) => name === "history.bundle" ? MAX_BYTES * 8 : MAX_BYTES;
export type Metadata = { name: Layer; bytes: number; sha256: string };
export type Volume = { id: string; role: number; prefix: Buffer; key: Buffer };
export type Reader = Volume & { fd: number; meta: Metadata[]; signature: string };

export function send(fd: number, data: Buffer) {
  let offset = 0;
  while (offset < data.length) {
    const size = writeSync(fd, data, offset, data.length - offset);
    if (!size) throw new Error("Could not finish writing the vault.");
    offset += size;
  }
}

export function readAt(fd: number, start: number, length: number) {
  const bytes = Buffer.alloc(length);
  let off = 0;
  while (off < length) {
    const n = readSync(fd, bytes, off, length - off, start + off);
    if (!n) return null;
    off += n;
  }
  return bytes;
}

export function newKey(path: string) {
  if (!path.endsWith(".sgkey")) throw new Error("Use a new .sgkey file on private storage.");
  const fd = openSync(path, "wx", 0o600);
  try {
    send(fd, keyMagic);
    send(fd, randomBytes(32));
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

export function readKey(path: string) {
  const info = lstatSync(path);
  if (!info.isFile() || !path.endsWith(".sgkey") || info.size !== keyMagic.length + 32) throw new Error("Choose a StillGone .sgkey file.");
  const bytes = readFileSync(path);
  if (!bytes.subarray(0, keyMagic.length).equals(keyMagic) || bytes.length !== keyMagic.length + 32) throw new Error("Invalid StillGone key file.");
  return bytes.subarray(keyMagic.length);
}

export function volume(secret: Buffer, id: Buffer, role: number): Volume {
  const prefix = Buffer.concat([magic, id, Buffer.of(role)]);
  const key = Buffer.from(hkdfSync("sha256", secret, id, Buffer.from("StillGone vault v1"), 32));
  return { id: id.toString("hex"), prefix, role, key };
}

// Each writer generates a fresh random generation, including after repair.
// Ordinal zero authenticates the layout. No in-place record updates.
function nonce(v: Volume, ordinal: number) {
  const iv = Buffer.alloc(12);
  iv.writeUInt32BE(v.role, 0);
  iv.writeUInt32BE(ordinal, 8);
  return iv;
}

export function seal(v: Volume, ordinal: number, data: Buffer) {
  const cipher = createCipheriv("aes-256-gcm", v.key, nonce(v, ordinal), { authTagLength: tag });
  cipher.setAAD(v.prefix);
  return Buffer.concat([cipher.update(data), cipher.final(), cipher.getAuthTag()]);
}

export function openRecord(v: Volume, ordinal: number, bytes: Buffer | null) {
  if (!bytes || bytes.length < tag) return null;
  const decipher = createDecipheriv("aes-256-gcm", v.key, nonce(v, ordinal), { authTagLength: tag });
  decipher.setAAD(v.prefix);
  decipher.setAuthTag(bytes.subarray(-tag));
  const pending = decipher.update(bytes.subarray(0, -tag));
  try {
    return Buffer.concat([pending, decipher.final()]);
  } catch {
    return null;
  }
}

export function header(v: Volume, meta: Metadata[]) {
  const layout = Buffer.alloc(layers.length * entry);
  meta.forEach((m, i) => {
    layout.writeUInt32BE(m.bytes, i * entry);
    layout.write(m.sha256, i * entry + 4, 32, "hex");
  });
  return Buffer.concat([v.prefix, seal(v, 0, layout)]);
}

export function readHeader(secret: Buffer, fd: number): Reader | null {
  const bytes = readAt(fd, 0, headerSize);
  if (!bytes || !bytes.subarray(0, magic.length).equals(magic) || bytes[prelude - 1]! > 2) return null;
  const v = volume(secret, bytes.subarray(magic.length, prelude - 1), bytes[prelude - 1]!);
  const layout = openRecord(v, 0, bytes.subarray(prelude));
  if (!layout) return null;
  const meta = layers.map((name, i) => {
    const bytes = layout.readUInt32BE(i * entry);
    if (!bytes || bytes > limit(name)) throw new Error("Invalid vault layer length.");
    return { name, bytes, sha256: layout.subarray(i * entry + 4, (i + 1) * entry).toString("hex") };
  });
  return { ...v, fd, meta, signature: layout.toString("hex") };
}

export function* stripes(meta: Metadata[]) {
  let ordinal = 0, position = headerSize;
  for (const m of meta) for (let start = 0; start < m.bytes; start += stripeSize) {
    const bytes = Math.min(stripeSize, m.bytes - start);
    const half = Math.ceil(bytes / 2);
    yield { name: m.name, ordinal: ++ordinal, start, bytes, half, position, size: half + tag };
    position += half + tag;
  }
}

/** One parity block can replace either missing data block. Equal width, with at most one pad byte. */
export function parity(left: Buffer, right: Buffer) {
  if (left.length !== right.length) throw new Error("Unequal part widths.");
  const result = Buffer.alloc(left.length);
  for (let i = 0; i < left.length; i++) result[i] = left[i]! ^ right[i]!;
  return result;
}
