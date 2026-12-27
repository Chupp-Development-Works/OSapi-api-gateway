import config from "../gateway.config.ts";
import type { GatewayConfig } from "./config.ts";
import { gatewayError, proxyToHome, type Env } from "./proxy.ts";
import { matchRoute } from "./router.ts";

export async function handle(request: Request, env: Env, cfg: GatewayConfig): Promise<Response> {
  const match = matchRoute(cfg.routes, request.method, new URL(request.url).pathname);
  if (match.kind === "not_found") return gatewayError(404, "not_found");
  if (match.kind === "method_not_allowed") {
    return gatewayError(405, "method_not_allowed", { allow: match.allow.join(", ") });
  }
  return proxyToHome(request, env, cfg.timeoutMs);
}

export default {
  fetch: (request: Request, env: Env) => handle(request, env, config),
};
