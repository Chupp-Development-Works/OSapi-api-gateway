import { now, randomToken } from "./access.ts";

const HOURS = 12;

/**
 * Every call the manager makes carries a token that only its own page has.
 *
 * The manager can share an address with your API, such as api.example.com/manage. To a
 * browser that is one website, so a script in something your API serves could otherwise
 * call the manager with your login. It can't get this token: the page is only given to a
 * tab that opens it, never to a script or a frame, and a tab can't be read from another.
 */
export async function createPageToken(db: D1Database, who: string): Promise<string> {
  const until = now() + HOURS * 3600;
  const signature = await crypto.subtle.sign("HMAC", await signingKey(db), encode(until, who));
  return `${until}.${[...new Uint8Array(signature)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export async function hasPageToken(request: Request, db: D1Database, who: string): Promise<boolean> {
  const [, until, hex] = /^(\d{10})\.([0-9a-f]{64})$/.exec(request.headers.get("x-osapi-page") ?? "") ?? [];
  if (!until || !hex || Number(until) < now()) return false;
  const signature = Uint8Array.from(hex.match(/../g)!, (byte) => parseInt(byte, 16));
  return crypto.subtle.verify("HMAC", await signingKey(db), signature, encode(Number(until), who));
}

/** Only true for a tab that opens the page. Scripts can't change these headers. */
export const opensInTab = (request: Request) =>
  request.headers.get("sec-fetch-dest") === "document" && request.headers.get("sec-fetch-mode") === "navigate";

const encode = (until: number, who: string) => new TextEncoder().encode(`${until} ${who}`);

async function signingKey(db: D1Database): Promise<CryptoKey> {
  const [, row] = await db.batch<{ value: string }>([
    db.prepare("INSERT INTO settings (name, value) VALUES ('page_key', ?) ON CONFLICT (name) DO NOTHING").bind(randomToken("")),
    db.prepare("SELECT value FROM settings WHERE name = 'page_key'"),
  ]);
  const key = new TextEncoder().encode(row!.results[0]!.value);
  return crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

/**
 * For answers from your API when the manager is on a path of the same address. These two
 * headers would let a page there hold on to the manager's tab, or stand in for its page.
 */
export function keepApart(response: Response): Response {
  const safe = new Response(response.body, response);
  safe.headers.delete("cross-origin-opener-policy");
  safe.headers.delete("service-worker-allowed");
  return safe;
}

/** Whether this is a service worker that would also control the manager's page. */
export function wouldControl(request: Request, base: string): boolean {
  const { pathname } = new URL(request.url);
  return request.headers.get("service-worker") === "script" && base.startsWith(pathname.slice(0, pathname.lastIndexOf("/") + 1));
}
