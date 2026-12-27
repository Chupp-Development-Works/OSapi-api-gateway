import { now } from "./access.ts";
import type { HomeProblem } from "./proxy.ts";
import { withTables } from "./schema.ts";

export type EventKind = "access_denied" | "domain_denied" | HomeProblem;

const KEEP = 1000;
const PER_MINUTE = 20;
let windowStart = 0;
let written = 0;

/**
 * Records a problem for the manager. Capped per minute in each Worker instance, so
 * a flood of blocked requests cannot use up the daily database write limit.
 */
export async function logEvent(db: D1Database, kind: EventKind, request: Request): Promise<void> {
  const at = now();
  if (at - windowStart >= 60) {
    windowStart = at;
    written = 0;
  }
  if (++written > PER_MINUTE) return;

  try {
    await withTables(db);
    await db.batch([
      db.prepare("INSERT INTO events (at, kind, method, path, ip) VALUES (?, ?, ?, ?, ?)").bind(
        at,
        kind,
        request.method,
        // No query string: it can hold tokens or personal data.
        new URL(request.url).pathname.slice(0, 200),
        request.headers.get("cf-connecting-ip"),
      ),
      db.prepare("DELETE FROM events WHERE id <= (SELECT MAX(id) FROM events) - ?").bind(KEEP),
    ]);
  } catch (error) {
    console.error("could not record event", String(error));
  }
}
