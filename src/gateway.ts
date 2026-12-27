import { authorize } from "./access.ts";
import type { GatewayConfig } from "./config.ts";
import { logEvent, type EventKind } from "./events.ts";
import { gatewayError, proxyToHome, type Env } from "./proxy.ts";
import { matchRoute } from "./router.ts";
import { withTables } from "./schema.ts";
import { hasViewToken } from "./view.ts";

export type Background = (work: Promise<unknown>) => void;

export async function handleGateway(
  request: Request,
  env: Env,
  cfg: GatewayConfig,
  background: Background,
): Promise<Response> {
  const match = matchRoute(cfg.routes, request.method, new URL(request.url).pathname);
  if (match.kind === "not_found") return staticFile(request, env);
  if (match.kind === "method_not_allowed") {
    return gatewayError(405, "method_not_allowed", { allow: match.allow.join(", ") });
  }

  let caller: string | null;
  try {
    // Public routes skip the database, so they keep working without it.
    if (match.route.access === "public") {
      caller = "public";
    } else {
      const db = await withTables(env.DB);
      caller = (await hasViewToken(request, db)) ? "view" : await authorize(request, match.route, db, background);
    }
  } catch (error) {
    // Fail closed: without the database nobody can be checked.
    console.error("access check failed", String(error));
    return gatewayError(500, "access_check_failed");
  }
  if (!caller) {
    background(logEvent(env.DB, "access_denied", request));
    return gatewayError(403, "access_denied");
  }

  const result = await proxyToHome(request, env, cfg.timeoutMs, caller);
  if (result.problem) background(logEvent(env.DB, result.problem satisfies EventKind, request));
  if (caller === "view") {
    // Keeps the link out of caches, and out of what other sites are told.
    result.response.headers.set("cache-control", "private, no-store");
    result.response.headers.set("referrer-policy", "no-referrer");
  }
  return result.response;
}

async function staticFile(request: Request, env: Env): Promise<Response> {
  if (env.ASSETS && (request.method === "GET" || request.method === "HEAD")) {
    const file = await env.ASSETS.fetch(request);
    if (file.status !== 404) return file;
  }
  return gatewayError(404, "not_found");
}
