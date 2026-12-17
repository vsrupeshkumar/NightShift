import { SonarError } from "./sonar.ts";
import type { Outage } from "./state.ts";
import { errorMessage } from "./util.ts";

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
  if (error instanceof SonarError) return error.status === null;
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === "number" && status > 0) return status === 502 || status === 503 || status === 504;
  for (const link of causes(error)) {
    const code = (link as { code?: unknown } | null)?.code;
    if (typeof code === "string" && NETWORK_TEXT.some((re) => re.test(code))) return true;
    const text = link instanceof Error ? link.message : typeof link === "string" ? link : "";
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

  /** Records that a call could not reach the other side. Only the first failure of an outage is logged. */
  down(reason: string): void {
    if (this.open) return;
    const at = (this.options.now ?? (() => new Date()))().toISOString();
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
    this.options.say(`The line is back after ${seconds}s. Releasing what the crew held.`, "line-up");
    this.options.save?.();
  }

  /** Watches one call: a network failure marks the line down, an answer (even an error status) marks it up. */
  async watch<T>(call: () => Promise<T>): Promise<T> {
    try {
      const result = await call();
      this.back();
      return result;
    } catch (error) {
      if (isNetworkError(error)) this.down(errorMessage(error));
      else this.back();
      throw error;
    }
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
