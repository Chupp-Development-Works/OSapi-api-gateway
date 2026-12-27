import { withoutToken } from "./view.ts";

export interface Env {
  DB: D1Database;
  ASSETS?: { fetch(request: Request): Promise<Response> };
  HOME_ORIGIN?: string;
  ACCESS_CLIENT_ID?: string;
  ACCESS_CLIENT_SECRET?: string;
  MANAGE_HOST?: string;
  MANAGE_TEAM?: string;
  MANAGE_AUD?: string;
}

export interface ProxyResult {
  response: Response;
  problem?: "home_offline" | "home_auth_failed";
}

const HOP_BY_HOP = [
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade",
];

// Cloudflare returns these itself when the tunnel or the service behind it is down.
const OFFLINE_STATUSES = new Set([502, 504, 520, 521, 522, 523, 524, 530]);

const CLOUDFLARE_COOKIE = /^\s*(?:cf_|__cf)/i;

export async function proxyToHome(
  request: Request,
  env: Env,
  timeoutMs: number,
  caller: string,
): Promise<ProxyResult> {
  const origin = parseOrigin(env);
  if (!origin) return { response: gatewayError(500, "gateway_misconfigured") };

  const incoming = new URL(request.url);
  // Assign the parts instead of resolving a relative URL: a path such as
  // "//evil.example" would otherwise replace the host.
  const target = new URL(origin);
  target.pathname = incoming.pathname;
  target.search = withoutToken(incoming.search);

  // Cleared once headers arrive, so long downloads are not cut off.
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);

  let response: Response;
  try {
    response = await fetch(target, {
      method: request.method,
      headers: requestHeaders(request, incoming, env, caller),
      body: request.body,
      duplex: "half", // Required by Node when the body is a stream.
      redirect: "manual",
      cache: "no-store",
      signal: abort.signal,
    } as RequestInit);
  } catch (error) {
    console.error("home unreachable", String(error));
    return homeOffline();
  } finally {
    clearTimeout(timer);
  }

  if (OFFLINE_STATUSES.has(response.status)) {
    console.error("home unreachable, status", response.status);
    await response.body?.cancel();
    return homeOffline();
  }

  const headers = new Headers(response.headers);
  for (const name of HOP_BY_HOP) headers.delete(name);
  headers.delete("cf-access-jwt-assertion");

  // Access can answer a service token with a CF_Authorization cookie. Passing it
  // on would hand every visitor a key to the tunnel hostname.
  headers.delete("set-cookie");
  for (const cookie of response.headers.getSetCookie()) {
    if (!CLOUDFLARE_COOKIE.test(cookie)) headers.append("set-cookie", cookie);
  }

  const location = response.headers.get("location");
  if (location) {
    const to = URL.canParse(location, target) ? new URL(location, target) : null;
    if (to?.hostname.endsWith(".cloudflareaccess.com")) {
      console.error("Access sent a login redirect: check the service token and Service Auth policy");
      await response.body?.cancel();
      return { response: gatewayError(502, "home_auth_failed"), problem: "home_auth_failed" };
    }
    // Keep visitors on the gateway instead of sending them to the tunnel hostname.
    if (to?.host === target.host) {
      headers.set("location", incoming.origin + to.pathname + to.search + to.hash);
    }
  }

  return {
    response: new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    }),
  };
}

function parseOrigin(env: Env): URL | null {
  if (!env.HOME_ORIGIN || !URL.canParse(env.HOME_ORIGIN)) {
    console.error("HOME_ORIGIN is missing or not a URL");
    return null;
  }
  const origin = new URL(env.HOME_ORIGIN);
  if (origin.hostname === "localhost" || origin.hostname === "127.0.0.1") return origin;
  if (origin.protocol !== "https:") {
    console.error("HOME_ORIGIN must use https");
    return null;
  }
  // Fail closed: working without a token would mean the tunnel is open to everyone.
  if (!env.ACCESS_CLIENT_ID || !env.ACCESS_CLIENT_SECRET) {
    console.error("ACCESS_CLIENT_ID and ACCESS_CLIENT_SECRET are not set");
    return null;
  }
  return origin;
}

function requestHeaders(request: Request, incoming: URL, env: Env, caller: string): Headers {
  const headers = new Headers(request.headers);
  for (const name of [...headers.keys()]) {
    // Visitors must not be able to forge anything home trusts.
    if (/^(?:cf-access-|x-forwarded-|x-osapi-)/.test(name)) headers.delete(name);
  }
  for (const name of [...HOP_BY_HOP, "host", "forwarded", "x-real-ip"]) headers.delete(name);

  const cookies = (headers.get("cookie") ?? "")
    .split(";")
    .filter((c) => c.trim() !== "" && !CLOUDFLARE_COOKIE.test(c));
  if (cookies.length > 0) headers.set("cookie", cookies.join(";").trim());
  else headers.delete("cookie");

  const ip = request.headers.get("cf-connecting-ip");
  if (ip) headers.set("x-forwarded-for", ip);
  headers.set("x-osapi-client", caller);
  headers.set("x-forwarded-host", incoming.host);
  headers.set("x-forwarded-proto", incoming.protocol.slice(0, -1));

  if (env.ACCESS_CLIENT_ID && env.ACCESS_CLIENT_SECRET) {
    headers.set("cf-access-client-id", env.ACCESS_CLIENT_ID);
    headers.set("cf-access-client-secret", env.ACCESS_CLIENT_SECRET);
  }
  return headers;
}

function homeOffline(): ProxyResult {
  return { response: gatewayError(503, "home_offline", { "retry-after": "30" }), problem: "home_offline" };
}

export function gatewayError(status: number, error: string, headers: Record<string, string> = {}): Response {
  return Response.json({ error }, { status, headers: { "cache-control": "no-store", ...headers } });
}
