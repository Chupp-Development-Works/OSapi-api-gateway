export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS";

export interface Route {
  path: string;
  /** GET also allows HEAD. */
  methods: Method[];
}

export interface GatewayConfig {
  /** How long home has to start answering. Streaming the body is not limited. */
  timeoutMs: number;
  routes: Route[];
}

/** Rejects patterns that would silently match something other than intended. */
export function defineConfig(config: GatewayConfig): GatewayConfig {
  if (!(config.timeoutMs > 0)) throw new Error("timeoutMs must be above 0");
  for (const { path, methods } of config.routes) {
    if (!path.startsWith("/")) throw new Error(`Route "${path}" must start with /`);
    const star = path.indexOf("*");
    if (star !== -1 && (star !== path.length - 1 || !path.endsWith("/*"))) {
      throw new Error(`Route "${path}" can only use * as a final /*`);
    }
    if (methods.length === 0) throw new Error(`Route "${path}" has no methods`);
  }
  return config;
}
