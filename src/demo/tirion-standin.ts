/**
 * A scripted stand-in for Tirion, for the keyless demo and the tests. It takes the same headless flags Night Shift passes
 * to Tirion, reads the brief from stdin, and applies a canned edit for the rules in the example project. It is not an AI
 * and not Tirion: two of its edits are deliberately flawed, so the demo can show the Inspector rejecting a change that
 * breaks a test and SonarQube sending a fix back for repair.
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
}

interface Change {
  readonly text: string;
  readonly summary: string;
}

type Edit = (source: string, meta: BriefMeta) => Change | null;

/** Removes the unused declaration on the issue's line. */
const removeUnusedDeclaration: Edit = (source, meta) => {
  if (!meta.line) return null;
  const lines = source.split("\n");
  const target = lines[meta.line - 1] ?? "";
  const match = /^\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*[^;]*;\s*$/.exec(target);
  if (!match) return null;
  lines.splice(meta.line - 1, 1);
  return { text: lines.join("\n"), summary: `Removed the unused \`${match[1]}\` declaration in ${meta.path}. Nothing read it, so behaviour is unchanged.` };
};

/** Drops a dead initial value that is overwritten before it is read. */
const dropDeadStore: Edit = (source, meta) => {
  if (!meta.line) return null;
  const lines = source.split("\n");
  const target = lines[meta.line - 1] ?? "";
  const match = /^(\s*)let\s+([A-Za-z_$][\w$]*)\s*=\s*[^;]+;\s*$/.exec(target);
  if (!match) return null;
  lines[meta.line - 1] = `${match[1]}let ${match[2]};`;
  return { text: lines.join("\n"), summary: `Dropped the dead initial value of \`${match[2]}\` in ${meta.path}; it was overwritten before any read.` };
};

/** Returns the condition instead of branching to `return true` / `return false`. */
const returnCondition: Edit = (source, meta) => {
  const pattern = /^(\s*)if \((.+)\) \{\n\s*return true;\n\s*\} else \{\n\s*return false;\n\s*\}$/m;
  const match = pattern.exec(source);
  if (!match) return null;
  return {
    text: source.replace(pattern, `${match[1]}return ${match[2]};`),
    summary: `Returned the condition directly instead of an if-else that returns true or false, in ${meta.path}. Same result for every input.`,
  };
};

/**
 * Attempt 1 untangles the nested ternary, but declares its helper with `var`, which SonarQube flags. Asked to repair
 * that, it switches the declaration to `const` and keeps the rest of the fix.
 */
const untangleTernary: Edit = (source, meta) => {
  if (meta.repairOf.some((found) => found.rule.endsWith(":S3504"))) {
    const pattern = /^(\s*)var\s+([A-Za-z_$][\w$]*)/m;
    const match = pattern.exec(source);
    if (!match) return null;
    return {
      text: source.replace(pattern, `${match[1]}const ${match[2]}`),
      summary: `Declared \`${match[2]}\` with const instead of var, as SonarQube asked; the nested ternary stays untangled.`,
    };
  }
  const pattern = /^(\s*)return (\w+) \? \((\w+) > (\d+) \? (\d+) : (\d+)\) : \3 > \4 \? (\d+) : (\d+);$/m;
  const match = pattern.exec(source);
  if (!match) return null;
  const [, indent = "", flag, value, limit, a, b, c, d] = match;
  const body = [
    `${indent}var heavy = ${value} > ${limit};`,
    `${indent}if (${flag}) {`,
    `${indent}  return heavy ? ${a} : ${b};`,
    `${indent}}`,
    `${indent}return heavy ? ${c} : ${d};`,
  ].join("\n");
  return {
    text: source.replace(pattern, body),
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

const EDITS: Record<string, Edit> = {
  "javascript:S1481": removeUnusedDeclaration,
  "javascript:S1854": dropDeadStore,
  "javascript:S1126": returnCondition,
  "javascript:S3358": untangleTernary,
  "javascript:S2486": rethrow,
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
  const edit = EDITS[meta.rule];
  if (!edit) return { error: `The stand-in has no scripted fix for ${meta.rule}.` };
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
