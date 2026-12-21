import { executeRun } from "./run.ts";

process.env.OMEGA_TELEMETRY = "0";
const dir = process.argv[2];
if (!dir) throw new Error("Missing run directory.");
try {
  await executeRun(dir);
} catch (error) {
  console.error(error instanceof Error ? error.message : "The recovery worker stopped.");
  process.exitCode = 1;
}
