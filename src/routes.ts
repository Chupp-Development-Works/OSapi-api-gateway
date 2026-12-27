import type { Backend } from "./backends.ts";
import { covers, routeProblem, type GatewayConfig, type Route } from "./config.ts";
import type { Container } from "./proxy.ts";
import { withTables } from "./schema.ts";

const FRESH_FOR_MS = 10_000;
const MAX_ROUTES = 200;

export interface Rules {
  routes: Route[];
  /** Websites whose pages may call the API. Empty means OSapi leaves that to your API. */
  domains: string[];
  backends: Backend[];
  container?: Container;
}

const cache = new WeakMap<D1Database, { rules: Rules; at: number }>();

/** What was saved in the manager. The routes come from gateway.config.ts until any are saved. */
export async function readRules(db: D1Database, cfg: GatewayConfig): Promise<Rules> {
  const { results } = await (await withTables(db))
    .prepare("SELECT name, value FROM settings WHERE name IN ('routes', 'domains', 'backends', 'container')")
    .all<{ name: string; value: string }>();
  const saved = Object.fromEntries(results.map((row) => [row.name, JSON.parse(row.value)])) as Partial<Rules>;
  const rules = { routes: saved.routes ?? cfg.routes, domains: saved.domains ?? [], backends: saved.backends ?? [], container: saved.container };
  cache.set(db, { rules, at: Date.now() });
  return rules;
}

/**
 * For the gateway: remembers them for a few seconds, so that not every call waits for
 * the database. When it can't be read, the last known rules keep working. Without any,
 * this throws, because the file could open something that was closed in the manager.
 */
export async function currentRules(db: D1Database, cfg: GatewayConfig): Promise<Rules> {
  const known = db && cache.get(db);
  if (known && Date.now() - known.at < FRESH_FOR_MS) return known.rules;
  try {
    return await readRules(db, cfg);
  } catch (error) {
    if (!known) throw error;
    console.error("using the last known rules", String(error));
    return known.rules;
  }
}

const SAVE = "INSERT INTO settings (name, value) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value";

export async function saveDomains(db: D1Database, domains: string[]): Promise<void> {
  await db.prepare(SAVE).bind("domains", JSON.stringify(domains)).run();
  cache.delete(db);
}

export async function saveBackends(db: D1Database, backends: Backend[]): Promise<void> {
  await db.prepare(SAVE).bind("backends", JSON.stringify(backends)).run();
  cache.delete(db);
}

/** The secret is kept here too. The manager never shows it again. */
export async function saveContainer(db: D1Database, container: Container): Promise<void> {
  await db.prepare(SAVE).bind("container", JSON.stringify(container)).run();
  cache.delete(db);
}

/** A name for a route or domain that is safe in a URL. */
export const toId = (text: string) => btoa(text).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

/** Two routes can share a path if their methods differ, so both are in the name. */
export const routeId = ({ path, methods }: Route) => toId(`${methods.join(",")} ${path}`);

/**
 * Puts a route where the first match is always the most specific one, and leaves the
 * order of the others alone. Returns the new list, or why it can't be added.
 */
export function placeRoute(routes: Route[], route: Route): Route[] | string {
  const problem = routeProblem(route);
  if (problem) return problem;
  if (routes.length >= MAX_ROUTES) return `You can have up to ${MAX_ROUTES} routes.`;

  const broader = routes.findIndex((other) => covers(other, route));
  const at = broader === -1 ? routes.length : broader;
  const narrower = routes.findLastIndex((other) => covers(route, other));
  if (narrower >= at) return `${routes[narrower]!.path} already covers that path and method. Edit that one instead.`;
  return routes.toSpliced(at, 0, route);
}

interface KeyChanges {
  /** Keys limited to a path that was renamed move along. */
  renamed?: { from: string; to: string };
  /** Services picked for a route have to be allowed to use it. */
  picked?: { path: string; keys: string[] };
}

export async function saveRoutes(db: D1Database, routes: Route[], { renamed, picked }: KeyChanges = {}): Promise<void> {
  const statements = [db.prepare(SAVE).bind("routes", JSON.stringify(routes))];
  const moves = renamed && renamed.from !== renamed.to && !routes.some((r) => r.path === renamed.from);
  if (moves || picked?.keys.length) {
    const { results } = await db.prepare("SELECT id, paths FROM service_keys").all<{ id: string; paths: string }>();
    for (const key of results) {
      const before: string[] = JSON.parse(key.paths);
      // An empty list means every route, so there is nothing to add to it.
      if (before.length === 0) continue;
      const after = new Set(before.map((p) => (moves && p === renamed.from ? renamed.to : p)));
      if (picked?.keys.includes(key.id)) after.add(picked.path);
      if (JSON.stringify([...after]) !== key.paths) {
        statements.push(db.prepare("UPDATE service_keys SET paths = ? WHERE id = ?").bind(JSON.stringify([...after]), key.id));
      }
    }
  }
  await db.batch(statements);
  cache.delete(db);
}

/**
 * Takes a removed service or IP out of every route. A list that ends up empty stays
 * empty: the route then lets none of them in, instead of all of them.
 */
export async function forget(db: D1Database, routes: Route[], list: "keys" | "ips", id: string): Promise<void> {
  if (!routes.some((r) => r[list]?.includes(id))) return;
  await saveRoutes(db, routes.map((r) => (r[list] ? { ...r, [list]: r[list].filter((x) => x !== id) } : r)));
}
