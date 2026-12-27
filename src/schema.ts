// All times are Unix seconds. "paths" is a JSON array of route paths from
// gateway.config.ts, and an empty one means every route.
const TABLES = [
  `CREATE TABLE IF NOT EXISTS service_keys (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, paths TEXT NOT NULL,
    created_at INTEGER NOT NULL, last_used_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS allowed_ips (
    id TEXT PRIMARY KEY, range TEXT NOT NULL UNIQUE, label TEXT NOT NULL,
    created_at INTEGER NOT NULL, expires_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, kind TEXT NOT NULL,
    method TEXT NOT NULL, path TEXT NOT NULL, ip TEXT)`,
  `CREATE TABLE IF NOT EXISTS activity (
    id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, who TEXT NOT NULL, what TEXT NOT NULL)`,
  "CREATE TABLE IF NOT EXISTS addresses (origin TEXT PRIMARY KEY, at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS view_tokens (hash TEXT PRIMARY KEY, path TEXT NOT NULL, expires_at INTEGER NOT NULL)",
];

const ready = new WeakMap<D1Database, Promise<unknown>>();

/** Creates the tables the first time a Worker instance uses the database. */
export async function withTables(db: D1Database): Promise<D1Database> {
  if (!db) throw new Error("the DB binding is missing");
  let creating = ready.get(db);
  if (!creating) {
    creating = Promise.resolve().then(() => db.batch(TABLES.map((sql) => db.prepare(sql))));
    ready.set(db, creating);
    // Let the next request try again.
    creating.catch(() => ready.delete(db));
  }
  await creating;
  return db;
}
