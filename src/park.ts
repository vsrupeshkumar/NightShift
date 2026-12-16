import { readJson, sleep, writeJsonAtomic } from "./util.ts";
import type { NightLog } from "./log.ts";
import type { CrewHooks, ParkPoint, WorkStep } from "./workflow.ts";
import { PARK_POINTS, WORK_STEPS } from "./workflow.ts";

/**
 * A drill point: where a crew process stops itself so the supervisor can pull the plug at an exact instant, such as
 * `journaled:commit`, right after Omega's journal recorded the commit step and before the checkpoint was written.
 */
export interface ParkSpec {
  readonly point: ParkPoint;
  readonly step: WorkStep;
}

/** What a parked crew process writes, so the supervisor knows it can pull the plug now. */
export interface ParkedRecord {
  readonly pid: number;
  readonly at: string;
  readonly spec: string;
  readonly runId: string;
}

const POINT_TEXT: Record<ParkPoint, string> = {
  work: "after its work and before its result was saved",
  saved: "after its result was saved and before Omega's journal recorded it",
  journaled: "after Omega's journal recorded it and before the checkpoint",
};

export function parseParkSpec(raw: string): ParkSpec {
  const [point, step, ...rest] = raw.split(":");
  if (rest.length > 0 || !(PARK_POINTS as readonly string[]).includes(point ?? "") || !(WORK_STEPS as readonly string[]).includes(step ?? "")) {
    throw new Error(`"${raw}" is not a drill point. Use <point>:<step>, with point one of ${PARK_POINTS.join(", ")} and step one of ${WORK_STEPS.join(", ")}.`);
  }
  return { point: point as ParkPoint, step: step as WorkStep };
}

export const describePark = (spec: ParkSpec): string => `step ${spec.step}, ${POINT_TEXT[spec.point]}`;

/** Reads who is parked right now, if anyone. */
export const readParked = (file: string): ParkedRecord | undefined => readJson<ParkedRecord>(file);

/**
 * Hooks that park this crew process the first time it reaches the drill point: it records where it stopped and waits
 * for the plug to be pulled. A park with no supervisor to pull the plug gives up after `patienceMs` and carries on.
 */
export function parkingHooks(spec: ParkSpec, file: string, log: NightLog, patienceMs = 120_000): CrewHooks {
  let parked = false;
  return {
    async at(point, step, job) {
      if (parked || point !== spec.point || step !== spec.step) return;
      parked = true;
      const raw = `${spec.point}:${spec.step}`;
      writeJsonAtomic(file, { pid: process.pid, at: new Date().toISOString(), spec: raw, runId: job.runId } satisfies ParkedRecord);
      log.line("Watchman", `Parked for a drill at ${describePark(spec)} (${job.runId}); waiting for the plug to be pulled.`, "parked", { spec: raw, runId: job.runId });
      await sleep(patienceMs);
      log.line("Watchman", `Nobody pulled the plug within ${Math.round(patienceMs / 1000)}s; carrying on.`, "unparked", { spec: raw });
    },
  };
}
