import { fork, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRun, handover, loadRun, type Request } from "./run.ts";

const worker = fileURLToPath(new URL("./worker.ts", import.meta.url));

export function launch(dir: string) {
  const { PATH, SystemRoot, TEMP, TMP, TMPDIR } = process.env;
  return fork(worker, [dir], {
    env: { PATH, SystemRoot, TEMP, TMP, TMPDIR, OMEGA_TELEMETRY: "0" },
    execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
}

export function wait(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  });
}

export async function drill(home: string) {
  const dir = createRun(home, { kind: "case", mask: 15 });
  const child = launch(dir);
  let cut = false;
  child.on("message", (m: { completed: number; phase: string }) => {
    if (!cut && m.completed === 1 && m.phase.endsWith("testing flat")) cut = child.kill("SIGKILL");
  });
  const code = await wait(child);
  const before = loadRun(dir);
  if (!cut || code === 0 || before.results.length !== 1) throw new Error("Could not interrupt the worker during the second restore.");
  if (await wait(launch(dir)) !== 0) throw new Error("Resume failed.");
  const after = loadRun(dir);
  if (after.status !== "complete" || after.results.length !== 3 || after.previousResults !== 1 ||
      JSON.stringify(before.results[0]) !== JSON.stringify(after.results[0])) throw new Error("Recovery evidence changed on resume.");
  return { id: after.id, interrupted: before.phase, reused: after.previousResults, completed: after.results.length, report: join(dir, "report.md") };
}

/** Only the process launching the room chooses a real package. HTTP clients cannot supply filesystem paths. */
export class RecoveryDesk {
  private home: string;
  private snapshot?: string;
  private current?: string;
  private child?: ChildProcess;
  private failure?: string;

  constructor(home: string, snapshot?: string) {
    this.home = home;
    this.snapshot = snapshot;
  }

  open(id: string) {
    if (this.child) throw new Error("A rehearsal is already running.");
    this.current = resumeDir(this.home, id);
    this.failure = undefined;
  }

  view() {
    const run = this.current ? loadRun(this.current) : null;
    return { run, busy: Boolean(this.child), hasPackage: Boolean(this.snapshot), failure: this.failure,
      summary: run ? handover(run) : null };
  }

  start(kind: Request["kind"] | "resume", mask: number) {
    if (this.child) throw new Error("A rehearsal is already running.");
    if (kind === "resume") {
      if (!this.current || loadRun(this.current).status === "complete") throw new Error("No interrupted rehearsal.");
    } else {
      if (kind === "package" && !this.snapshot) throw new Error("No package selected at startup.");
      const selectedPackage = this.current && loadRun(this.current).cases[0] === null;
      const snapshot = kind === "package" || (kind === "omissions" && selectedPackage) ? this.snapshot : undefined;
      if (kind === "omissions" && selectedPackage && !snapshot) throw new Error("Reopen with --package to test this local snapshot.");
      this.current = createRun(this.home, { kind, mask, snapshot });
    }
    this.failure = undefined;
    const dir = this.current;
    const child = launch(dir);
    this.child = child;
    void wait(child).then(code => {
      if (code !== 0) this.failure = "Worker stopped. Review the checkpoint and resume.";
    }).catch(() => { this.failure = "Could not launch the recovery worker."; })
      .finally(() => { this.child = undefined; });
    return this.view();
  }

  stop() {
    this.child?.kill("SIGKILL");
  }
}

export function resumeDir(home: string, id: string) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Use a recovery run UUID.");
  const dir = join(home, id);
  const run = loadRun(dir);
  if (run.id !== id) throw new Error("The saved run ID is different.");
  return dir;
}
