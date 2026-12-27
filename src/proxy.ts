import type { Backend } from "./backends.ts";
import { withoutToken } from "./view.ts";

export interface Env {
  DB: D1Database;
  ASSETS?: { fetch(request: Request): Promise<Response> };
  /** Your private network, through your Cloudflare Tunnel. */
  HOME_NETWORK?: { fetch(url: URL, init: RequestInit): Promise<Response> };
  /** The other way in, without HOME_NETWORK: a tunnel that has its own address. */
  HOME_ORIGIN?: string;
  ACCESS_CLIENT_ID?: string;
  ACCESS_CLIENT_SECRET?: string;
  /** Shared with OSapi Home. Only needed for backends. */
  HOME_SECRET?: string;
  MANAGE_HOST?: string;
  MANAGE_TEAM?: string;
  MANAGE_AUD?: string;
}

export type HomeProblem = "home_offline" | "home_auth_failed" | "home_part_missing" | "home_secret_wrong" | "backend_offline";

export interface ProxyResult {
  response: Response;
  problem?: HomeProblem;
}

/** Where the container is, as entered in the manager. Used in place of HOME_ORIGIN and HOME_SECRET. */
export interface Container {
  /** Such as "http://192.168.1.20:8080". */
  address: string;
  secret: string;
}

/** Asks OSapi Home itself for an answer, instead of something behind it. */
export const HOME_CHECK = "home check";

const HOP_BY_HOP = [
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade",
];

// Cloudflare returns these itself when the tunnel or the service behind it is down.
const OFFLINE_STATUSES = new Set([502, 504, 520, 521, 522, 523, 524, 530]);

/** What OSapi Home says went wrong. */
const HOME_ERRORS: Record<string, HomeProblem | undefined> = { secret: "home_secret_wrong", backend_offline: "backend_offline" };

const CLOUDFLARE_COOKIE = /^\s*(?:cf_|__cf)/i;

export async function proxyToHome(
  request: Request,
  env: Env,
  timeoutMs: number,
  caller: string,
  to?: Backend | typeof HOME_CHECK,
  container?: Container,
): Promise<ProxyResult> {
  const origin = container ? new URL(container.address) : parseOrigin(env);
  if (!origin) return { response: gatewayError(500, "gateway_misconfigured") };
  // This machine itself is only used in local development.
  const network = container && !isThisMachine(origin) ? env.HOME_NETWORK : undefined;
  if (container && !network && !isThisMachine(origin)) {
    console.error("HOME_NETWORK is missing, so the container can't be reached");
    return { response: gatewayError(500, "gateway_misconfigured") };
  }
  const secret = homeSecret(env, container);
  if (to && !secret) {
    console.error("There is no secret for OSapi Home, so calls can't be sent to a backend");
    return { response: gatewayError(500, "gateway_misconfigured") };
  }

  const incoming = new URL(request.url);
  // Assign the parts instead of resolving a relative URL: a path such as
  // "//evil.example" would otherwise replace the host.
  const target = new URL(origin);
  target.pathname = incoming.pathname;
  target.search = withoutToken(incoming.search);

  const sent = requestHeaders(request, incoming, env, caller);
  // The only upgrade that is passed on.
  if (request.headers.get("upgrade")?.toLowerCase() === "websocket") sent.set("upgrade", "websocket");
  if (container) {
    // These open a tunnel that has an address. This way there is none.
    sent.delete("cf-access-client-id");
    sent.delete("cf-access-client-secret");
  }
  // The secret only goes along when it's needed. Without a backend, the tunnel may lead
  // straight to someone's API.
  if (to && secret) {
    sent.set("x-osapi-secret", secret);
    if (to === HOME_CHECK) sent.set("x-osapi-check", "home");
    else sent.set("x-osapi-backend", to.address);
  }

  // Cleared once headers arrive, so long downloads are not cut off.
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);

  let response: Response;
  try {
    const init = {
      method: request.method,
      headers: sent,
      body: request.body,
      duplex: "half", // Required by Node when the body is a stream.
      redirect: "manual",
      cache: "no-store",
      signal: abort.signal,
    } as RequestInit;
    response = await (network ? network.fetch(target, init) : fetch(target, init));
  } catch (error) {
    console.error("home unreachable", String(error));
    return homeOffline();
  } finally {
    clearTimeout(timer);
  }

  // An answer that came through OSapi Home is marked, so a 502 of a backend itself can
  // be told apart from one that Cloudflare made because the tunnel is down.
  const throughHome = response.headers.has("x-osapi-home");
  if (!throughHome && OFFLINE_STATUSES.has(response.status)) {
    console.error("home unreachable, status", response.status);
    await response.body?.cancel();
    return homeOffline();
  }

  const headers = new Headers(response.headers);
  for (const name of [...HOP_BY_HOP, "cf-access-jwt-assertion", "x-osapi-home", "x-osapi-error"]) headers.delete(name);

  // Access can answer a service token with a CF_Authorization cookie. Passing it
  // on would hand every visitor a key to the tunnel hostname.
  headers.delete("set-cookie");
  for (const cookie of response.headers.getSetCookie()) {
    if (!CLOUDFLARE_COOKIE.test(cookie)) headers.append("set-cookie", cookie);
  }

  const backend = typeof to === "object" ? to : undefined;
  const location = response.headers.get("location");
  if (location) {
    const goes = URL.canParse(location, target) ? new URL(location, target) : null;
    if (goes?.hostname.endsWith(".cloudflareaccess.com")) {
      console.error("Access sent a login redirect: check the service token and Service Auth policy");
      await response.body?.cancel();
      return { response: gatewayError(502, "home_auth_failed"), problem: "home_auth_failed" };
    }
    // Keep visitors on the gateway instead of sending them to the tunnel or the backend.
    if (goes && (goes.host === target.host || goes.origin === backend?.address)) {
      headers.set("location", incoming.origin + goes.pathname + goes.search + goes.hash);
    }
  }

  const problem = throughHome ? HOME_ERRORS[response.headers.get("x-osapi-error") ?? ""] : to && "home_part_missing";
  if (problem) {
    console.error("home could not pass the call on:", problem);
    await response.body?.cancel();
    return problem === "backend_offline"
      ? { response: gatewayError(503, problem, { "retry-after": "30" }), problem }
      : { response: gatewayError(502, problem), problem };
  }

  if (response.webSocket) {
    // The visitor's connection gets a handshake of its own.
    headers.delete("sec-websocket-accept");
    headers.delete("sec-websocket-extensions");
    return { response: new Response(null, { status: 101, headers, webSocket: response.webSocket }) };
  }

  return {
    response: new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    }),
  };
}

const isThisMachine = ({ hostname }: URL) => hostname === "localhost" || hostname === "127.0.0.1";

export const homeSecret = (env: Env, container?: Container) => container?.secret ?? env.HOME_SECRET?.trim();

function parseOrigin(env: Env): URL | null {
  if (!env.HOME_ORIGIN || !URL.canParse(env.HOME_ORIGIN)) {
    console.error("HOME_ORIGIN is missing or not a URL");
    return null;
  }
  const origin = new URL(env.HOME_ORIGIN);
  if (isThisMachine(origin)) return origin;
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
