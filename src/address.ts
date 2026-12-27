import { now } from "./access.ts";
import { withTables } from "./schema.ts";

const MAX_PER_INSTANCE = 5;
const KEEP = 10;
const seen = new Set<string>();

/**
 * Remembers the address people reach the gateway at, so the manager can link to it.
 * Written once per Worker instance. Cloudflare only passes on hostnames that you
 * connected to this Worker, so a visitor cannot make one up.
 */
export async function rememberAddress(db: D1Database, url: URL): Promise<void> {
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  const origin = local ? url.origin : `https://${url.host}`;
  if (seen.has(origin) || seen.size >= MAX_PER_INSTANCE) return;
  seen.add(origin);
  try {
    await withTables(db);
    await db.batch([
      db.prepare("INSERT INTO addresses (origin, at) VALUES (?, ?) ON CONFLICT (origin) DO UPDATE SET at = excluded.at").bind(origin, now()),
      db.prepare("DELETE FROM addresses WHERE origin NOT IN (SELECT origin FROM addresses ORDER BY at DESC LIMIT ?)").bind(KEEP),
    ]);
  } catch (error) {
    seen.delete(origin);
    console.error("could not remember the address", String(error));
  }
}

/** Your own domain if there is one, then the workers.dev address, newest first. */
export const LATEST_ADDRESS = "SELECT origin FROM addresses ORDER BY origin LIKE '%.workers.dev', at DESC LIMIT 1";
