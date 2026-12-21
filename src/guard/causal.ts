import { createRequire } from "node:module";
import type ts from "typescript";
import { safePath } from "../recovery/git.ts";

const load = createRequire(import.meta.url);
export type Target = { path: string; symbol: string; statement?: number };
type Unit = { node: ts.Node; body: ts.Block; name: string };
type Change = { key: string; before: string; after: string; names: string[]; line: number };
const supported = /\.[cm]?[jt]sx?$/i;

export function validateTarget(t: Target) {
  if (safePath(t.path) !== t.path || !supported.test(t.path) ||
      !/^[a-zA-Z_$][\w$]*(?:\.[a-zA-Z_$][\w$]*)?$/.test(t.symbol) ||
      (t.statement !== undefined && (!Number.isSafeInteger(t.statement) || t.statement < 1))) {
    throw new Error("Choose a JS/TS path, function or Class.method and optional positive statement number.");
  }
}

function parse(path: string, data: Buffer) {
  if (data.length > 1024 * 1024 || data.includes(0) || !Buffer.from(data.toString()).equals(data)) {
    throw new Error("Expected UTF-8 source up to 1 MiB.");
  }
  const api: typeof ts = load("typescript");
  const file = api.createSourceFile(path, data.toString(), api.ScriptTarget.Latest, true);
  if ((file as ts.SourceFile & { parseDiagnostics: ts.Diagnostic[] }).parseDiagnostics.length) {
    throw new Error("Cannot project syntactically invalid source.");
  }
  const units: Unit[] = [];
  for (const node of file.statements) {
    if (api.isFunctionDeclaration(node) && node.name && node.body) units.push({ node, name: node.name.text, body: node.body });
    if (api.isClassDeclaration(node) && node.name) {
      for (const method of node.members) if (api.isMethodDeclaration(method) && method.body && api.isIdentifier(method.name)) {
        units.push({ node: method, name: node.name.text + "." + method.name.text, body: method.body });
      }
    }
    if (api.isVariableStatement(node) && node.declarationList.declarations.length === 1) {
      const decl = node.declarationList.declarations[0]!, fn = decl.initializer;
      if (fn && api.isIdentifier(decl.name) && (api.isArrowFunction(fn) || api.isFunctionExpression(fn)) && api.isBlock(fn.body)) {
        units.push({ node, name: decl.name.text, body: fn.body });
      }
    }
  }
  function unit(name: string) {
    const matches = units.filter(u => u.name === name);
    if (matches.length !== 1) throw new Error("Function missing, renamed or ambiguous.");
    return matches[0]!;
  }
  function identifiers(n: ts.Node) {
    const names = new Set<string>();
    function walk(child: ts.Node) {
      if (api.isIdentifier(child)) names.add(child.text);
      api.forEachChild(child, walk);
    }
    walk(n);
    return names;
  }
  function binding(n: ts.Statement) {
    if (api.isVariableStatement(n) && n.declarationList.declarations.length === 1) {
      const name = n.declarationList.declarations[0]!.name;
      if (api.isIdentifier(name)) return name.text;
    }
    if (api.isExpressionStatement(n) && api.isBinaryExpression(n.expression) &&
        api.isIdentifier(n.expression.left) && n.expression.operatorToken.kind >= api.SyntaxKind.FirstAssignment && n.expression.operatorToken.kind <= api.SyntaxKind.LastAssignment) return n.expression.left.text;
    return null;
  }
  function key(n: ts.Statement) {
    const name = binding(n);
    return n.kind + "/" + (name ?? "");
  }
  function select(u: Unit, id: string) {
    const nodes = u.body.statements.filter(s => key(s) === id);
    if (nodes.length !== 1) throw new Error("Statement missing or ambiguous. Select the enclosing function.");
    return nodes[0]!;
  }
  return { file, unit, identifiers, key, select, binding, api };
}

// Restrict byte replacement to the selected AST range. Trivia and all other edits remain intact.
export function identify(target: Target, before: Buffer, after: Buffer): Change | null {
  validateTarget(target);
  const a = parse(target.path, before), b = parse(target.path, after);
  const left = a.unit(target.symbol), right = b.unit(target.symbol);
  if (left.node.getText() === right.node.getText()) return null;
  let key = "", old = left.node, next = right.node;
  const names = [target.symbol.split(".").at(-1)!];
  if (target.statement !== undefined) {
    const node = right.body.statements[target.statement - 1];
    if (!node) throw new Error("Statement outside the selected function.");
    key = b.key(node);
    next = b.select(right, key);
    old = a.select(left, key);
    const name = b.binding(node);
    if (name) names.push(name);
  }
  if (old.getText() === next.getText()) return null;
  return { key, before: old.getText(), after: next.getText(), names,
    line: b.file.getLineAndCharacterOfPosition(next.getStart()).line + 1 };
}

// Propagate possible data dependencies through unchanged local bindings. Stop on changed readers.
export function project(target: Target, change: Change, prior: Buffer, next: Buffer, later: boolean) {
  const b = parse(target.path, next), unit = b.unit(target.symbol);
  const selected = change.key ? b.select(unit, change.key) : unit.node;
  if (selected.getText() !== change.after) throw new Error("A later edit overlaps the selected syntax.");
  if (later) {
    const a = parse(target.path, prior), old = a.unit(target.symbol);
    if (change.key && b.file.text.slice(unit.node.getStart(), unit.body.getStart()) !== a.file.text.slice(old.node.getStart(), old.body.getStart())) {
      throw new Error("The function signature changed after this edit.");
    }
    const names = new Set(change.names);
    const rows = unit.body.statements.map(node => ({ node, reads: b.identifiers(node), writes: b.binding(node) }));
    for (const row of rows) {
      if (row.writes && [...row.reads].some(n => names.has(n))) names.add(row.writes);
    }
    const surviving = new Map<string, number>();
    for (const node of old.body.statements) surviving.set(node.getText(), (surviving.get(node.getText()) ?? 0) + 1);
    for (const { node, reads } of rows) {
      const text = node.getText(), count = surviving.get(text) ?? 0;
      if (count) { surviving.set(text, count - 1); continue; }
      const dep = [...reads].find(n => names.has(n));
      if (dep) throw new Error("Changed statement may depend on " + dep + " at line " +
        (b.file.getLineAndCharacterOfPosition(node.getStart()).line + 1) + ".");
    }
    const outside = (src: typeof a, u: Unit) => src.file.statements.filter(s => !(s.pos <= u.node.pos && s.end >= u.node.end));
    const existing = new Set(outside(a, old).map(n => n.getText()));
    for (const s of outside(b, unit)) if (!existing.has(s.getText()) && b.identifiers(s).has(change.names[0]!)) {
      throw new Error("Changed code references the selected function.");
    }
  }
  const bytes = Buffer.from(b.file.text.slice(0, selected.getStart()) + change.before + b.file.text.slice(selected.end));
  const check = parse(target.path, bytes), result = check.unit(target.symbol);
  if ((change.key ? check.select(result, change.key) : result.node).getText() !== change.before) {
    throw new Error("Reparsed range differs from the original syntax.");
  }
  return bytes;
}

export function changedCaller(target: Target, path: string, before: Buffer | undefined, after: Buffer) {
  if (!supported.test(path)) return false;
  const name = target.symbol.split(".").at(-1)!;
  const b = parse(path, after);
  const old = new Set(before && parse(path, before).file.statements.map(n => n.getText()));
  return b.file.statements.some(n => !old.has(n.getText()) && b.identifiers(n).has(name));
}
