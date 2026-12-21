/** Supplemental offline copy. Never changes the independently recoverable primary generations. */
import { closeSync, fstatSync, mkdirSync, openSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { digest, MAX_BYTES, newDirectory, regularFile, scratch } from "../recovery/git.ts";
import { readPackage, restore } from "../recovery/restore.ts";
import { layers, limit, readAt, readKey, send } from "../vault/format.ts";
import { readCatalog, seal, unseal, type Location } from "./catalog.ts";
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

export function pack(loc: Location, to: string, bucket = digest) {
  const book = readCatalog(loc), key = readKey(loc.key);
  const dir = newDirectory(safeDestination(loc, book, to), realpathSync(loc.state));
  const seen = new Map<string, number[]>();
  const index: Index = { version: 1, frames: [] };
  let unique = 0, rawBytes = 0, duplicateBytes = 0, packedBytes = 0;
  function store(data: Buffer) {
    rawBytes += data.length;
    const hash = bucket(data), ids = seen.get(hash) ?? [];
    for (const id of ids) {
      if (block(dir, key, id).equals(data)) { duplicateBytes += data.length; return id; }
    }
    const id = ++unique;
    const bytes = seal(key, blockLabel(id), data);
    writeFileSync(join(dir, filename(id)), bytes, { flag: "wx", mode: 0o600, flush: true });
    packedBytes += bytes.length;
    ids.push(id);
    seen.set(hash, ids);
    return id;
  }
  try {
    for (const frame of book.frames) scratch(root => {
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
    writeFileSync(join(dir, manifest), bytes, { flag: "wx", mode: 0o600, flush: true });
    if (JSON.stringify(readIndex(dir, key)) !== JSON.stringify(index)) throw new Error("Archive inventory mismatch.");
    return { frames: index.frames.length, unique, rawBytes, duplicateBytes, packedBytes: packedBytes + bytes.length };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}
