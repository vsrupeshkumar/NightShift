/**
 * A scripted stand-in for Tirion, for the keyless demo and the tests. It takes the same headless flags Night Shift passes
 * to Tirion, reads the brief from stdin, and applies a canned edit for the rules in the example project. It is not an AI
 * and not Tirion: two of its edits are deliberately flawed, so the demo can show the Inspector rejecting a change that
 * breaks a test and SonarQube sending a fix back for repair. It carries out only the Night Orders it has a script for.
 *
 * Exit codes follow Tirion's: 0 done, 1 stopped short, 2 malformed command.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";

interface BriefMeta {
  readonly issueKey: string;
  readonly rule: string;
  readonly path: string;
  readonly line: number | null;
  readonly attempt: number;
  readonly repairOf: readonly { rule: string; path: string; line: number | null; message: string }[];
  /** A Night Order's words, when the brief is for one. */
  readonly order?: string;
}

interface Change {
  readonly text: string;
  readonly summary: string;
}

type Edit = (source: string, meta: BriefMeta) => Change | null;

/** The line's indentation: the spaces and tabs before its first character. */
const indentOf = (line: string): string => line.slice(0, line.length - line.trimStart().length);

/** Removes the unused declaration on the issue's line. */
const removeUnusedDeclaration: Edit = (source, meta) => {
  if (!meta.line) return null;
  const lines = source.split("\n");
  const match = /^(?:const|let|var) ([A-Za-z_$][\w$]*) = [^;]*;$/.exec((lines[meta.line - 1] ?? "").trim());
  if (!match) return null;
  lines.splice(meta.line - 1, 1);
  return { text: lines.join("\n"), summary: `Removed the unused \`${match[1]}\` declaration in ${meta.path}. Nothing read it, so behaviour is unchanged.` };
};

/** Drops a dead initial value that is overwritten before it is read. */
const dropDeadStore: Edit = (source, meta) => {
  if (!meta.line) return null;
  const lines = source.split("\n");
  const target = lines[meta.line - 1] ?? "";
  const match = /^let ([A-Za-z_$][\w$]*) = [^;]+;$/.exec(target.trim());
  if (!match) return null;
  lines[meta.line - 1] = `${indentOf(target)}let ${match[1]};`;
  return { text: lines.join("\n"), summary: `Dropped the dead initial value of \`${match[1]}\` in ${meta.path}; it was overwritten before any read.` };
};

/** Returns the condition instead of branching to `return true` / `return false`. */
const returnCondition: Edit = (source, meta) => {
  const lines = source.split("\n");
  const at = lines.findIndex((line, i) => {
    const head = line.trim();
    const body = lines.slice(i + 1, i + 5).map((next) => next.trim());
    return head.startsWith("if (") && head.endsWith(") {") && body.join("\n") === "return true;\n} else {\nreturn false;\n}";
  });
  const head = lines[at];
  if (head === undefined) return null;
  lines.splice(at, 5, `${indentOf(head)}return ${head.trim().slice("if (".length, -") {".length)};`);
  return {
    text: lines.join("\n"),
    summary: `Returned the condition directly instead of an if-else that returns true or false, in ${meta.path}. Same result for every input.`,
  };
};

/** `return flag ? (value > limit ? a : b) : value > limit ? c : d;`: the patient's nested ternary. */
const NESTED_TERNARY = /^return (\w+) \? \((\w+) > (\d+) \? (\d+) : (\d+)\) : \2 > \3 \? (\d+) : (\d+);$/;

/**
 * Attempt 1 untangles the nested ternary, but declares its helper with `var`, which SonarQube flags. Asked to repair
 * that, it switches the declaration to `const` and keeps the rest of the fix.
 */
const untangleTernary: Edit = (source, meta) => {
  const lines = source.split("\n");
  if (meta.repairOf.some((found) => found.rule.endsWith(":S3504"))) {
    const at = lines.findIndex((line) => line.trimStart().startsWith("var "));
    const line = lines[at];
    const name = line === undefined ? undefined : /^var ([A-Za-z_$][\w$]*)/.exec(line.trimStart())?.[1];
    if (line === undefined || !name) return null;
    lines[at] = line.replace("var ", "const ");
    return {
      text: lines.join("\n"),
      summary: `Declared \`${name}\` with const instead of var, as SonarQube asked; the nested ternary stays untangled.`,
    };
  }
  const at = lines.findIndex((line) => NESTED_TERNARY.test(line.trim()));
  const line = lines[at];
  const match = line === undefined ? null : NESTED_TERNARY.exec(line.trim());
  if (line === undefined || !match) return null;
  const [, flag, value, limit, a, b, c, d] = match;
  const indent = indentOf(line);
  lines.splice(
    at,
    1,
    `${indent}var heavy = ${value} > ${limit};`,
    `${indent}if (${flag}) {`,
    `${indent}  return heavy ? ${a} : ${b};`,
    `${indent}}`,
    `${indent}return heavy ? ${c} : ${d};`,
  );
  return {
    text: lines.join("\n"),
    summary: `Replaced the nested ternary in ${meta.path} with an if statement and a named \`heavy\` flag; all four cases return the same cost.`,
  };
};

/** The naive fix: rethrow instead of swallowing. It changes behaviour, which the tests catch. */
const rethrow: Edit = (source, meta) => {
  const pattern = /catch \((\w+)\) \{\n(\s*)\}/;
  const match = pattern.exec(source);
  if (!match) return null;
  return {
    text: source.replace(pattern, `catch (${match[1]}) {\n${match[2]}  throw ${match[1]};\n${match[2]}}`),
    summary: `The catch block in ${meta.path} now rethrows the error instead of swallowing it, so failures are no longer hidden.`,
  };
};

/** The demo's Night Order: pin down how summarize() reports a refund, before anyone refactors it. */
const addRefundTest: Edit = (source, meta) => {
  if (!source.includes("summarize(") || source.includes("without listing it")) return null;
  const test = [
    'test("summarize counts a refund without listing it when includeRefunds is not set", () => {',
    '  const result = summarize([{ id: 5, status: "refunded" }]);',
    "  assert.deepEqual(result.lines, []);",
    "  assert.equal(result.refunds, 1);",
    "});",
  ];
  return {
    text: `${source.trimEnd()}\n\n${test.join("\n")}\n`,
    summary: `Added a test to ${meta.path} that pins down how summarize() reports a refund when includeRefunds is not set: counted, not listed. No code under test changed.`,
  };
};

/** The orders the stand-in has a script for, by a word in the order. Any other order stops it short: it cannot read. */
const ORDERS: readonly { readonly word: RegExp; readonly edit: Edit }[] = [{ word: /\brefunds?\b/i, edit: addRefundTest }];

const carryOutOrder: Edit = (source, meta) => ORDERS.find((o) => o.word.test(meta.order ?? ""))?.edit(source, meta) ?? null;

/** The scripted edits by rule number, so `javascript:S3358` and `typescript:S3358` get the same one. */
const EDITS: Record<string, Edit> = {
  order: carryOutOrder,
  S1481: removeUnusedDeclaration,
  S1854: dropDeadStore,
  S1126: returnCondition,
  S3358: untangleTernary,
  S2486: rethrow,
};

export function parseBrief(brief: string): BriefMeta | null {
  const match = /<!-- nightshift-brief (\{.*?\}) -->/.exec(brief);
  if (!match?.[1]) return null;
  try {
    return JSON.parse(match[1]) as BriefMeta;
  } catch {
    return null;
  }
}

/** Applies the canned edit for the brief's rule to the file inside the workspace. */
export function applyBrief(workspace: string, meta: BriefMeta): Change | { error: string } {
  const id = meta.rule.slice(meta.rule.indexOf(":") + 1);
  const edit = Object.hasOwn(EDITS, id) ? EDITS[id] : undefined;
  if (!edit) return { error: `The stand-in has no scripted fix for ${meta.rule}.` };
  if (meta.order !== undefined && !ORDERS.some((o) => o.word.test(meta.order ?? ""))) {
    return { error: "The stand-in has no script for this order. It is not an AI; real Tirion reads the order and carries it out." };
  }
  const file = resolve(workspace, meta.path);
  const inside = relative(workspace, file);
  if (inside.startsWith("..") || isAbsolute(inside)) return { error: `${meta.path} is outside the workspace.` };
  if (!existsSync(file)) return { error: `${meta.path} does not exist in the workspace.` };
  const change = edit(readFileSync(file, "utf8"), meta);
  if (!change) return { error: `The code in ${meta.path} does not look like what the brief describes; leaving it as it is.` };
  writeFileSync(file, change.text);
  return change;
}

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function main(argv: string[]): Promise<number> {
  let values: Record<string, string | boolean | undefined>;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        prompt: { type: "string" },
        cd: { type: "string" },
        access: { type: "string" },
        "prompt-permission-mode": { type: "string" },
        format: { type: "string" },
        timeout: { type: "string" },
        output: { type: "string", short: "o" },
        "delay-ms": { type: "string" },
        version: { type: "boolean" },
      },
    }));
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    return 2;
  }
  if (values.version) {
    process.stdout.write("tirion-standin 1.0.0 (Night Shift's scripted demo stand-in; not Tirion)\n");
    return 0;
  }
  if (positionals[0] === "vortex") {
    process.stdout.write("Vortex: not connected. This is the demo stand-in; real Tirion connects to SonarQube here.\n");
    return 1;
  }
  const workspace = resolve(String(values.cd ?? process.cwd()));
  const meta = parseBrief(await readStdin());
  const finish = (outcome: string, text: string, code: number): number => {
    if (typeof values.output === "string") writeFileSync(values.output, `${text}\n`);
    const result = { final_text: text, outcome, session_id: `standin-${process.pid}`, usage: { input_tokens: 0, output_tokens: 0, simulated: true } };
    process.stdout.write(`${values.format === "result-json" ? JSON.stringify(result) : text}\n`);
    return code;
  };
  if (!meta) return finish("malformed", "No Night Shift brief arrived on stdin.", 2);
  const delay = Number(values["delay-ms"] ?? 0) || 0;
  process.stderr.write(`[stand-in] Reading ${meta.path} for ${meta.rule} (attempt ${meta.attempt}).\n`);
  await sleep(delay / 2);
  process.stderr.write(`[stand-in] Editing ${join(workspace, meta.path)}.\n`);
  await sleep(delay / 2);
  const change = applyBrief(workspace, meta);
  if ("error" in change) return finish("stopped_short", change.error, 1);
  return finish("completed", change.summary, 0);
}

const invoked = process.argv[1] ? resolve(process.argv[1]) : "";
if (invoked.endsWith("tirion-standin.ts")) {
  process.exitCode = await main(process.argv.slice(2));
}
