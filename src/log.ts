import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { clockTime } from "./util.ts";

export type Actor = "Watchman" | "Dispatcher" | "Fixer" | "Inspector" | "Courier" | "Scribe" | "Lineman" | "Supervisor";

export interface LogEvent {
  readonly at: string;
  readonly pid: number;
  readonly actor: Actor;
  readonly kind: string;
  readonly message: string;
  readonly data?: Record<string, unknown>;
}

export interface LogOptions {
  readonly humanFile: string;
  readonly eventsFile: string;
  readonly echo?: boolean;
  readonly redact?: (text: string) => string;
  readonly now?: () => Date;
}

const SECRET_NAME = /TOKEN|SECRET|PASSWORD|API_KEY|WEBHOOK/i;

/** Masks the values of secret-looking environment variables, plus any extra values given. */
export function makeRedactor(env: NodeJS.ProcessEnv, extra: readonly (string | null | undefined)[] = []): (text: string) => string {
  const values = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (value && value.length >= 6 && SECRET_NAME.test(name)) values.add(value);
  }
  for (const value of extra) if (value && value.length >= 6) values.add(value);
  const sorted = [...values].sort((a, b) => b.length - a.length);
  return (text) => sorted.reduce((out, secret) => out.split(secret).join("***"), text);
}

/**
 * The night's two logs: a human one (`HH:MM:SS  Actor  message`) for the morning reader, and `events.jsonl`
 * for the report. Every line is appended synchronously, so what was written before a SIGKILL is on disk.
 */
export class NightLog {
  private readonly options: LogOptions;
  private readonly redact: (text: string) => string;
  private readonly now: () => Date;

  constructor(options: LogOptions) {
    this.options = options;
    this.redact = options.redact ?? ((text) => text);
    this.now = options.now ?? (() => new Date());
    mkdirSync(dirname(options.humanFile), { recursive: true });
    mkdirSync(dirname(options.eventsFile), { recursive: true });
  }

  line(actor: Actor, message: string, kind = "note", data?: Record<string, unknown>): void {
    const at = this.now();
    const text = this.redact(message);
    const human = `${clockTime(at)}  ${actor.padEnd(10)}  ${text}`;
    appendFileSync(this.options.humanFile, `${human}\n`);
    const event: LogEvent = { at: at.toISOString(), pid: process.pid, actor, kind, message: text, ...(data ? { data } : {}) };
    appendFileSync(this.options.eventsFile, `${this.redact(JSON.stringify(event))}\n`);
    if (this.options.echo) process.stdout.write(`${human}\n`);
  }

  /** A divider in the human log only, such as the crew coming on shift. */
  banner(text: string): void {
    const line = `\n======== ${this.redact(text)} ========\n`;
    appendFileSync(this.options.humanFile, `${line}\n`);
    if (this.options.echo) process.stdout.write(`${line}\n`);
  }
}
