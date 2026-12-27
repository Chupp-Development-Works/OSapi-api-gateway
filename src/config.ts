import { pathMatches } from "./router.ts";

export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS";

/**
 * private: an allowed IP or a service key
 * key:     always a service key
 * public:  anyone
 */
export type Access = "private" | "key" | "public";

export interface Route {
  path: string;
  /** GET also allows HEAD. */
  methods: Method[];
  /** Defaults to "private". */
  access?: Access;
}

export interface GatewayConfig {
  /** How long home has to start answering. Streaming the body is not limited. */
  timeoutMs: number;
  /** The first route that matches both path and method decides. */
  routes: Route[];
}

/** Rejects patterns that would silently match something other than intended. */
export function defineConfig(config: GatewayConfig): GatewayConfig {
  if (!(config.timeoutMs > 0)) throw new Error("timeoutMs must be above 0");
  config.routes.forEach((route, i) => {
    const { path, methods } = route;
    if (!path.startsWith("/")) throw new Error(`Route "${path}" must start with /`);
    const star = path.indexOf("*");
    if (star !== -1 && (star !== path.length - 1 || !path.endsWith("/*"))) {
      throw new Error(`Route "${path}" can only use * as a final /*`);
    }
    if (methods.length === 0) throw new Error(`Route "${path}" has no methods`);

    // A broad route listed first would quietly override the access setting of a
    // stricter one below it.
    const hiddenBy = config.routes.slice(0, i).find((earlier) => covers(earlier, route));
    if (hiddenBy) {
      throw new Error(`Route "${path}" is hidden by "${hiddenBy.path}" above it. Put the specific route first.`);
    }
  });
  return config;
}

function covers(earlier: Route, later: Route): boolean {
  if (!earlier.methods.some((m) => later.methods.includes(m))) return false;
  if (later.path.endsWith("/*") && !earlier.path.endsWith("/*")) return false;
  return pathMatches(earlier.path, later.path);
}
