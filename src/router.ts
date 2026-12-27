import type { Method, Route } from "./config.ts";

export type Match =
  | { kind: "ok" }
  | { kind: "not_found" }
  | { kind: "method_not_allowed"; allow: string[] };

// Home frameworks may decode these after we match, so an encoded separator
// could turn an allowed path into a different one.
const ENCODED_SEPARATOR = /%(?:2f|5c|00|25)/i;

export function matchRoute(routes: Route[], method: string, pathname: string): Match {
  if (ENCODED_SEPARATOR.test(pathname)) return { kind: "not_found" };

  const allowed = new Set<string>();
  for (const route of routes) {
    if (!pathMatches(route.path, pathname)) continue;
    for (const m of route.methods) allowed.add(m);
  }
  if (allowed.size === 0) return { kind: "not_found" };
  if (allowed.has("GET")) allowed.add("HEAD");
  if (allowed.has(method as Method)) return { kind: "ok" };
  return { kind: "method_not_allowed", allow: [...allowed] };
}

function pathMatches(pattern: string, pathname: string): boolean {
  const want = pattern.split("/");
  const have = pathname.split("/");
  const wildcard = want.at(-1) === "*";
  if (wildcard) want.pop();
  if (wildcard ? have.length <= want.length : have.length !== want.length) return false;
  return want.every((part, i) => (part.startsWith(":") ? have[i] !== "" : part === have[i]));
}
