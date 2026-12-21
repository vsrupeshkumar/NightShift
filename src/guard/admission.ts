/** A policy replenishes capacity units per interval. One JS event loop owns all mutations. */
export type Policy = { kind: "window" | "bucket"; capacity: number; intervalMs: number };
type State = { at: number; credits: number; accepted: number; rejected: number; times: number[] };
export class Governor {
  private states = new Map<string, State>();
  private policies: Map<string, Policy>;
  private clock: () => number;
  constructor(policies: Record<string, Policy>, clock = () => Math.floor(performance.now())) {
    this.clock = clock;
    this.policies = new Map(Object.entries(structuredClone(policies)));
    for (const p of this.policies.values()) {
      validatePolicy(p);
    }
  }
  take(client: string, resource: string) {
    const p = this.policies.get(resource);
    const now = this.clock();
    if (!client || !p || !Number.isSafeInteger(now) || now < 0) throw new Error("Invalid quota request.");
    const key = JSON.stringify([client, resource]);
    const { state, decision } = consume(p, now, this.states.get(key));
    this.states.set(key, state);
    return decision;
  }
}

export type AgentLimit = { agent: string; policy: Policy | "blocked"; state?: State; outcomes?: boolean[] };
export function validatePolicy(p: Policy) {
  if (!["bucket", "window"].includes(p.kind) || !Number.isSafeInteger(p.capacity) || p.capacity < 1 ||
      p.capacity > 10000 || !Number.isSafeInteger(p.intervalMs) || p.intervalMs < 1 || p.intervalMs > 86400000) {
    throw new Error("Invalid rate policy.");
  }
}

export function consume(p: Policy, now: number, prior?: State) {
  validatePolicy(p);
  if (!Number.isSafeInteger(now) || now < 0) throw new Error("Invalid clock.");
  const { capacity, intervalMs } = p;
  const max = capacity * intervalMs;
  const s: State = prior ? structuredClone(prior) : { at: now, credits: max, accepted: 0, rejected: 0, times: [] };
  const t = Math.max(s.at, now);
  let remaining, retryMs, fullMs, allowed;
  if (p.kind === "window") {
    while (s.times.length && s.times[0]! <= t - intervalMs) s.times.shift();
    allowed = s.times.length < capacity;
    if (allowed) s.times.push(t);
    remaining = capacity - s.times.length;
    retryMs = remaining ? 0 : intervalMs - (t - s.times[0]!);
    fullMs = intervalMs - (t - s.times.at(-1)!);
  } else {
    // One whole token costs intervalMs credits. Fractional refills survive rejections.
    s.credits = Math.min(max, s.credits + Math.min(intervalMs, t - s.at) * capacity);
    allowed = s.credits >= intervalMs;
    if (allowed) s.credits -= intervalMs;
    remaining = Math.floor(s.credits / intervalMs);
    retryMs = Math.max(0, Math.ceil((intervalMs - s.credits) / capacity));
    fullMs = Math.ceil((max - s.credits) / capacity);
  }
  s.at = t;
  if (allowed) s.accepted++; else s.rejected++;
  return { state: s, decision: { allowed, remaining, retryMs, fullMs, accepted: s.accepted, rejected: s.rejected } };
}

export class Busy extends Error {
  readonly retryMs: number;
  constructor(retryMs: number) {
    super("Recovery queue full. Retry later.");
    this.retryMs = retryMs;
  }
}

/** A single memory-heavy worker, bounded FIFO waiting room and exact, in-flight retries only. */
export class Rehearsals<T> {
  private active = false;
  private stopped = false;
  private jobs = new Map<string, Promise<T>>();
  private queue: Array<{ run: () => Promise<void>; fail: (e: Error) => void }> = [];
  private quota: Governor;
  constructor(quota: Governor) { this.quota = quota; }
  submit(resource: string, request: string, task: () => Promise<T>) {
    if (this.stopped) throw new Error("Timeline closed.");
    const id = JSON.stringify([resource, request]);
    const retry = this.jobs.get(id);
    if (retry) return retry;
    if (this.queue.length >= 4) throw new Busy(1000);
    const decision = this.quota.take("local-owner", resource);
    if (!decision.allowed) throw new Busy(decision.retryMs);
    const job = new Promise<T>((resolve, reject) => {
      this.queue.push({ fail: reject, run: async () => {
        try { resolve(await task()); } catch (error) { reject(error); }
        finally { this.jobs.delete(id); }
      } });
    });
    this.jobs.set(id, job);
    void this.drain();
    return job;
  }
  private async drain() {
    if (this.active) return;
    this.active = true;
    try { while (this.queue.length) await this.queue.shift()!.run(); }
    finally { this.active = false; }
  }
  close() {
    this.stopped = true;
    for (const job of this.queue.splice(0)) job.fail(new Error("Timeline closed."));
    this.jobs.clear();
  }
}
