import { authorize } from "./access.ts";
import type { GatewayConfig } from "./config.ts";
import { domainAllowed, preflight, withCors } from "./domains.ts";
import { logEvent, type EventKind } from "./events.ts";
import { gatewayError, proxyToHome, type Env } from "./proxy.ts";
import { matchRoute, type Match } from "./router.ts";
import { currentRules, type Rules } from "./routes.ts";
import { withTables } from "./schema.ts";
import { hasViewToken } from "./view.ts";

export type Background = (work: Promise<unknown>) => void;

export async function handleGateway(
  request: Request,
  env: Env,
  cfg: GatewayConfig,
  background: Background,
): Promise<Response> {
  let rules: Rules;
  try {
    rules = await currentRules(env.DB, cfg);
  } catch (error) {
    // Fail closed, but keep the page itself up.
    console.error("could not read the rules", String(error));
    const file = await staticFile(request, env);
    return file.status === 404 ? gatewayError(500, "access_check_failed") : file;
  }

  const url = new URL(request.url);
  const match = matchRoute(rules.routes, request.method, url.pathname);
  if (match.kind === "not_found") return staticFile(request, env);

  // Pages on other websites. Without a list, your API decides that by itself.
  const origin = request.headers.get("origin");
  const elsewhere = origin !== null && origin !== url.origin;
  if (rules.domains.length === 0) return answer(request, env, cfg, rules, match, background);
  if (elsewhere && !domainAllowed(origin, rules.domains)) {
    background(logEvent(env.DB, "domain_denied", request));
    return withCors(gatewayError(403, "domain_not_allowed"), null);
  }

  const asked = request.headers.get("access-control-request-method");
  if (elsewhere && request.method === "OPTIONS" && asked) {
    const wanted = matchRoute(rules.routes, asked, url.pathname);
    if (wanted.kind === "ok") return preflight(request, wanted.route.methods, origin);
  }
  return withCors(await answer(request, env, cfg, rules, match, background), elsewhere ? origin : null);
}

async function answer(
  request: Request,
  env: Env,
  cfg: GatewayConfig,
  rules: Rules,
  match: Exclude<Match, { kind: "not_found" }>,
  background: Background,
): Promise<Response> {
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

  const { backend: id } = match.route;
  const backend = id ? rules.backends.find((b) => b.id === id) : undefined;
  if (id && !backend) {
    console.error("the backend of this route does not exist", match.route.path);
    return gatewayError(500, "gateway_misconfigured");
  }
  const result = await proxyToHome(request, env, cfg.timeoutMs, caller, rules.container, backend);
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
