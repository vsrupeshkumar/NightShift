import { createProviderFromModel } from "@future-agi/omega-core";
import type { ModelProvider, ModelRequest, ModelResponse } from "@future-agi/omega-core";
import { isOrder, orderNumber } from "./orders.ts";
import { plural, spot } from "./util.ts";

export const OFFLINE_MODEL_ID = "night-shift:offline-scribe";

export const SCRIBE_INSTRUCTIONS = [
  "You are Scribe on Night Shift, an overnight crew that fixes SonarQube issues while the team sleeps.",
  "An issue whose rule is nightshift:order is a Night Order: a task a person on the team wrote in plain words, not a SonarQube finding.",
  "You get facts as JSON between <facts> tags. Write only from those facts: never invent tests, numbers, links or outcomes.",
  "Lead with anything that went wrong. Say plainly what is proven (tests, scope checks, SonarQube's gate) and what is not.",
  "Write GitHub-flavoured markdown, at most 170 words, no headings, no emoji.",
].join(" ");

export interface IssueFacts {
  readonly key: string;
  readonly rule: string;
  readonly ruleName: string;
  readonly severity: string;
  readonly type: string;
  readonly path: string;
  readonly line: number | null;
  readonly message: string;
}

export interface PrFacts {
  readonly kind: "pr";
  readonly simulated: boolean;
  readonly issue: IssueFacts;
  readonly attempt: number;
  readonly repairOf: readonly { rule: string; path: string; line: number | null; message: string }[];
  /** Who found the issues a repair attempt fixes: SonarQube's gate, or SonarSource's analyzer on this machine. */
  readonly repairFoundBy?: string;
  readonly tirion: { readonly status: string; readonly outcome: string | null; readonly seconds: number; readonly note: string };
  readonly change: { readonly files: readonly { path: string; added: number; removed: number }[]; readonly lines: number };
  readonly inspection: {
    readonly accepted: boolean;
    readonly reasons: readonly string[];
    readonly testCommand: string;
    readonly testsBefore: string;
    readonly testsAfter: string;
    /** SonarSource's analyzer on this machine: which version, and what it found. */
    readonly analyzer?: string;
  };
}

export interface MorningFacts {
  readonly kind: "morning";
  readonly simulated: boolean;
  readonly hours: string;
  readonly shipped: number;
  readonly awaitingGate: number;
  /** Fixes committed on this machine while the line was down, waiting to go out. */
  readonly held?: number;
  /** Minutes the line to SonarQube or GitHub was down tonight. */
  readonly lineDownMinutes?: number;
  readonly rejected: number;
  readonly gateFailed: number;
  readonly crewErrors: number;
  readonly notStarted: number;
  readonly benchedRules: readonly string[];
  readonly plugsPulled: number;
  readonly finishedStepsRepeated: number;
  readonly inFlightReruns: number;
  /** Finished steps whose saved result was handed back after a restart instead of running them again. */
  readonly handedBack: number;
  readonly wentWrong: readonly string[];
  readonly needsYou: number;
}

export type ScribeFacts = PrFacts | MorningFacts;

export function factsMessage(facts: ScribeFacts): string {
  const ask = facts.kind === "pr" ? "Write the explanation for this pull request." : "Write a short note to the team about last night.";
  return `${ask}\n<facts>\n${JSON.stringify(facts)}\n</facts>`;
}

function messageText(content: ModelRequest["messages"][number]["content"]): string {
  if (typeof content === "string") return content;
  return content.map((part) => ("text" in part && typeof part.text === "string" ? part.text : "")).join("\n");
}

/** The trimmed text between the first `open` and the first `close` after it, or null. */
function between(text: string, open: string, close: string): string | null {
  const start = text.indexOf(open);
  if (start === -1) return null;
  const end = text.indexOf(close, start + open.length);
  return end === -1 ? null : text.slice(start + open.length, end).trim();
}

export function readFacts(request: ModelRequest): ScribeFacts | null {
  for (const message of [...request.messages].reverse()) {
    if (message.role !== "user") continue;
    const facts = between(messageText(message.content), "<facts>", "</facts>");
    if (!facts) continue;
    try {
      return JSON.parse(facts) as ScribeFacts;
    } catch {
      return null;
    }
  }
  return null;
}

const where = (issue: { path: string; line: number | null }): string => `\`${spot(issue)}\``;
const tirionNote = (note: string): string => (note ? ` Its note: "${note}"` : "");

/** What the crew was asked to do, in its source's terms: a Night Order a person wrote, or a SonarQube finding. */
function askedFor(issue: IssueFacts, rejected: boolean): string {
  if (isOrder(issue)) return `${rejected ? "**The order.**" : "**What was ordered.**"} Night Order ${orderNumber(issue)} at ${where(issue)}: ${issue.message}`;
  return rejected
    ? `**The issue.** SonarQube rule \`${issue.rule}\` (${issue.severity.toLowerCase()} ${issue.type.toLowerCase().replace("_", " ")}) at ${where(issue)}: ${issue.message}`
    : `**What SonarQube flagged.** \`${issue.rule}\` (${issue.ruleName}) at ${where(issue)}: ${issue.message}`;
}

/** The PR text for an attempt the Inspector stopped: nothing was committed, so it says what was tried and who is next. */
function rejectedPr(facts: PrFacts, files: string): string[] {
  const { issue, inspection, tirion } = facts;
  return [
    `**What went wrong.** The Inspector rejected this attempt: ${inspection.reasons.join("; ")}. Nothing was committed or pushed.`,
    "",
    askedFor(issue, true),
    "",
    `**What Tirion tried.** It finished with status \`${tirion.status}\` after ${tirion.seconds}s and changed ${files}.${tirionNote(tirion.note)}`,
    "",
    isOrder(issue)
      ? "**Next.** This order needs a person: reword it and order it again, or make the change by hand."
      : "**Next.** This one needs a person. The crew lowered its trust in this rule, so it will be more careful with it.",
  ];
}

export function writePrOffline(facts: PrFacts): string {
  const { change, inspection, tirion } = facts;
  const files = change.files.map((f) => `\`${f.path}\` (+${f.added} −${f.removed})`).join(", ") || "no files";
  const lines: string[] = [];
  if (facts.simulated) lines.push("_Simulated night: SonarQube and Tirion were stand-ins._", "");
  if (!inspection.accepted) return [...lines, ...rejectedPr(facts, files)].join("\n");
  lines.push(askedFor(facts.issue, false), "");
  if (facts.repairOf.length > 0) {
    const found = facts.repairOf.map((i) => `\`${i.rule}\` at ${where(i)}`).join(", ");
    const them = facts.repairOf.length === 1 ? "it" : "them";
    lines.push(
      facts.repairFoundBy && facts.repairFoundBy !== "SonarQube"
        ? `**Repair attempt ${facts.attempt}.** ${facts.repairFoundBy} found ${plural(facts.repairOf.length, "issue")} in the previous attempt (${found}), so it was not kept; this attempt avoids ${them}.`
        : `**Repair attempt ${facts.attempt}.** SonarQube found ${plural(facts.repairOf.length, "new issue")} in the previous attempt (${found}); this attempt fixes ${them} too.`,
      "",
    );
  }
  lines.push(
    `**What changed.** Tirion edited ${files}, ${plural(change.lines, "line")} in all.${tirionNote(tirion.note)}`,
    "",
    `**What is proven.** The tests (\`${inspection.testCommand}\`) ${inspection.testsBefore === "passed" && inspection.testsAfter === "passed" ? "passed before and after the change" : `were ${inspection.testsBefore} before and ${inspection.testsAfter} after`}. Only allowed files changed, within the size limit.${inspection.analyzer ? ` SonarSource's rules, run on this machine (${inspection.analyzer.replace(/\.$/, "")}).` : ""}`,
    "",
    "**What is not proven yet.** SonarQube's quality gate on this pull request decides whether it is ready. Night Shift never merges; a person does.",
  );
  return lines.join("\n");
}

export function writeMorningOffline(facts: MorningFacts): string {
  const parts: string[] = [];
  const bumps = facts.wentWrong.length;
  parts.push(`${bumps === 0 ? "A quiet night" : `A night with ${plural(bumps, "bump")}`}, ${facts.hours}.`);
  if (bumps > 0) {
    const first = facts.wentWrong.slice(0, 3).map((line) => line.replace(/\.$/, ""));
    parts.push(`First, what went wrong: ${first.join("; ")}${bumps > 3 ? `; and ${bumps - 3} more in the report` : ""}.`);
  }
  const shipped = facts.shipped === 0 ? "No fix passed SonarQube's gate" : `${plural(facts.shipped, "fix", "fixes")} passed SonarQube's gate and wait for your review`;
  parts.push(`${shipped}${facts.awaitingGate ? `; ${facts.awaitingGate} still wait for SonarQube to analyze them` : ""}.`);
  if (facts.lineDownMinutes) {
    parts.push(
      `The line to SonarQube and GitHub was down for ${plural(facts.lineDownMinutes, "minute")}; the crew kept working on this machine${facts.held ? ` and holds ${plural(facts.held, "finished fix", "finished fixes")} until it is back` : ""}.`,
    );
  } else if (facts.held) parts.push(`${plural(facts.held, "finished fix", "finished fixes")} ${facts.held === 1 ? "waits" : "wait"} on this machine to go out.`);
  if (facts.rejected) parts.push(`The Inspector stopped ${plural(facts.rejected, "fix", "fixes")} before anything was pushed.`);
  if (facts.benchedRules.length) parts.push(`The crew sat out ${facts.benchedRules.join(", ")}: its record on ${facts.benchedRules.length === 1 ? "that rule" : "those rules"} is too poor to try unattended.`);
  if (facts.plugsPulled) {
    const repeated = facts.finishedStepsRepeated === 0 ? "no finished step" : plural(facts.finishedStepsRepeated, "finished step");
    let afterPlug = "";
    if (facts.handedBack) afterPlug += ` (${plural(facts.handedBack, "finished step")} handed back ${facts.handedBack === 1 ? "its" : "their"} saved result instead)`;
    if (facts.inFlightReruns) afterPlug += `, and re-ran ${plural(facts.inFlightReruns, "step")} that ${facts.inFlightReruns === 1 ? "was" : "were"} cut off mid-way`;
    parts.push(`The plug was pulled ${plural(facts.plugsPulled, "time")}; the crew came back each time and repeated ${repeated}${afterPlug}.`);
  }
  parts.push(facts.needsYou ? `${plural(facts.needsYou, "thing needs", "things need")} you; the list is below.` : "Nothing needs you beyond the reviews.");
  return `${facts.simulated ? "Simulated night. " : ""}${parts.join(" ")}`;
}

/** Scribe's deterministic writer: an Omega model provider that turns facts into text with no network and no key. */
export function offlineScribe(): ModelProvider {
  return {
    id: OFFLINE_MODEL_ID,
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const facts = readFacts(request);
      if (!facts) return { content: "Scribe received no facts to write from." };
      return { content: facts.kind === "pr" ? writePrOffline(facts) : writeMorningOffline(facts) };
    },
  } as ModelProvider;
}

export interface ScribeModel {
  readonly provider: ModelProvider;
  readonly label: string;
  readonly fallbacks: () => number;
}

/**
 * The provider Scribe writes with. `offline` is the deterministic writer. `<vendor>:<model>` uses Omega's provider for
 * that model and falls back to the offline writer when a call fails, so a model outage never holds up a fix.
 */
export function scribeModel(spec: string, env: NodeJS.ProcessEnv, onFallback: (reason: string) => void = () => undefined): ScribeModel {
  const offline = offlineScribe();
  if (spec === "offline") return { provider: offline, label: "offline writer (no model)", fallbacks: () => 0 };
  let live: ModelProvider;
  try {
    live = createProviderFromModel(spec, { env: env as Record<string, string> });
  } catch (error) {
    onFallback(`${spec} is unavailable (${(error as Error).message}); using the offline writer`);
    return { provider: offline, label: `offline writer (${spec} unavailable)`, fallbacks: () => 0 };
  }
  let count = 0;
  const provider = {
    id: live.id,
    supports: live.supports,
    async generate(request: ModelRequest): Promise<ModelResponse> {
      try {
        return await live.generate(request);
      } catch (error) {
        count++;
        onFallback(`${spec} failed (${(error as Error).message.slice(0, 160)}); the offline writer wrote this one`);
        return offline.generate(request);
      }
    },
  } as ModelProvider;
  return { provider, label: spec, fallbacks: () => count };
}
