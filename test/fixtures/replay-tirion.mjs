// Replays what Tirion 0.4.0.980 printed for a headless run on a machine with no model provider set up: its result JSON
// on standard output, its explanation on standard error, and exit code 1. The brief on standard input is ignored.
import { readFileSync } from "node:fs";

const here = new URL(".", import.meta.url);
process.stdout.write(readFileSync(new URL("tirion-0.4-no-provider.result.json", here)));
process.stderr.write(readFileSync(new URL("tirion-0.4-no-provider.stderr.txt", here)));
process.exitCode = 1;
