import type { Route } from "./config.ts";
import { ipInRange } from "./ip.ts";

const KEY_PREFIX = "osapi_";
const LAST_USED_RESOLUTION = 3600;

export const now = () => Math.floor(Date.now() / 1000);

export const createKey = () => randomToken(KEY_PREFIX);

export function randomToken(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return prefix + btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** A fast hash is enough here: keys are 256 random bits, not guessable passwords. */
export async function hashKey(key: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Returns who the caller is, or null when they may not use this route. */
export async function authorize(
  request: Request,
  route: Route,
  db: D1Database,
  background: (work: Promise<unknown>) => void,
): Promise<string | null> {
  const access = route.access ?? "private";
  const key = request.headers.get("x-osapi-key");
  if (key?.startsWith(KEY_PREFIX)) {
    const row = await db
      .prepare("SELECT id, paths, last_used_at FROM service_keys WHERE hash = ?")
      .bind(await hashKey(key))
      .first<{ id: string; paths: string; last_used_at: number | null }>();
    const paths: string[] = row ? JSON.parse(row.paths) : [];
    if (row && (paths.length === 0 || paths.includes(route.path)) && (route.keys?.includes(row.id) ?? true)) {
      // Written at most hourly, to save database writes on busy keys.
      if ((row.last_used_at ?? 0) < now() - LAST_USED_RESOLUTION) {
        background(db.prepare("UPDATE service_keys SET last_used_at = ? WHERE id = ?").bind(now(), row.id).run());
      }
      return `key:${row.id}`;
    }
  }

  const ip = request.headers.get("cf-connecting-ip");
  if (access === "private" && ip) {
    const { results } = await db
      .prepare("SELECT id, range FROM allowed_ips WHERE expires_at IS NULL OR expires_at > ?")
      .bind(now())
      .all<{ id: string; range: string }>();
    if (results.some((r) => (route.ips?.includes(r.id) ?? true) && ipInRange(ip, r.range))) return "ip";
  }
  return null;
}
