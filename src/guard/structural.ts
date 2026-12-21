// Only packaged grammars. Never load executable code or parser configuration from the checkout.
import { createRequire } from "node:module";
import { extname } from "node:path";
import type { Node, Parser } from "web-tree-sitter";
import type { Target, Change } from "./causal.ts";

const grammars = new Map([
  ["python", ["py","pyw","pyi"]], ["java", ["java"]], ["cpp", ["cpp","cc","cxx","hpp","hxx","hh","h"]],
  ["c", ["c"]], ["go", ["go"]], ["rust", ["rs"]], ["ocaml", ["ml"]], ["c_sharp", ["cs"]],
  ["ruby", ["rb"]], ["php", ["php"]]
]);
const parsers = new Map<string, Parser>();
const pending = new Map<string, Promise<void>>();
export function grammar(path: string) {
  const suffix = extname(path).slice(1);
  if (suffix === "C") return "cpp";
  for (const [name, extensions] of grammars) if (extensions.includes(suffix.toLowerCase())) return name;
}
let initialized: Promise<void> | undefined;
export async function prepareLanguage(path: string) {
  const name = grammar(path);
  if (!name || parsers.has(name)) return;
  if (!pending.has(name)) pending.set(name, (async () => {
    const { Parser, Language } = await import("web-tree-sitter");
    await (initialized ??= Parser.init());
    const file = createRequire(import.meta.url).resolve("tree-sitter-wasms/out/tree-sitter-" + name + ".wasm");
    const lang = await Language.load(file);
    const parser = new Parser();
    parser.setLanguage(lang);
    parsers.set(name, parser);
  })());
  try { await pending.get(name); } finally { pending.delete(name); }
}

const identifiers = ["identifier","field_identifier","property_identifier","value_name","value_pattern","variable_name","name"];
const functions = ["function_definition","function_declaration","method_declaration","function_item","method","singleton_method","let_binding"];
const classes = ["class_definition","class_declaration","struct_specifier","class_specifier","impl_item","class","struct_declaration"];
const field = (n: Node, key: string) => n.childForFieldName(key);
const children = (n: Node) => n.namedChildren.filter((x): x is Node => !!x && !x.isExtra && !x.type.includes("comment"));
function declarator(n: Node): Node {
  let current = n;
  for (let i = 0; i < 16; i++) {
    const inner = field(current, "declarator") ?? field(current, "name");
    if (!inner) return current;
    current = inner;
  }
  throw new Error("Nested declarator is ambiguous.");
}
function matches(n: Node, symbol: string) {
  if (n.type === "let_binding" && (!children(n).some(c => c.type === "parameter") &&
      field(n, "body")?.type !== "function_expression")) return false;
  const name = (field(n,"name") ?? field(n,"pattern") ?? declarator(n)).text.replaceAll("::",".");
  if (name.split(".").at(-1) !== symbol.split(".").at(-1)) return false;
  if (!symbol.includes(".") || name === symbol) return true;
  const owner = symbol.split(".")[0]!;
  const receiver = field(n,"receiver");
  if (receiver) return receiver.descendantsOfType("type_identifier").some(r => r?.text === owner);
  for (let scope = n.parent; scope; scope = scope.parent) if (classes.includes(scope.type)) {
    return (field(scope, "name") ?? field(scope, "type"))?.text === owner;
  }
  return false;
}
function statements(body: Node, language: string) {
  if (language !== "ocaml") return children(body);
  const result: Node[] = [];
  let cursor = body;
  while (cursor.type === "let_expression") {
    const items = children(cursor);
    if (items.length !== 2 || items[0]!.type !== "value_definition") throw new Error("Ambiguous local let binding.");
    result.push(items[0]!);
    cursor = items[1]!;
  }
  return [...result, ...(cursor.type === "sequence_expression" ? children(cursor) : [cursor])];
}
function binding(node: Node) {
  let n = node;
  for (let i = 0; i < 6; i++) {
    if (n.type === "variable_declaration") {
      const decls = children(n).filter(child => child.type === "variable_declarator");
      if (decls.length === 1) { n = decls[0]!; continue; }
    }
    const value = field(n, "left") ?? field(n, "pattern") ?? field(n, "declarator") ??
      (n.type === "variable_declarator" ? (field(n, "name") ?? children(n)[0]) : null);
    if (value) {
      const text = declarator(value).text;
      if (/^\$?[\p{L}_][\p{L}\p{N}_']*$/u.test(text)) return text.replace(/^\$/, "");
      break;
    }
    const nested = children(n);
    if (nested.length !== 1) break;
    n = nested[0]!;
  }
  return "";
}
export type Row = { text: string; reads: string[]; writes: string; line: number };
function span(n: Node) {
  return { text: n.text, start: n.startIndex, end: n.endIndex, line: n.startPosition.row + 1 };
}
function inspect(target: Target, bytes: Buffer) {
  const language = grammar(target.path)!, parser = parsers.get(language);
  if (!parser) throw new Error("Load the selected grammar before synchronous replay.");
  const source = bytes.toString();
  if (bytes.length > 1048576 || bytes.includes(0) || !Buffer.from(source).equals(bytes)) throw new Error("Expected UTF-8 source up to 1 MiB.");
  parser.reset();
  const deadline = performance.now() + 2500;
  const tree = parser.parse(source, undefined, { progressCallback: () => performance.now() > deadline });
  if (!tree) throw new Error("Parser budget exceeded.");
  try {
    if (tree.rootNode.hasError) throw new Error("Unsupported or invalid source syntax.");
    const matchesHere = tree.rootNode.descendantsOfType(functions).filter((n): n is Node => !!n && matches(n, target.symbol));
    if (matchesHere.length !== 1) throw new Error("Function missing, overloaded or ambiguous.");
    const fn = matchesHere[0]!, body = field(fn,"body");
    if (!body) throw new Error("Expected a function body.");
    const rows = statements(body, language).map(node => {
      const writes = binding(node);
      const reads = node.descendantsOfType(identifiers).flatMap(x => x ? [x.text.replace(/^\$/, "")] : []);
      return { ...span(node), reads, writes, key: node.type + "/" + writes };
    });
    const outside = source.slice(0,fn.startIndex) + "\n" + source.slice(fn.endIndex);
    return { source, outside, fn: span(fn), rows, header: source.slice(fn.startIndex,body.startIndex) };
  } finally { tree.delete(); }
}
function pick(unit: ReturnType<typeof inspect>, key: string) {
  if (!key) return unit.fn;
  const rows = unit.rows.filter(r => r.key === key);
  if (rows.length !== 1) throw new Error("Statement missing or ambiguous. Select the enclosing function.");
  return rows[0]!;
}
export function identifySyntax(target: Target, before: Buffer, after: Buffer): Change | null {
  const a = inspect(target, before), b = inspect(target, after);
  if (a.fn.text === b.fn.text) return null;
  const row = target.statement === undefined ? undefined : b.rows[target.statement - 1];
  if (target.statement !== undefined && !row) throw new Error("Statement outside the selected function.");
  const key = row?.key ?? "", left = pick(a,key), right = pick(b,key);
  if (left.text === right.text) return null;
  const names = [target.symbol.split(".").at(-1)!];
  if (row?.writes) names.push(row.writes);
  return { key, names, before: left.text, after: right.text, line: right.line };
}

// Graph closure covers chains of variable bindings, even when declarations are reordered.
export function checkDependencies(previous: Row[], next: Row[], seeds: string[]) {
  const names = new Set(seeds), edges = new Map<string, Set<string>>();
  for (const row of [...previous, ...next]) if (row.writes) for (const read of row.reads) {
    if (!edges.has(read)) edges.set(read, new Set());
    edges.get(read)!.add(row.writes);
  }
  for (const n of names) for (const to of edges.get(n) ?? []) names.add(to);
  const counts = new Map<string, number>();
  for (const row of previous) counts.set(row.text, (counts.get(row.text) ?? 0) + 1);
  for (const row of next) {
    const count = counts.get(row.text) ?? 0;
    if (count) { counts.set(row.text, count - 1); continue; }
    const dep = row.reads.find(read => names.has(read));
    if (dep) throw new Error("Changed statement may depend on " + dep + " at line " + row.line + ".");
  }
  for (const row of previous) if (counts.get(row.text) && row.reads.some(r => names.has(r))) {
    throw new Error("A dependent statement was removed or rewritten at line " + row.line + ".");
  }
}
export function references(name: string, before: string, after: string) {
  const names = new Set([name]);
  const tokens = (line: string): string[] => line.match(/[\p{L}_$][\p{L}\p{N}_$']*/gu) ?? [];
  const a = before.split("\n"), b = after.split("\n");
  const aliases = new Map<string,Set<string>>();
  function link(from: string, to: string) {
    if (!aliases.has(from)) aliases.set(from, new Set());
    aliases.get(from)!.add(to);
  }
  for (const line of [...a, ...b]) {
    const words = tokens(line);
    for (let i = 1; i + 1 < words.length; i++) {
      if (words[i] === "as") link(words[i-1]!, words[i+1]!);
    }
    const operator = /(?:^|[^=<>!])=(?!=|>)/.exec(line);
    if (operator) {
      const offset = operator.index + operator[0].length;
      const left = tokens(line.slice(0, offset)).at(-1);
      if (left) for (const right of tokens(line.slice(offset))) link(right, left);
    }
  }
  for (const n of names) for (const to of aliases.get(n) ?? []) names.add(to);
  const delta = new Map<string,number>();
  for (const line of a) delta.set(line, (delta.get(line) ?? 0) + 1);
  for (const line of b) delta.set(line, (delta.get(line) ?? 0) - 1);
  for (const [line,count] of delta) if (count && tokens(line).some(token => names.has(token))) return true;
  return false;
}
export function projectSyntax(target: Target, change: Change, prior: Buffer, next: Buffer, later: boolean) {
  const b = inspect(target, next), selected = pick(b, change.key);
  if (selected.text !== change.after) throw new Error("A later edit overlaps the selected syntax.");
  if (later) {
    const a = inspect(target, prior);
    if (a.header !== b.header) throw new Error("Function signature changed.");
    checkDependencies(a.rows, b.rows, change.names);
    if (references(change.names[0]!, a.outside, b.outside)) throw new Error("Changed code may use the selected function.");
  }
  const result = Buffer.from(b.source.slice(0, selected.start) + change.before + b.source.slice(selected.end));
  if (pick(inspect(target, result), change.key).text !== change.before) throw new Error("Reparsed syntax differs.");
  return result;
}
