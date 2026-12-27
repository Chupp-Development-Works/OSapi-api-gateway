import { createKey, hashKey, now } from "./access.ts";
import type { GatewayConfig } from "./config.ts";
import { rangeProblem } from "./ip.ts";
import { verifyAccessJwt } from "./jwt.ts";
import { gatewayError, proxyToHome, type Env } from "./proxy.ts";
import { withTables } from "./schema.ts";

const MAX_DAYS = 3650;

// These settings are typed by hand, and Cloudflare itself shows them as full URLs.
const bareHost = (value = "") => value.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/+$/, "");

export function isManageHost(hostname: string, env: Env): boolean {
  return Boolean(env.MANAGE_HOST) && hostname === bareHost(env.MANAGE_HOST);
}

export async function handleManage(request: Request, env: Env, cfg: GatewayConfig, page: string): Promise<Response> {
  const url = new URL(request.url);
  const user = await signedInUser(request, url, env);
  if (!user) return gatewayError(403, "sign_in_required");

  const [, section, collection, id, extra] = url.pathname.split("/");
  if (request.method === "GET" && url.pathname === "/") return html(page);
  if (section !== "api" || extra !== undefined) return gatewayError(404, "not_found");
  await withTables(env.DB);

  if (request.method === "GET" && id === undefined) {
    if (collection === "state") return state(request, env, cfg, user);
    if (collection === "home") return homeStatus(request, env, cfg);
  }

  // The Access session cookie is sent on requests started by other sites too.
  if (request.headers.get("origin") !== url.origin) return gatewayError(403, "wrong_origin");

  if (request.method === "POST" && id === undefined) {
    const input = await request.json().catch(() => null);
    if (!input || typeof input !== "object") return invalid("Send a JSON object.");
    if (collection === "keys") return addKey(input as Record<string, unknown>, env, cfg);
    if (collection === "ips") return addIp(input as Record<string, unknown>, env);
  }
  if (request.method === "DELETE" && id) {
    if (collection === "keys") return remove(env.DB.prepare("DELETE FROM service_keys WHERE id = ?").bind(id));
    if (collection === "ips") return remove(env.DB.prepare("DELETE FROM allowed_ips WHERE id = ?").bind(id));
  }
  return gatewayError(404, "not_found");
}

async function signedInUser(request: Request, url: URL, env: Env): Promise<string | null> {
  // Cloudflare never routes a request for "localhost", so this only happens in local development.
  if (url.hostname === "localhost") return "local development";
  const team = bareHost(env.MANAGE_TEAM).replace(/\.cloudflareaccess\.com$/, "");
  const aud = env.MANAGE_AUD?.trim();
  if (!team || !aud) {
    console.error("MANAGE_TEAM and MANAGE_AUD are not set");
    return null;
  }
  // Checked here as well, so a removed Access application locks the manager instead of opening it.
  const token = request.headers.get("cf-access-jwt-assertion");
  return token ? verifyAccessJwt(token, team, aud) : null;
}

async function state(request: Request, env: Env, cfg: GatewayConfig, user: string): Promise<Response> {
  const [keys, ips, events] = await env.DB.batch([
    env.DB.prepare("SELECT id, name, paths, created_at, last_used_at FROM service_keys ORDER BY created_at DESC"),
    env.DB.prepare("SELECT id, range, label, created_at, expires_at FROM allowed_ips ORDER BY created_at DESC"),
    env.DB.prepare("SELECT at, kind, method, path, ip FROM events ORDER BY id DESC LIMIT 200"),
  ]);
  return json({
    user,
    yourIp: request.headers.get("cf-connecting-ip"),
    routes: cfg.routes.map((r) => ({ path: r.path, methods: r.methods, access: r.access ?? "private" })),
    keys: (keys!.results as { paths: string }[]).map((k) => ({ ...k, paths: JSON.parse(k.paths) })),
    ips: ips!.results,
    events: events!.results,
  });
}

async function homeStatus(request: Request, env: Env, cfg: GatewayConfig): Promise<Response> {
  const started = Date.now();
  // Any answer from home, a 404 included, proves the tunnel and the API are up.
  const probe = new Request(new URL("/", request.url), { method: "GET" });
  const { response, problem } = await proxyToHome(probe, env, cfg.timeoutMs, "manager");
  const misconfigured = response.status === 500 && (await response.clone().text()).includes("gateway_misconfigured");
  await response.body?.cancel();
  return json({
    state: problem ?? (misconfigured ? "gateway_misconfigured" : "online"),
    status: response.status,
    ms: Date.now() - started,
  });
}

async function addKey(input: Record<string, unknown>, env: Env, cfg: GatewayConfig): Promise<Response> {
  const name = text(input.name, 60);
  if (!name) return invalid("Give the key a name of up to 60 characters.");
  const paths = input.paths;
  const known = new Set(cfg.routes.map((r) => r.path));
  if (!Array.isArray(paths) || !paths.every((p) => known.has(p))) return invalid("Choose routes from the list.");

  const key = createKey();
  await env.DB.prepare("INSERT INTO service_keys (id, name, hash, paths, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), name, await hashKey(key), JSON.stringify([...new Set(paths)]), now())
    .run();
  return json({ key }, 201);
}

async function addIp(input: Record<string, unknown>, env: Env): Promise<Response> {
  const label = text(input.label, 60);
  if (!label) return invalid("Give the address a label of up to 60 characters.");
  const range = text(input.range, 60)?.toLowerCase() ?? "";
  const problem = rangeProblem(range);
  if (problem) return invalid(problem);
  const days = input.days;
  if (days !== null && !(Number.isInteger(days) && (days as number) > 0 && (days as number) <= MAX_DAYS)) {
    return invalid("Choose how long to allow it.");
  }
  const expires = days === null ? null : now() + (days as number) * 86400;

  // Adding the same address again updates it, which is how an expiry gets extended.
  await env.DB.prepare(
    `INSERT INTO allowed_ips (id, range, label, created_at, expires_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (range) DO UPDATE SET label = excluded.label, expires_at = excluded.expires_at`,
  ).bind(crypto.randomUUID(), range, label, now(), expires).run();
  return json({ ok: true }, 201);
}

async function remove(statement: D1PreparedStatement): Promise<Response> {
  const { meta } = await statement.run();
  return meta.changes ? json({ ok: true }) : gatewayError(404, "not_found");
}

function text(value: unknown, max: number): string | null {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed && trimmed.length <= max ? trimmed : null;
}

const invalid = (message: string) => json({ error: "invalid", message }, 422);

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });

function html(page: string): Response {
  const nonce = crypto.randomUUID();
  return new Response(page.replaceAll("__NONCE__", nonce), {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "content-security-policy":
        `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; ` +
        "img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    },
  });
}
