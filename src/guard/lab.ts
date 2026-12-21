import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { readCatalog, view, type Location } from "./catalog.ts";
import type { Replay } from "./replay.ts";

type Query = { through: number; skip: number[]; keep: string[] };
export function parseQuery(body: Record<string, unknown>): Query | null {
  const { through, skip, keep } = body;
  if (Object.keys(body).length !== 3 || typeof through !== "number" || !Number.isSafeInteger(through) ||
      !Array.isArray(skip) || !skip.length || !skip.every(Number.isSafeInteger) ||
      !Array.isArray(keep) || !keep.every(s => typeof s === "string")) return null;
  return { through, skip, keep };
}

export class GuardLab {
  private loc?: Location;
  private temp?: string;
  private closed = false;
  private busy = false;
  constructor(loc?: Location) { this.loc = loc; }
  close() {
    this.closed = true;
    if (!this.busy && this.temp) rmSync(this.temp, { recursive: true, force: true, maxRetries: 3 });
  }
  private async work(query?: Query) {
    if (this.closed || this.busy) throw new Error("Timeline busy.");
    this.busy = true;
    try {
      return await new Promise<{ loc: Location; result?: Replay }>((resolve, reject) => {
        const worker = new Worker(new URL("./worker.ts", import.meta.url), {
          execArgv: [], workerData: { loc: this.loc, temp: this.temp, query },
        });
        let message: { loc: Location; result?: Replay } | undefined;
        worker.once("message", data => { message = data; });
        worker.once("error", reject);
        worker.once("exit", code => {
          if (code === 0 && message) resolve(message);
          else reject(new Error("Rehearsal stopped."));
        });
      });
    } finally {
      this.busy = false;
      if (this.closed) this.close();
    }
  }
  async info() {
    if (this.closed) throw new Error("Timeline closed.");
    if (!this.loc) {
      if (this.busy) throw new Error("Preparing the demonstration.");
      if (this.temp) rmSync(this.temp, { recursive: true, force: true });
      this.temp = mkdtempSync(join(tmpdir(), "guard-demo-"));
      this.loc = (await this.work()).loc;
    }
    return { synthetic: !!this.temp, ...view(readCatalog(this.loc)) };
  }
  async preview(query: Query) {
    if (!this.loc) throw new Error("Load the timeline first.");
    return (await this.work(query)).result!;
  }
}
