// Input: extracted release directories, never a working checkout. No upstream code is executed.
import assert from "node:assert/strict";
import { cpSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { init, checkpoint } from "../src/guard/guard.ts";
import { rollback } from "../src/guard/replay.ts";
import { prepareLanguage } from "../src/guard/structural.ts";
import { identify, project } from "../src/guard/causal.ts";
import { git, inventory, scratch } from "../src/recovery/git.ts";
import { newKey } from "../src/vault/format.ts";

const cases = [
  ["django","5.2","django/utils/text.py","normalize_newlines",2,'re_newlines.sub("\\n", str(text))','re_newlines.sub("!", str(text))'],
  ["spring-framework","v6.2.1","spring-core/src/main/java/org/springframework/util/StringUtils.java","StringUtils.isEmpty",1,
    'return (str == null || "".equals(str));','return false;'],
  ["prometheus","v2.55.1","model/labels/labels.go","Labels.Less",1,"return ls[i].Name < ls[j].Name","return ls[i].Name > ls[j].Name"],
  ["ripgrep","14.1.1","crates/cli/src/escape.rs","escape",1,"bytes.escape_bytes().to_string()","String::new()"],
  ["ocaml","5.3.0","stdlib/list.ml","length",1,"let length l = length_aux 0 l","let length l = length_aux 1 l"],
  ["fmt","11.1.4","test/static-export-test/library.cc","foo",1,"4242","1000"],
] as const;
// A later agent adds independent executable code to the very same source file.
const additions = {
  django: "\n\ndef stillgone_probe():\n    return 17\n",
  "spring-framework": "\nfinal class StillGoneProbe { static int value() { return 17; } }\n",
  prometheus: "\nfunc stillGoneProbe() int { return 17 }\n",
  ripgrep: "\nfn stillgone_probe() -> i32 { 17 }\n",
  ocaml: "\nlet stillgone_probe () = 17\n",
  fmt: "\nint stillgone_probe() { return 17; }\n",
};
const [folder, filter] = process.argv.slice(2);
if (!folder || (filter && !cases.some(c => c[0] === filter))) throw new Error("Provide release folder and optional project name.");
for (const [name, version, path, symbol, statement, original, mutation] of cases) {
  if (filter && filter !== name) continue;
  const input = resolve(folder, name), target = { path, symbol, statement };
  await prepareLanguage(path);
  const before = readFileSync(join(input,path));
  const after = Buffer.from(before.toString().replace(original, mutation));
  assert.ok(!before.equals(after), "Unexpected release content in " + path);
  const change = identify(target, before, after);
  assert.ok(change);
  assert.deepEqual(project(target, change, before, after, false), before);
  const start = performance.now();
  scratch(root => {
    const repo = join(root,"snapshot"), key = join(root,"key.sgkey"), state = join(root,"archive");
    let links = 0;
    cpSync(input, repo, { recursive: true, filter: p => {
      if (basename(p) === ".git") return false;
      if (lstatSync(p).isSymbolicLink()) { links++; return false; }
      return true;
    } });
    git(repo, ["init","-q","-b","main","--template="]);
    git(repo, ["add","-f","."]);
    git(repo, ["-c","user.name=StillGone","-c","user.email=drill@example.invalid","commit","-qm","Release snapshot"]);
    const files = inventory(repo,"head").length;
    newKey(key);
    const loc = { state, key, repo };
    init(loc);
    checkpoint(loc,{ begin: "Editor" });
    writeFileSync(join(repo,path), after);
    checkpoint(loc,{ end: "Editor" });
    checkpoint(loc,{ begin: "Reviewer" });
    const addition = Buffer.from(additions[name]);
    const later = Buffer.concat([after, addition]);
    writeFileSync(join(repo,path), later);
    checkpoint(loc,{ end: "Reviewer" });
    const to = join(root,"candidate");
    const proof = rollback(loc,{ skip: [2], target, to });
    assert.equal(proof.status,"verified",JSON.stringify(proof.conflicts));
    assert.deepEqual(readFileSync(join(to,path)), Buffer.concat([before,addition]));
    assert.deepEqual(readFileSync(join(repo,path)), later);
    assert.equal(proof.result?.files,files);
    console.log(JSON.stringify({ name, version, path, symbol, statement, files, linksSkipped: links,
      ms: Math.round(performance.now()-start), status: proof.status, exact: true }));
  });
}
