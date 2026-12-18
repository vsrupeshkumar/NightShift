import { FileMemoryStore } from "@future-agi/omega-memory";
import { ORDER_RULE } from "./orders.ts";

export type Verdict = "success" | "failure";

export interface TrustEvent {
  readonly rule: string;
  readonly verdict: Verdict;
  readonly issueKey: string;
  readonly night: string;
  readonly attempt: number;
  /** `attempt` from a fix attempt, `patrol` from what people did with the PR later, `history` from a seed. */
  readonly source: "attempt" | "patrol" | "history";
  readonly reason: string;
  readonly at: string;
}

export interface RuleTrust {
  readonly rule: string;
  readonly successes: number;
  readonly failures: number;
  readonly judged: number;
  /** Mean of Beta(1 + successes, 1 + failures): 0.5 with no evidence. */
  readonly mean: number;
  readonly low: number;
  readonly high: number;
  readonly benched: boolean;
}

const AGENT_ID = "night-shift-dispatcher";

/** Mean and an approximate 80% interval of Beta(1 + s, 1 + f). */
export function betaSummary(successes: number, failures: number): { mean: number; low: number; high: number } {
  const a = 1 + successes;
  const b = 1 + failures;
  const mean = a / (a + b);
  const sd = Math.sqrt((a * b) / ((a + b) ** 2 * (a + b + 1)));
  const clamp = (x: number) => Math.min(1, Math.max(0, x));
  return { mean, low: clamp(mean - 1.2816 * sd), high: clamp(mean + 1.2816 * sd) };
}

/**
 * Per-rule trust learned from outcomes, kept in Omega memory so it survives restarts and carries from night to night.
 * Each issue counts once per night: its latest verdict wins, so a fix that a person later closes unmerged turns from a
 * success into a failure, and a repaired fix that passes replaces the failed attempt before it.
 */
export class TrustLedger {
  private readonly store: FileMemoryStore;

  constructor(path: string) {
    this.store = new FileMemoryStore(path);
  }

  async events(): Promise<TrustEvent[]> {
    const records = await this.store.list("agent");
    const out: TrustEvent[] = [];
    for (const record of records) {
      if (record.agentId !== AGENT_ID || !record.tags.includes("trust")) continue;
      const m = (record.metadata ?? {}) as Record<string, unknown>;
      if (typeof m.rule !== "string" || (m.verdict !== "success" && m.verdict !== "failure")) continue;
      out.push({
        rule: m.rule,
        verdict: m.verdict,
        issueKey: String(m.issueKey ?? ""),
        night: String(m.night ?? ""),
        attempt: Number(m.attempt ?? 0),
        source: m.source === "patrol" || m.source === "history" ? m.source : "attempt",
        reason: String(m.reason ?? ""),
        at: String(m.at ?? ""),
      });
    }
    return out.sort((x, y) => x.at.localeCompare(y.at));
  }

  /**
   * Records a verdict once: the same night, issue, attempt and source is never counted twice, even after a restart. A
   * Night Order carries no rule to learn about, so its verdicts are not recorded.
   */
  async record(event: Omit<TrustEvent, "at"> & { at?: string }): Promise<boolean> {
    if (event.rule === ORDER_RULE) return false;
    const existing = await this.events();
    const same = existing.find(
      (e) => e.night === event.night && e.issueKey === event.issueKey && e.attempt === event.attempt && e.source === event.source && e.verdict === event.verdict,
    );
    if (same) return false;
    const at = event.at ?? new Date().toISOString();
    await this.store.put({
      scope: "agent",
      agentId: AGENT_ID,
      content: `${event.rule} ${event.verdict} on ${event.issueKey} (attempt ${event.attempt}, ${event.night}): ${event.reason}`,
      tags: ["night-shift", "trust", `rule:${event.rule}`, event.verdict],
      importance: event.verdict === "failure" ? 0.7 : 0.5,
      metadata: { ...event, at },
    });
    return true;
  }

  async snapshot(benchAfter: number, benchBelow: number): Promise<Map<string, RuleTrust>> {
    return summarize(await this.events(), benchAfter, benchBelow);
  }
}

export function summarize(events: readonly TrustEvent[], benchAfter: number, benchBelow: number): Map<string, RuleTrust> {
  const latest = new Map<string, TrustEvent>();
  for (const event of [...events].sort((x, y) => x.at.localeCompare(y.at))) {
    latest.set(`${event.night}|${event.issueKey}`, event);
  }
  const counts = new Map<string, { s: number; f: number }>();
  for (const event of latest.values()) {
    const c = counts.get(event.rule) ?? { s: 0, f: 0 };
    if (event.verdict === "success") c.s++;
    else c.f++;
    counts.set(event.rule, c);
  }
  const out = new Map<string, RuleTrust>();
  for (const [rule, { s, f }] of counts) out.set(rule, trustOf(rule, s, f, benchAfter, benchBelow));
  return out;
}

export function trustOf(rule: string, successes: number, failures: number, benchAfter: number, benchBelow: number): RuleTrust {
  const { mean, low, high } = betaSummary(successes, failures);
  const judged = successes + failures;
  return { rule, successes, failures, judged, mean, low, high, benched: judged >= benchAfter && mean < benchBelow };
}
