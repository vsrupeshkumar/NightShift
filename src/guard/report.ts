import { DatabaseSync } from "node:sqlite";
import { frameAt, readCatalog, type Location } from "./catalog.ts";

/** Analytical projection only. Keep paths, comments, key material and file contents out of SQL. */
export function report(loc: Location, through?: number, agent?: string, top = 10, after = 0) {
  const book = readCatalog(loc);
  const end = frameAt(book, through).id;
  if (!Number.isSafeInteger(after) || after < 0 || after >= end ||
      !Number.isSafeInteger(top) || top < 1 || top > 50 || agent === "") throw new Error("Invalid interval or row budget.");
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`PRAGMA temp_store=MEMORY;
      CREATE TABLE frames(id INTEGER PRIMARY KEY, agent TEXT, turn INTEGER, bytes INTEGER, health TEXT, fragile INTEGER);
      BEGIN`);
    const insert = db.prepare("INSERT INTO frames VALUES(?,?,?,?,?,?)");
    const runs: { agent: string; turn: number; from: number; to: number; bytes: number }[] = [];
    for (const frame of book.frames.slice(after, end)) {
      const { id, turn, bytes, health } = frame;
      insert.run(id, frame.agent, turn, bytes, health.status, health.fragile);
      if (agent !== undefined && agent !== frame.agent) continue;
      const last = runs.at(-1);
      if (last && last.to + 1 === id && last.agent === frame.agent && last.turn === turn) {
        last.to = id;
        last.bytes += bytes;
      } else runs.push({ agent: frame.agent, turn, from: id, to: id, bytes });
    }
    db.exec("COMMIT");
    const where = " WHERE (? IS NULL OR agent=?)";
    const name = agent ?? null;
    const total = db.prepare("SELECT count(*) AS checkpoints, coalesce(sum(bytes),0) AS bytes FROM frames" + where).get(name, name)!;
    const ranking = db.prepare(`SELECT agent, count(*) AS checkpoints, sum(bytes) AS bytes,
      sum(health <> 'healthy') AS attention FROM frames` + where +
      " GROUP BY agent ORDER BY bytes DESC, agent ASC LIMIT ?").all(name, name, top);
    const priorities = db.prepare(`SELECT id,agent,health,fragile FROM frames` + where + `
      ORDER BY CASE health WHEN 'blocked' THEN 0 WHEN 'unavailable' THEN 1 WHEN 'degraded' THEN 2 ELSE 3 END,
      fragile DESC, id DESC LIMIT ?`).all(name, name, top);
    const selected = runs.slice(0, top);
    return { through: end, after, total, ranking, priorities, runs: selected,
      nextAfter: runs.length > top ? selected.at(-1)!.to : null };
  } finally { db.close(); }
}
