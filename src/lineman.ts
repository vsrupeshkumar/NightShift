import { SonarError } from "./sonar.ts";
import type { Outage } from "./state.ts";
import { errorMessage, sleep } from "./util.ts";

/**
 * The Lineman watches the line to the outside world: SonarQube and GitHub. Everything else the crew does (Tirion with a
 * local model, the tests, SonarSource's analyzer, commits, receipts) works without it, so when the line goes down the
 * crew keeps working and holds back only what has to leave the machine.
 */

const NETWORK_TEXT = [
  /could not resolve host/i,
  /unable to access/i,
  /failed to connect/i,
  /connection (?:refused|reset|timed out)/i,
  /network is unreachable/i,
  /could not read from remote repository/i,
  /operation timed out/i,
  /\bE(?:CONNREFUSED|CONNRESET|NOTFOUND|AI_AGAIN|TIMEDOUT|HOSTUNREACH|NETUNREACH|PIPE)\b/,
  /\bUND_ERR_(?:SOCKET|CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|CLOSED)\b/,
  /fetch failed/i,
  /socket hang up/i,
  /other side closed/i,
  /the operation was aborted due to timeout/i,
  /did not answer/i,
];

/** Thrown instead of calling out while the line is known to be down, so the crew does not sit through retries. */
export class LineDownError extends Error {
  override readonly name = "LineDownError";
}

function causes(error: unknown): unknown[] {
  const chain: unknown[] = [];
  let current: unknown = error;
  for (let depth = 0; current && depth < 5; depth++) {
    chain.push(current);
    current = (current as { cause?: unknown }).cause;
  }
  return chain;
}

/**
 * Whether an error means the other side could not be reached at all, as opposed to answering with a refusal. A 401 or
 * a 404 is an answer: the line is up. A refused connection, a DNS failure or a timeout is not.
 */
export function isNetworkError(error: unknown): boolean {
  if (error instanceof LineDownError) return true;
  if (error instanceof SonarError) return error.status === null;
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === "number" && status > 0) return status === 502 || status === 503 || status === 504;
  for (const link of causes(error)) {
    const code = (link as { code?: unknown } | null)?.code;
    if (typeof code === "string" && NETWORK_TEXT.some((re) => re.test(code))) return true;
    let text = "";
    if (link instanceof Error) text = link.message;
    else if (typeof link === "string") text = link;
    if (text && NETWORK_TEXT.some((re) => re.test(text))) return true;
  }
  return false;
}

export interface LinemanOptions {
  /** URLs to try when the crew asks whether the line is back. Any HTTP answer counts as up. */
  readonly probes: readonly string[];
  readonly timeoutMs: number;
  /** The night's outage record, kept in its state so it survives restarts. */
  readonly outages: Outage[];
  readonly say: (message: string, kind: "line-down" | "line-up") => void;
  /** Saves the night after the record changes. */
  readonly save?: () => void;
  readonly now?: () => Date;
}

export class Lineman {
  private readonly options: LinemanOptions;

  constructor(options: LinemanOptions) {
    this.options = options;
  }

  private get open(): Outage | undefined {
    const last = this.options.outages.at(-1);
    return last && last.to === null ? last : undefined;
  }

  /** Whether the line is up, as far as the crew last saw. */
  get up(): boolean {
    return this.open === undefined;
  }

  get outages(): readonly Outage[] {
    return this.options.outages;
  }

  /** How long the line has been down in all tonight, in milliseconds, counting an outage still going on. */
  downMs(): number {
    const now = (this.options.now ?? (() => new Date()))().getTime();
    return this.options.outages.reduce((sum, o) => sum + Math.max(0, (o.to ? Date.parse(o.to) : now) - Date.parse(o.from)), 0);
  }

  /**
   * Records that a call could not reach the other side. Only the first failure of an outage is logged. `since` is when
   * the failed call began, which dates the outage better than its end: a client may retry for seconds before giving up.
   */
  down(reason: string, since?: Date): void {
    if (this.open) return;
    const when = (this.options.now ?? (() => new Date()))();
    // The failure that found the line down counts as the latest look at it.
    this.lastProbe = when.getTime();
    const at = (since && since.getTime() < when.getTime() ? since : when).toISOString();
    this.options.outages.push({ from: at, to: null, reason: reason.slice(0, 300) });
    this.options.say(`The line is down (${reason.slice(0, 160)}). The crew keeps working on this machine and holds back what has to go out.`, "line-down");
    this.options.save?.();
  }

  /** Records that a call got through. Closes the outage, if there was one. */
  back(): void {
    const open = this.open;
    if (!open) return;
    const at = (this.options.now ?? (() => new Date()))();
    open.to = at.toISOString();
    const seconds = Math.round((at.getTime() - Date.parse(open.from)) / 1000);
    this.options.say(`The line is back after ${seconds}s; what the crew held goes out next.`, "line-up");
    this.options.save?.();
  }

  private lastProbe = 0;

  /**
   * Watches one call: a network failure marks the line down, an answer (even an error status) marks it up. While the
   * line is known to be down, calls fail at once without going out, except one every 10 seconds: that one first probes
   * the line (or, with no probe URLs, is let through to find out).
   */
  async watch<T>(call: () => Promise<T>): Promise<T> {
    if (!this.up) {
      const now = (this.options.now ?? (() => new Date()))().getTime();
      const down = () => new LineDownError(`The line is down (since ${this.open?.from ?? "earlier"}); not calling out.`);
      if (now - this.lastProbe < 10_000) throw down();
      this.lastProbe = now;
      if (this.options.probes.length > 0 && !(await this.probe())) throw down();
    }
    const started = (this.options.now ?? (() => new Date()))();
    try {
      const result = await call();
      this.back();
      return result;
    } catch (error) {
      if (isNetworkError(error)) this.down(errorMessage(error), started);
      else this.back();
      throw error;
    }
  }

  /**
   * Waits for the line to come back: probes after 1 s, 2 s, 4 s and so on, then once a minute, until `until` (epoch ms).
   * Returns whether the line is up. With no probe URLs there is nothing to wait on, so it returns at once.
   */
  async waitUntilUp(until: number, pause: (ms: number) => Promise<void> = sleep): Promise<boolean> {
    const now = () => (this.options.now ?? (() => new Date()))().getTime();
    let delay = 1_000;
    while (!this.up) {
      const left = until - now();
      if (this.options.probes.length === 0 || left <= 0) return false;
      await pause(Math.min(delay, left));
      delay = Math.min(delay * 2, 60_000);
      if (await this.probe()) return true;
    }
    return true;
  }

  /** Asks each probe URL once. Any HTTP answer means the line is up; the outage record follows what it finds. */
  async probe(): Promise<boolean> {
    if (this.options.probes.length === 0) return this.up;
    const failures: string[] = [];
    for (const url of this.options.probes) {
      try {
        const response = await fetch(url, { method: "GET", signal: AbortSignal.timeout(this.options.timeoutMs) });
        await response.body?.cancel().catch(() => undefined);
        this.back();
        return true;
      } catch (error) {
        failures.push(`${new URL(url).host}: ${errorMessage(error)}`);
      }
    }
    this.down(failures.join("; "));
    return false;
  }
}
