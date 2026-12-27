import { pathMatches } from "./router.ts";

export const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;
export type Method = (typeof METHODS)[number];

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
  /**
   * The services and IPs that may call it, by id. Chosen in the manager. Left out means
   * any of them, and an empty list means none.
   */
  keys?: string[];
  ips?: string[];
  /** The backend that answers, by id. Chosen in the manager. Left out means whatever the tunnel points at. */
  backend?: string;
}

export interface GatewayConfig {
  /** How long home has to start answering. Streaming the body is not limited. */
  timeoutMs: number;
  /**
   * The routes to start with. After the first change in the manager, the ones saved
   * there are used instead. The first route that matches both path and method decides.
   */
  routes: Route[];
}

/** Rejects patterns that would silently match something other than intended. */
export function defineConfig(config: GatewayConfig): GatewayConfig {
  if (!(config.timeoutMs > 0)) throw new Error("timeoutMs must be above 0");
  config.routes.forEach((route, i) => {
    const problem = routeProblem(route);
    if (problem) throw new Error(`Route "${route.path}": ${problem}`);

    // A broad route listed first would quietly override the access setting of a
    // stricter one below it.
    const hiddenBy = config.routes.slice(0, i).find((earlier) => covers(earlier, route));
    if (hiddenBy) {
      throw new Error(`Route "${route.path}" is hidden by "${hiddenBy.path}" above it. Put the specific route first.`);
    }
  });
  return config;
}

/** Why a route can't be used, or null when it is fine. */
export function routeProblem({ path, methods }: Route): string | null {
  if (!path.startsWith("/")) return "The path must start with /.";
  if (path.length > 300) return "The path can have up to 300 characters.";
  const star = path.indexOf("*");
  if (star !== -1 && (star !== path.length - 1 || !path.endsWith("/*"))) return "* only works at the end, as in /api/files/*.";
  // Compared with real requests character by character, so it has to be written the same way.
  const url = `http://x${path}`;
  if (path.startsWith("//") || !URL.canParse(url) || new URL(url).pathname !== path || /%(?:2f|5c|00|25)/i.test(path)) {
    return "Write the path as it appears in the address bar, without spaces, ? or #.";
  }
  if (methods.length === 0) return "Choose at least one method.";
  return null;
}

/** True if `earlier` would catch every call meant for `later`, for a method they share. */
export function covers(earlier: Route, later: Route): boolean {
  if (!earlier.methods.some((m) => later.methods.includes(m))) return false;
  if (later.path.endsWith("/*") && !earlier.path.endsWith("/*")) return false;
  return pathMatches(earlier.path, later.path);
}
