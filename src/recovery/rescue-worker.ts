import { parentPort, workerData } from "node:worker_threads";
import { example } from "./rescue-example.ts";
import { salvage, type Rescue } from "./salvage.ts";
import { scratch } from "./git.ts";

const { input, mask }: { input?: Rescue; mask: number } = workerData;
function run({ target, sources }: Rescue) {
  return salvage({ target, sources: sources.filter((_, i) => mask & (1 << i)) });
}

parentPort!.postMessage(input ? run(input) : scratch(dir => run(example(dir))));
