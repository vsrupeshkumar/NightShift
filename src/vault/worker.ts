import { parentPort, workerData } from "node:worker_threads";
import { demoVault, rehearse } from "./drill.ts";

const { input, sample, folder, scenario, mask } = workerData;
if (input) {
  parentPort!.postMessage({ proof: rehearse(input, false, scenario, mask) });
} else {
  const { key, parts, exportFile } = sample ?? demoVault(folder);
  const fixture = { key, parts, exportFile };
  parentPort!.postMessage({ sample: fixture, proof: rehearse(fixture, true, scenario, mask) });
}
