import { Worker } from "node:worker_threads";
import { exampleLabels } from "./rescue-example.ts";
import { LIMIT, type Rescue, type RescueProof } from "./salvage.ts";

export class RescueLab {
  private input?: Rescue;
  private running = false;
  readonly labels: string[];
  readonly focus: boolean;

  constructor(input?: Rescue, focus = false) {
    this.input = input;
    this.focus = focus;
    this.labels = input?.sources.map((s, i) => (s.kind === "snapshot" ? "Snapshot " : "File ") + (i + 1)) ?? exampleLabels;
    if (this.labels.length > LIMIT) throw new Error("Choose up to eight rescue sources.");
  }

  info() {
    return { labels: this.labels, synthetic: !this.input };
  }

  /** No paths or destination can be supplied by HTTP. A worker keeps live status responsive. */
  async check(mask: number) {
    if (this.running) throw new Error("A rescue rehearsal is already running.");
    if (!Number.isInteger(mask) || mask < 0 || mask >= (1 << this.labels.length)) throw new Error("Invalid selection.");
    this.running = true;
    try {
      const result = await new Promise<RescueProof>((resolve, reject) => {
        const worker = new Worker(new URL("./rescue-worker.ts", import.meta.url), {
          execArgv: [], workerData: { input: this.input, mask },
        });
        let receipt: RescueProof | undefined;
        worker.on("message", proof => { receipt = proof; });
        worker.once("error", reject);
        worker.once("exit", code => {
          if (code === 0 && receipt) resolve(receipt);
          else reject(new Error("The rescue worker stopped."));
        });
      });
      return { ...this.info(), mask, proof: result };
    } finally {
      this.running = false;
    }
  }
}
