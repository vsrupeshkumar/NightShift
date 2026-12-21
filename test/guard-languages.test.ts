import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { identify, project, changedCaller, validateTarget } from "../src/guard/causal.ts";
import { checkDependencies, prepareLanguage } from "../src/guard/structural.ts";
import { guard } from "../src/guard/cli.ts";
import { init, checkpoint } from "../src/guard/guard.ts";
import { newKey } from "../src/vault/format.ts";
import { makeRepo, tempDir } from "./helpers.ts";

const examples = [
  ["py","quote","def quote():\n    cost = 100\n    tax = 5\n    return cost + tax\n"],
  ["java","Cart.quote","class Cart { int quote() { int cost = 100; int tax = 5; return cost + tax; } }"],
  ["cpp","quote","int quote() { int cost = 100; int tax = 5; return cost + tax; }"],
  ["c","quote","int quote(void) { int cost = 100; int tax = 5; return cost + tax; }"],
  ["go","quote","package cart\nfunc quote() int { cost := 100; tax := 5; return cost + tax }\n"],
  ["rs","quote","fn quote() -> i32 { let cost = 100; let tax = 5; cost + tax }"],
  ["ml","quote","let quote () = let cost = 100 in let tax = 5 in cost + tax\n"],
  ["cs","Cart.quote","class Cart { int quote() { int cost = 100; int tax = 5; return cost + tax; } }"],
  ["rb","quote","def quote\n  cost = 100\n  tax = 5\n  cost + tax\nend\n"],
  ["php","quote","<?php function quote() { $cost = 100; $tax = 5; return $cost + $tax; }"]
] as const;
for (const [ext, symbol, body] of examples) test(ext + " restores a statement, preserves its neighbor and stops on a changed consumer", async () => {
  const path = "shop." + ext;
  await prepareLanguage(path);
  const target = { path, symbol, statement: 1 };
  const comment = ext === "ml" ? "(* café 🚀 *)" : ext === "php" ? "" : ["py","rb"].includes(ext) ? "# café 🚀" : "// café 🚀";
  const src = (amount: number, tax: number, reader = "") =>
    Buffer.from((comment + "\n" + body.replace("100", String(amount)).replace("5", String(tax))
      .replace("+ ", "+ " + reader)).replaceAll("\n","\r\n"));
  const a = src(100,5), b = src(120,5);
  const change = identify(target,a,b)!;
  assert.ok(change.names.includes("cost"), JSON.stringify(change.names));
  assert.deepEqual(project(target,change,b,src(120,7),true),src(100,7));
  assert.throws(() => project(target,change,b,src(120,5,"1 + "),true), /depend/);
  assert.throws(() => project(target,change,b,src(130,5),true), /overlap/);
  const fn = { path,symbol };
  assert.deepEqual(project(fn,identify(fn,a,b)!,a,b,false),a);
});

test("unsupported syntax, invalid source, overloaded methods and duplicate local assignments stop", async () => {
  assert.throws(() => validateTarget({ path: "doc.txt", symbol: "quote" }));
  await prepareLanguage("shop.java");
  const source = Buffer.from("class A { int q(){return 0;} int q(int x){return x;} }");
  assert.throws(() => identify({ path:"shop.java", symbol:"A.q" }, source, source), /ambiguous/);
  await prepareLanguage("shop.py");
  const code = Buffer.from("def quote():\n x = 1\n x = 2\n");
  const t = { path:"shop.py",symbol:"quote",statement:1 };
  assert.throws(() => identify(t, code, Buffer.from("def (")), /invalid/);
  assert.throws(() => identify(t, code, Buffer.from(code.toString().replace("1","3"))), /ambiguous/);
});

test("alias references, removed consumers and reversed multi-hop binding chains stop projection", () => {
  const target = { path:"shop.py",symbol:"quote" };
  const a = Buffer.from("from shop import quote as total\nprint(total())");
  assert.ok(changedCaller(target, "report.py", a, Buffer.from(a.toString().replace("total()", "total(1)"))));
  assert.ok(changedCaller(target, "report.py", a, Buffer.alloc(0)));
  const chain = "from shop import quote as total\nsecond = total\nthird = second\n";
  assert.ok(changedCaller(target, "report.py", Buffer.from(chain), Buffer.from(chain + "print(third())")));
  assert.ok(!changedCaller(target, "report.py", Buffer.from(chain), Buffer.from(chain + "print(time())")));
  const rows = ["last","middle","cost"].map((name,i) => ({ reads: [name], writes: ["","last","middle"][i]!, line:i+1, text:name }));
  assert.throws(() => checkDependencies(rows,rows.slice(1),["cost"]),/removed/);
  assert.throws(() => checkDependencies(rows,[{...rows[0]!,text:"different"},...rows.slice(1)],["cost"]),/last/);
});

test("real CLI exports a reviewed Python selection from the encrypted catalog", async () => {
  const root = tempDir(), path = "shop.py", source = examples[0][2];
  const { dir: repo } = await makeRepo({ [path]:source });
  const key = join(root,"key.sgkey"), state = join(root,"state"), loc = { key,state };
  newKey(key);
  init({ repo, ...loc });
  checkpoint(loc,{begin:"Agent"});
  writeFileSync(join(repo,path),source.replace("100","120").replace("5","7"));
  checkpoint(loc,{end:"Agent"});
  const args = ["--key",key,"--state",state];
  await guard(["review",...args,"--skip","2","--path",path,"--symbol","quote","--statement","1","--request","py"]);
  const { listReviews } = await import("../src/guard/review.ts");
  const code = listReviews(loc)[0]!.code;
  await guard(["approve",...args,"--code",code,"--revision","1"]);
  const to = join(root,"delivered");
  assert.equal(await guard(["deliver",...args,"--code",code,"--revision","2","--to",to]),0);
  assert.equal(readFileSync(join(to,path),"utf8"),source.replace("5","7"));
});
