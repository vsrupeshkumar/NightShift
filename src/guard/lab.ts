import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { readCatalog, view, type Location } from "./catalog.ts";
import { Governor, Rehearsals } from "./admission.ts";
import { normalize, type Plan, type Preference, type Search } from "./options.ts";
import type { Replay } from "./replay.ts";

export function parseQuery(body: Record<string, unknown>): Plan | null {
  const { through, skip, keep } = body;
  if (Object.keys(body).length !== 3 || typeof through !== "number" ||
      !Array.isArray(skip) || !Array.isArray(keep)) return null;
  try { return normalize({ through, skip, keep }); } catch { return null; }
}

type Job = { plan: Plan; preference?: Preference };
type Message = { loc: Location; result?: Replay | Search };
export class GuardLab {
  private loc?: Location;
  private temp?: string;
  private closed = false;
  private busy = false;
  private starting?: Promise<Message>;
  private queue: Rehearsals<Replay | Search>;
  constructor(loc?: Location, policies = {
    preview: { kind: "bucket" as const, capacity: 12, intervalMs: 60000 },
    compare: { kind: "window" as const, capacity: 4, intervalMs: 60000 },
  }) {
    this.loc = loc;
    this.queue = new Rehearsals(new Governor(policies));
  }
  close() {
    this.closed = true;
    this.queue.close();
    if (!this.busy && this.temp) rmSync(this.temp, { recursive: true, force: true, maxRetries: 3 });
  }
  private async work(query?: Job) {
    if (this.closed || this.busy) throw new Error("Timeline busy.");
    this.busy = true;
    try {
      return await new Promise<Message>((resolve, reject) => {
        const worker = new Worker(new URL("./worker.ts", import.meta.url), {
          execArgv: [], workerData: { loc: this.loc, temp: this.temp, query },
        });
        let message: Message | undefined;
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
      if (!this.starting) {
        if (this.temp) rmSync(this.temp, { recursive: true, force: true });
        this.temp = mkdtempSync(join(tmpdir(), "guard-demo-"));
        this.starting = this.work();
      }
      try { this.loc = (await this.starting).loc; }
      finally { this.starting = undefined; }
    }
    return { synthetic: !!this.temp, ...view(readCatalog(this.loc)) };
  }
  async preview(input: Plan, preference?: Preference) {
    if (!this.loc) throw new Error("Load the timeline first.");
    const plan = normalize(input);
    const job = { plan, preference };
    return this.queue.submit(preference ? "compare" : "preview", JSON.stringify(job), async () => (await this.work(job)).result!);
  }
}
