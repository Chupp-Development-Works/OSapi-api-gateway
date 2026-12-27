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

/** The one you typed in the manager, else your own domain, else workers.dev, newest first. */
export const PUBLIC_ADDRESS = `SELECT value AS origin FROM (
  SELECT value, 0 AS rank, 0 AS at FROM settings WHERE name = 'address'
  UNION ALL SELECT origin, 1 + (origin LIKE '%.workers.dev'), at FROM addresses)
  ORDER BY rank, at DESC LIMIT 1`;

/** Turns what someone typed into an address, or null when it isn't one. */
export function parseAddress(text: string): string | null {
  const host = text.trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "").toLowerCase();
  if (/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)) return `http://${host}`;
  return /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/.test(host) ? `https://${host}` : null;
}
