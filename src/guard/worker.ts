import { parentPort, workerData } from "node:worker_threads";
import { sampleTimeline } from "./demo.ts";
import { rollback } from "./replay.ts";

const { temp, query } = workerData;
const loc = workerData.loc ?? sampleTimeline(temp);
// No browser-provided destinations, commands, storage paths or source directories.
const result = query ? rollback(loc, { through: query.through, skip: query.skip, keep: query.keep }) : undefined;
parentPort!.postMessage({ loc, result });
