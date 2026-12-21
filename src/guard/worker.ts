import { prepareLanguage } from "./structural.ts";
import { parentPort, workerData } from "node:worker_threads";
import { sampleTimeline } from "./demo.ts";
import { rollback } from "./replay.ts";
import { options } from "./options.ts";

const { temp, query } = workerData;
const loc = workerData.loc ?? sampleTimeline(temp);
// Only the validated selection is accepted. Never forward command or destination options.
if (query?.plan.target) await prepareLanguage(query.plan.target.path);
const result = query && (query.preference ? options(loc, query.plan, 5, query.preference) : rollback(loc, query.plan));
parentPort!.postMessage({ loc, result });
