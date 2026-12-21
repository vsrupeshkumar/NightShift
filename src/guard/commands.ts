import { prepareLanguage } from "./structural.ts";
import { readFileSync, statSync } from "node:fs";
import { parseArgs } from "node:util";
import { readCatalog, type Location } from "./catalog.ts";
import { rollback } from "./replay.ts";
import { trials } from "./trials.ts";
import { configure, resilience } from "./guard.ts";
import { options, type Preference } from "./options.ts";
import { pack, restorePack, syncPack } from "./pack.ts";
import { deliver, editReviews, listReviews, openReview, reconcile } from "./review.ts";

export const commands = {
  slice: ["id","path","symbol","statement","through","to","test"],
  trials: ["id","path","symbol","statement","through","test"],
  resilience: ["id"], sync: ["to"],
  inbox: [], policy: ["agent","strategy","capacity","interval","adaptive"],
  compare: ["skip","through","keep","budget","prefer","percent"],
  review: ["skip","through","keep","request","path","symbol","statement"],
  reviews: ["code","watched","offset","count"],
  edit: ["actions"],
  approve: ["code","revision","minutes"],
  deliver: ["code","revision","to","test"],
  reconcile: ["code","revision"],
  report: ["agent","through","after","top"],
  pack: ["to"],
  unpack: ["to","id"],
};

function required(value: string | undefined, flag: string) {
  if (!value) throw new Error("Provide --" + flag);
  return value;
}

export async function reviewCommand(cmd: keyof typeof commands, args: string[], program: string[]) {
  const str = { type: "string" } as const, list = { ...str, multiple: true } as const, bool = { type: "boolean" } as const;
  const { values: v } = parseArgs({ args, options: {
    adaptive: bool, path: str, symbol: str, statement: str, strategy: str, capacity: str, interval: str, state: str, key: str, skip: list, keep: list, through: str, budget: str, prefer: str, percent: str, request: str,
    code: str, revision: str, minutes: str, watched: bool, offset: str, count: str, actions: str, test: bool,
    agent: str, after: str, top: str, to: str, id: str,
  } });
  if (Object.keys(v).some(k => !["state","key",...commands[cmd]].includes(k)) ||
      !!v.test !== !!program.length || (v.test && !program[0]) || (v.percent !== undefined && v.prefer !== undefined)) {
    throw new Error("Unexpected options for " + cmd);
  }
  const loc: Location = { state: required(v.state ?? process.env.STILLGONE_STATE, "state"),
    key: required(v.key ?? process.env.STILLGONE_KEY, "key") };
  const code = () => required(v.code, "code");
  const rev = () => Number(required(v.revision, "revision"));
  const to = () => required(v.to, "to");
  const emit = (data: unknown) => console.log(JSON.stringify(data));
  const syntax = () => ({ path: required(v.path, "path"), symbol: required(v.symbol, "symbol"),
    statement: v.statement === undefined ? undefined : Number(v.statement) });
  const plan = () => ({ through: Number(v.through ?? readCatalog(loc).frames.length),
    skip: v.skip?.map(Number) ?? [], keep: v.keep ?? [] });
  if (v.path) await prepareLanguage(v.path);
  if (cmd === "deliver") {
    const target = listReviews(loc, code())[0]?.plan.target;
    if (target) await prepareLanguage(target.path);
  }
  switch (cmd) {
    case "sync": emit(syncPack(loc, to())); break;
    case "resilience": {
      const result = resilience(loc, v.id === undefined ? undefined : Number(v.id));
      emit(result);
      return result.survives ? 0 : 2;
    }
    case "slice":
    case "trials": {
      const target = syntax();
      const id = Number(required(v.id, "id"));
      const through = v.through === undefined ? undefined : Number(v.through);
      if (cmd === "trials") {
        const result = trials(loc, id, target, program, through);
        emit(result);
        return result.preferred ? 0 : 2;
      }
      const result = rollback(loc, { skip: [id], through, target, to: v.to, test: v.test ? program : undefined });
      emit(result);
      return result.status === "verified" ? 0 : 2;
    }
    case "inbox": emit(readCatalog(loc).reviews?.notices ?? []); break;
    case "policy": {
      const name = required(v.agent, "agent");
      const kind = v.strategy;
      if (v.adaptive && kind !== "bucket") throw new Error("Adaptive limits require a bucket.");
      if (kind === "window" || kind === "bucket") {
        emit(configure(loc, name, { kind, capacity: Number(required(v.capacity, "capacity")), intervalMs: Number(required(v.interval, "interval")) * 1000 }, v.adaptive));
      } else {
        if ((kind !== undefined && kind !== "blocked" && kind !== "off") || v.capacity !== undefined || v.interval !== undefined) throw new Error("Invalid turn policy.");
        emit(configure(loc, name, kind));
      }
      break;
    }
    case "compare": {
      const result = options(loc, plan(), Number(v.budget ?? 5), v.prefer as Preference | undefined, Number(v.percent ?? 50));
      emit(result);
      return result.candidates.length ? 0 : 2;
    }
    case "review": {
      const target = [v.path, v.symbol, v.statement].some(value => value !== undefined) ? syntax() : undefined;
      emit(openReview(loc, { ...plan(), target }, required(v.request, "request")));
      break;
    }
    case "reviews": emit(listReviews(loc, v.code, v.watched, Number(v.offset ?? 0), Number(v.count ?? 20))); break;
    case "edit": {
      const path = required(v.actions, "actions");
      const st = statSync(path);
      if (!st.isFile() || st.size > 262144) throw new Error("Use a small regular JSONL file.");
      emit(editReviews(loc, readFileSync(path, "utf8").replace(/\r?\n$/, "").split(/\r?\n/)));
      break;
    }
    case "approve": emit(editReviews(loc, [JSON.stringify({ op: "approve", code: code(), revision: rev(), minutes: Number(v.minutes ?? 15) })])); break;
    case "deliver": {
      const result = deliver(loc, code(), rev(), to(), v.test ? program : undefined);
      emit(result);
      return result.status === "verified" ? 0 : 2;
    }
    case "reconcile": emit(reconcile(loc, code(), rev())); break;
    case "pack": emit(pack(loc, to())); break;
    case "unpack": emit(restorePack(loc, to(), v.id === undefined ? undefined : Number(v.id))); break;
    case "report": {
      const { report } = await import("./report.ts");
      emit(report(loc, v.through === undefined ? undefined : Number(v.through), v.agent, Number(v.top ?? 10), Number(v.after ?? 0)));
      break;
    }
  }
  return 0;
}
