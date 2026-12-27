import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

/** The part of D1 the gateway uses, on real SQLite with the real migration. */
export function testDb() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync(new URL("../migrations/0001_access.sql", import.meta.url), "utf8"));
  const prepare = (sql: string) => {
    let args: never[] = [];
    const statement = {
      bind(...values: unknown[]) { args = values as never[]; return statement; },
      first: async () => sqlite.prepare(sql).get(...args) ?? null,
      all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
      run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } }),
    };
    return statement;
  };
  return {
    sqlite,
    prepare,
    batch: (list: ReturnType<typeof prepare>[]) => Promise.all(list.map((s) => s.all())),
  };
}
