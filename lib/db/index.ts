import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { config } from "@/lib/config";

/**
 * Single shared SQLite connection (Node's built-in `node:sqlite`, synchronous).
 * Cached on globalThis so dev-server hot reloads don't open extra handles.
 *
 * Note for Server Components with Cache Components on: call `await connection()`
 * before reading from this DB, because it is a synchronous driver.
 */
const g = globalThis as unknown as { __db?: DatabaseSync };

export function getDb(): DatabaseSync {
  if (g.__db) return g.__db;
  const file = path.resolve(/*turbopackIgnore: true*/ process.cwd(), config.databasePath());
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  const schema = fs.readFileSync(path.join(process.cwd(), "lib/db/schema.sql"), "utf8");
  db.exec(schema);
  migrate(db);
  g.__db = db;
  return db;
}

/** Columns added after a table was first created (CREATE TABLE IF NOT EXISTS won't add them). */
const ADDED_COLUMNS: [table: string, column: string, definition: string][] = [
  ["feedback", "reflection", "TEXT"], // JSON: reflection trace events
  ["feedback", "complaint", "TEXT"], // implicit-feedback description
  ["feedback", "lesson_id", "INTEGER"],
  ["feedback", "eval_case_id", "INTEGER"],
  ["feedback", "revised_message_id", "TEXT"],
  ["documents", "superseded_reason", "TEXT"],
  // Phase 7: who a model call was for, and what it cost (cost cap).
  ["llm_calls", "thread_id", "TEXT"],
  ["llm_calls", "client", "TEXT"],
  ["llm_calls", "origin", "TEXT"],
  ["llm_calls", "cost_usd", "REAL"],
];

/** Indexes on added columns (must run after the columns exist). */
const POST_MIGRATION_SQL = `
CREATE INDEX IF NOT EXISTS idx_llm_calls_created ON llm_calls(created_at);
CREATE INDEX IF NOT EXISTS idx_llm_calls_client  ON llm_calls(client, created_at);
CREATE INDEX IF NOT EXISTS idx_llm_calls_thread  ON llm_calls(thread_id);
`;

function migrate(db: DatabaseSync) {
  for (const [table, column, def] of ADDED_COLUMNS) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`);
  }
  db.exec(POST_MIGRATION_SQL);
}

/** Run fn inside a transaction; rolls back on throw. */
export function tx<T>(fn: (db: DatabaseSync) => T): T {
  const db = getDb();
  db.exec("BEGIN");
  try {
    const out = fn(db);
    db.exec("COMMIT");
    return out;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

export const nowIso = () => new Date().toISOString();
