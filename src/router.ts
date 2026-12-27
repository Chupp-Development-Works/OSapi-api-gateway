import type { Route } from "./config.ts";

export type Match =
  | { kind: "ok"; route: Route }
  | { kind: "not_found" }
  | { kind: "method_not_allowed"; allow: string[] };

// Home frameworks may decode these after we match, so an encoded separator
// could turn an allowed path into a different one.
const ENCODED_SEPARATOR = /%(?:2f|5c|00|25)/i;

export function matchRoute(routes: Route[], method: string, pathname: string): Match {
  if (ENCODED_SEPARATOR.test(pathname)) return { kind: "not_found" };

  const allow = new Set<string>();
  for (const route of routes) {
    if (!pathMatches(route.path, pathname)) continue;
    const methods: string[] = route.methods.includes("GET") ? [...route.methods, "HEAD"] : route.methods;
    if (methods.includes(method)) return { kind: "ok", route };
    for (const m of methods) allow.add(m);
  }
  return allow.size === 0 ? { kind: "not_found" } : { kind: "method_not_allowed", allow: [...allow] };
}

export function pathMatches(pattern: string, pathname: string): boolean {
  const want = pattern.split("/");
  const have = pathname.split("/");
  const wildcard = want.at(-1) === "*";
  if (wildcard) want.pop();
  if (wildcard ? have.length <= want.length : have.length !== want.length) return false;
  return want.every((part, i) => (part.startsWith(":") ? have[i] !== "" : part === have[i]));
}
