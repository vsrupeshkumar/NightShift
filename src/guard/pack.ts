/** Supplemental offline copy. Never changes the independently recoverable primary generations. */
import { randomUUID } from "node:crypto";
import { existsSync, renameSync, closeSync, fstatSync, mkdirSync, openSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { digest, inside, MAX_BYTES, newDirectory, regularFile, scratch } from "../recovery/git.ts";
import { readPackage, restore } from "../recovery/restore.ts";
import { layers, limit, readAt, readKey, send } from "../vault/format.ts";
import { exclusive, readCatalog, seal, unseal, type Location } from "./catalog.ts";
import { openFrame, safeDestination, signature } from "./guard.ts";

const size = 1024 * 1024;
const manifest = "pack.sgc";
const indexLabel = Buffer.from("StillGone portable index v1");
const blockLabel = (n: number) => Buffer.from("StillGone portable block v1/" + n);
const filename = (n: number) => n.toString(16) + ".sgb";
type Packed = { id: number; signature: string; files: number[][] };
type Index = { version: 1; frames: Packed[] };

function block(dir: string, secret: Buffer, n: number) {
  if (!Number.isSafeInteger(n) || n < 1) throw new Error("Invalid packed block.");
  return unseal(secret, blockLabel(n), regularFile(dir, filename(n), size + 44));
}

function unpack(dir: string, secret: Buffer, frame: Packed, pkg: string) {
  mkdirSync(pkg, { mode: 0o700 });
  for (const [i, name] of layers.entries()) {
    const fd = openSync(join(pkg, name), "wx", 0o600);
    let remaining = limit(name);
    try {
      for (const n of frame.files[i]!) {
        const data = block(dir, secret, n);
        if ((remaining -= data.length) < 0) throw new Error("Oversized packed layer.");
        send(fd, data);
      }
    } finally { closeSync(fd); }
  }
  if (signature(readPackage(pkg)) !== frame.signature) throw new Error("Packed workspace mismatch.");
}

function readIndex(dir: string, key: Buffer): Index {
  const book = JSON.parse(unseal(key, indexLabel, regularFile(dir, manifest, MAX_BYTES)).toString());
  if (book.version !== 1 || !Array.isArray(book.frames) || !book.frames.length) throw new Error("Invalid archive.");
  return book;
}

export function restorePack(loc: Location, to: string, id?: number) {
  const dir = realpathSync(loc.state), key = readKey(loc.key);
  const frames = readIndex(dir, key).frames;
  const frame = frames.find(f => f.id === (id ?? frames.length));
  if (!frame) throw new Error("Unknown packed checkpoint.");
  return scratch(root => {
    const pkg = join(root, "package");
    unpack(dir, key, frame, pkg);
    if (!restore(pkg, join(root, "probe")).exact) throw new Error("Packed rehearsal failed.");
    const result = restore(pkg, to);
    if (!result.exact) throw new Error("Destination differs from packed checkpoint.");
    return { id: frame.id, tree: result.tree, exact: true };
  });
}

export function syncPack(loc: Location, to: string) {
  const state = realpathSync(to), book = readCatalog(loc);
  if ([book.repo, realpathSync(loc.state), ...book.stores].some(root => inside(root, state))) {
    throw new Error("Portable copies belong outside the working and storage directories.");
  }
  return exclusive({ state, key: loc.key }, () => pack(loc, state, digest, true));
}

export function pack(loc: Location, to: string, bucket = digest, append = false) {
  const book = readCatalog(loc), key = readKey(loc.key);
  const dir = append ? realpathSync(to) : newDirectory(safeDestination(loc, book, to), realpathSync(loc.state));
  const seen = new Map<string, number[]>();
  const index: Index = append ? readIndex(dir, key) : { version: 1, frames: [] };
  const previous = index.frames.length;
  const temp = join(dir, randomUUID() + ".tmp");
  let last = 0, writtenBytes = 0;
  const known = new Map<number, number>();
  let unique = 0, rawBytes = 0, duplicateBytes = 0, packedBytes = 0;
  function store(data: Buffer) {
    rawBytes += data.length;
    const hash = bucket(data), ids = seen.get(hash) ?? [];
    for (const id of ids) {
      if (block(dir, key, id).equals(data)) { duplicateBytes += data.length; return id; }
    }
    do { last++; } while (existsSync(join(dir, filename(last))));
    const id = last;
    unique++;
    const bytes = seal(key, blockLabel(id), data);
    writeFileSync(join(dir, filename(id)), bytes, { flag: "wx", mode: 0o600, flush: true });
    packedBytes += bytes.length;
    writtenBytes += bytes.length;
    ids.push(id);
    seen.set(hash, ids);
    return id;
  }
  try {
    for (const [i, prior] of index.frames.entries()) {
      if (prior.id !== i + 1 || book.frames[i]?.signature !== prior.signature) throw new Error("Different checkpoint prefix.");
      // Authenticate each existing block once and keep only lengths and digest references in memory.
      for (const n of prior.files.flat()) {
        const length = known.get(n);
        if (length !== undefined) { rawBytes += length; duplicateBytes += length; continue; }
        const data = block(dir, key, n), hash = bucket(data);
        known.set(n, data.length);
        const ids = seen.get(hash) ?? [];
        ids.push(n);
        seen.set(hash, ids);
        rawBytes += data.length;
        packedBytes += data.length + 44;
        unique++;
        last = Math.max(last, n);
      }
    }
    if (previous === book.frames.length) return { frames: previous, added: 0, unique, rawBytes, duplicateBytes,
      packedBytes: packedBytes + regularFile(dir, manifest, MAX_BYTES).length, writtenBytes: 0 };
    for (const frame of book.frames.slice(previous)) scratch(root => {
      const proof = openFrame(loc, book, frame, root);
      if (proof.status !== "verified") throw new Error("Cannot pack checkpoint " + frame.id);
      const files = layers.map(name => {
        const fd = openSync(join(root, "package", name), "r");
        const chunks: number[] = [];
        try {
          const length = fstatSync(fd).size;
          for (let start = 0; start < length; start += size) {
            const data = readAt(fd, start, Math.min(size, length - start));
            if (!data) throw new Error("Incomplete packed input.");
            chunks.push(store(data));
          }
        } finally { closeSync(fd); }
        return chunks;
      });
      const packed = { id: frame.id, signature: frame.signature, files };
      unpack(dir, key, packed, join(root, "readback"));
      index.frames.push(packed);
    });
    const bytes = seal(key, indexLabel, Buffer.from(JSON.stringify(index)));
    if (bytes.length > MAX_BYTES) throw new Error("Archive inventory too large.");
    writeFileSync(temp, bytes, { flag: "wx", mode: 0o600, flush: true });
    const check = unseal(key, indexLabel, regularFile(dir, temp.slice(dir.length + 1), MAX_BYTES));
    if (check.toString() !== JSON.stringify(index)) throw new Error("Archive inventory mismatch.");
    renameSync(temp, join(dir, manifest));
    return { frames: index.frames.length, added: index.frames.length - previous, unique, rawBytes, duplicateBytes,
      packedBytes: packedBytes + bytes.length, writtenBytes: writtenBytes + bytes.length };
  } catch (error) {
    if (append) rmSync(temp, { force: true });
    else rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}
