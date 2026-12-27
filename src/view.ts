import { hashKey, now, randomToken } from "./access.ts";

export const VIEW_PARAM = "osapi_token";
export const VIEW_MINUTES = 10;

/**
 * A view link opens one route in a browser, which cannot send a service key. It only
 * reads, only works for its exact path, and stops by itself, because links end up in
 * browser history and logs.
 */
export async function createViewToken(db: D1Database, pathname: string): Promise<string> {
  const token = randomToken("osv_");
  await db.batch([
    db.prepare("DELETE FROM view_tokens WHERE expires_at <= ?").bind(now()),
    db.prepare("INSERT INTO view_tokens (hash, path, expires_at) VALUES (?, ?, ?)")
      .bind(await hashKey(token), pathname, now() + VIEW_MINUTES * 60),
  ]);
  return token;
}

export async function hasViewToken(request: Request, db: D1Database): Promise<boolean> {
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  const url = new URL(request.url);
  const token = url.searchParams.get(VIEW_PARAM);
  if (!token) return false;
  const row = await db
    .prepare("SELECT 1 AS ok FROM view_tokens WHERE hash = ? AND path = ? AND expires_at > ?")
    .bind(await hashKey(token), url.pathname, now())
    .first();
  return row !== null;
}

/** Removes the token but leaves the rest of the query exactly as it was written. */
export function withoutToken(search: string): string {
  const rest = search.slice(1).split("&").filter((part) => part.split("=")[0] !== VIEW_PARAM).join("&");
  return rest ? `?${rest}` : "";
}
