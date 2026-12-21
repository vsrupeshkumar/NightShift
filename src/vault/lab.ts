import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { scenarios, type Scenario } from "./drill.ts";
import type { Proof, VaultInput } from "./decode.ts";

export class VaultLab {
  private input?: VaultInput;
  private running = false;
  private sample?: VaultInput & { exportFile: string };
  private folder?: string;
  private closed = false;
  close() {
    this.closed = true;
    if (!this.running) this.cleanup();
  }

  private cleanup() {
    if (this.folder) rmSync(this.folder, { recursive: true, force: true, maxRetries: 3 });
    this.folder = undefined;
    this.sample = undefined;
  }

  constructor(input?: VaultInput) {
    this.input = input;
  }
  info() { return { synthetic: !this.input, scenarios: this.input ? ["clean"] : [...scenarios] }; }

  async run(scenario: Scenario, mask: number) {
    if (this.closed) throw new Error("Vault lab closed.");
    if (this.running) throw new Error("A vault rehearsal is already running.");
    if (!this.info().scenarios.includes(scenario) || !Number.isInteger(mask) || mask < 0 || mask > 7) throw new Error("Invalid vault drill.");
    this.running = true;
    try {
      if (!this.input && !this.sample) this.folder = mkdtempSync(join(tmpdir(), "stillgone-drill-"));
      return await new Promise<Proof>((resolve, reject) => {
        // Only file references supplied at startup go to the worker. The UI never receives the key.
        const worker = new Worker(new URL("./worker.ts", import.meta.url), {
          execArgv: [], workerData: { input: this.input, sample: this.sample, folder: this.folder, scenario, mask },
        });
        let proof: Proof | undefined;
        worker.once("message", result => {
          proof = result.proof;
          if (!this.input) this.sample = result.sample;
        });
        worker.once("error", reject);
        worker.once("exit", code => {
          if (code === 0 && proof) resolve(proof);
          else reject(new Error("Vault rehearsal stopped."));
        });
      });
    } finally { this.running = false; }
  }
}
