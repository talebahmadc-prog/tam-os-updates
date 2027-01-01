// Minimal D1-compatible shim over node:sqlite, for local tests only.
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
export function makeEnv(sqlFiles, extra = {}) {
  const db = new DatabaseSync(":memory:");
  for (const f of sqlFiles) db.exec(fs.readFileSync(f, "utf8"));
  db.exec(`CREATE TABLE IF NOT EXISTS factory_codes (code TEXT PRIMARY KEY, vin TEXT, created_by TEXT, created_at INTEGER, expires_at INTEGER, used_at INTEGER)`);
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => { const r = db.prepare(sql).run(...args); return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } }; },
  });
  const batch = async (stmts) => {
    db.exec("BEGIN");
    try { const out = []; for (const st of stmts) out.push(await st.run()); db.exec("COMMIT"); return out; }
    catch (e) { db.exec("ROLLBACK"); throw e; }
  };
  return { DB: { prepare: (sql) => stmt(sql), batch, _raw: db }, SESSION_TTL_SECONDS: "43200", ASSETS: { fetch: async () => new Response("static") }, ...extra };
}
