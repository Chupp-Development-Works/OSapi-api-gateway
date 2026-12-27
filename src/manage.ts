import { createKey, hashKey, now } from "./access.ts";
import { parseAddress, PUBLIC_ADDRESS } from "./address.ts";
import { MAX_BACKENDS, parseBackend, type Backend } from "./backends.ts";
import { METHODS, type Access, type GatewayConfig, type Route } from "./config.ts";
import { addDomain } from "./domains.ts";
import { rangeProblem } from "./ip.ts";
import { verifyAccessJwt } from "./jwt.ts";
import { createPageToken, hasPageToken, opensInTab } from "./page.ts";
import { gatewayError, HOME_CHECK, homeSecret, proxyToHome, type Env } from "./proxy.ts";
import { matchRoute } from "./router.ts";
import { forget, placeRoute, readRules, routeId, saveBackends, saveContainer, saveDomains, saveRoutes, toId } from "./routes.ts";
import { withTables } from "./schema.ts";
import { isNewer, latestVersion, version } from "./update.ts";
import { createViewToken, VIEW_MINUTES, VIEW_PARAM } from "./view.ts";

const MAX_DAYS = 3650;
const ACTIVITY_KEPT = 200;

export interface Files {
  page: string;
  docs: string;
  font: ArrayBuffer;
  cloudflare: ArrayBuffer;
}

/** The round button in the manager shows how you signed in. */
interface Account {
  provider: "cloudflare" | "local";
  name: string;
}

// These settings are typed by hand, and Cloudflare itself shows them as full URLs.
const bareHost = (value = "") => value.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/+$/, "");

/**
 * MANAGE_HOST is an address of its own, or a path on your API's, such as
 * "api.example.com/manage". Null means the manager isn't on this hostname at all.
 */
export function managerAt({ hostname, pathname }: URL, env: Env): { base: string; isHere: boolean } | null {
  const [host, ...path] = bareHost(env.MANAGE_HOST).split("/");
  if (!host || hostname !== host) return null;
  const base = path.length ? `/${path.join("/")}` : "";
  return { base, isHere: base === "" || pathname === base || pathname.startsWith(`${base}/`) };
}

export async function handleManage(request: Request, env: Env, cfg: GatewayConfig, files: Files): Promise<Response> {
  const url = new URL(request.url);
  const account = await signedIn(request, url, env);
  if (!account) return gatewayError(403, "sign_in_required");

  const base = managerAt(url, env)?.base ?? "";
  const path = url.pathname.slice(base.length) || "/";
  const [, section, collection, id, extra] = path.split("/");
  if (request.method === "GET" && path === "/font.woff2") return file(files.font, "font/woff2");
  if (request.method === "GET" && path === "/cloudflare.png") return file(files.cloudflare, "image/png");
  await withTables(env.DB);
  if (request.method === "GET" && path === "/") {
    if (!opensInTab(request)) return gatewayError(403, "open_this_in_a_browser_tab");
    const token = await createPageToken(env.DB, account.name);
    return html(files.page.replace("__DOCS__", () => files.docs).replaceAll("__BASE__", base).replace("__TOKEN__", token));
  }
  if (section !== "api" || extra !== undefined) return gatewayError(404, "not_found");
  if (!(await hasPageToken(request, env.DB, account.name))) return gatewayError(401, "page_expired");

  if (request.method === "GET" && id === undefined) {
    if (collection === "state") return state(request, env, cfg, account);
    if (collection === "home") return homeStatus(request, env, cfg);
    if (collection === "update") {
      const latest = await latestVersion();
      return json({ latest, isOld: latest !== null && isNewer(latest, version) });
    }
  }

  // The Access session cookie is sent on requests started by other sites too.
  if (request.headers.get("origin") !== url.origin) return gatewayError(403, "wrong_origin");

  const log = (what: string) => logActivity(env.DB, account.name, what);
  if (request.method === "POST" && id === undefined) {
    const input = await request.json().catch(() => null);
    if (!input || typeof input !== "object") return invalid("Send a JSON object.");
    if (collection === "keys") return addKey(input as Record<string, unknown>, env, cfg, log);
    if (collection === "ips") return addIp(input as Record<string, unknown>, env, log);
    if (collection === "routes") return saveRoute(input as Record<string, unknown>, base, env, cfg, log);
    if (collection === "container") return connect(input as Record<string, unknown>, url, env, cfg, log);
    if (collection === "backends") return saveBackend(input as Record<string, unknown>, env, cfg, log);
    if (collection === "domains") {
      const { domains } = await readRules(env.DB, cfg);
      const result = addDomain(domains, text((input as Record<string, unknown>).domain, 300) ?? "");
      if (typeof result === "string") return invalid(result);
      await saveDomains(env.DB, result.domains);
      await log(`Allowed the domain ${result.added}`);
      return json({ ok: true }, 201);
    }
    if (collection === "address") return saveAddress(input as Record<string, unknown>, env, log);
    if (collection === "view") return viewLink(input as Record<string, unknown>, env, cfg, log);
  }
  if (request.method === "DELETE" && id) {
    if (collection === "keys") {
      const gone = await env.DB.prepare("DELETE FROM service_keys WHERE id = ? RETURNING name").bind(id).first<{ name: string }>();
      if (gone) {
        await forget(env.DB, (await readRules(env.DB, cfg)).routes, "keys", id);
        await log(`Revoked the key for ${gone.name}`);
      }
      return gone ? json({ ok: true }) : gatewayError(404, "not_found");
    }
    if (collection === "domains") {
      const { domains } = await readRules(env.DB, cfg);
      const gone = domains.find((d) => toId(d) === id);
      if (!gone) return gatewayError(404, "not_found");
      await saveDomains(env.DB, domains.filter((d) => d !== gone));
      await log(`Removed the domain ${gone}`);
      return json({ ok: true });
    }
    if (collection === "routes") {
      const { routes, backends } = await readRules(env.DB, cfg);
      const gone = routes.find((r) => routeId(r) === id);
      if (!gone) return gatewayError(404, "not_found");
      await saveRoutes(env.DB, routes.filter((r) => r !== gone));
      await log(`Removed the route ${describe(gone, backends)}`);
      return json({ ok: true });
    }
    if (collection === "backends") {
      const { routes, backends } = await readRules(env.DB, cfg);
      const gone = backends.find((b) => b.id === id);
      if (!gone) return gatewayError(404, "not_found");
      // Without this, those routes would quietly go somewhere else, or stop working.
      const used = routes.filter((r) => r.backend === id).map((r) => r.path);
      if (used.length) return invalid(`${used.join(", ")} still ${used.length === 1 ? "uses" : "use"} it. Send ${used.length === 1 ? "that route" : "those routes"} somewhere else first.`);
      await saveBackends(env.DB, backends.filter((b) => b !== gone));
      await log(`Removed the backend ${gone.name} (${bareAddress(gone)})`);
      return json({ ok: true });
    }
    if (collection === "ips") {
      const gone = await env.DB.prepare("DELETE FROM allowed_ips WHERE id = ? RETURNING range, label").bind(id).first<{ range: string; label: string }>();
      if (gone) {
        await forget(env.DB, (await readRules(env.DB, cfg)).routes, "ips", id);
        await log(`Removed the IP ${gone.range} (${gone.label})`);
      }
      return gone ? json({ ok: true }) : gatewayError(404, "not_found");
    }
  }
  return gatewayError(404, "not_found");
}

async function signedIn(request: Request, url: URL, env: Env): Promise<Account | null> {
  // Cloudflare never routes a request for "localhost", so this only happens in local development.
  if (url.hostname === "localhost") return { provider: "local", name: "Local testing" };
  const team = bareHost(env.MANAGE_TEAM).replace(/\.cloudflareaccess\.com$/, "");
  const aud = env.MANAGE_AUD?.trim();
  if (!team || !aud) {
    console.error("MANAGE_TEAM and MANAGE_AUD are not set");
    return null;
  }
  // Checked here as well, so a removed Access application locks the manager instead of opening it.
  const token = request.headers.get("cf-access-jwt-assertion");
  const name = token ? await verifyAccessJwt(token, team, aud) : null;
  return name ? { provider: "cloudflare", name } : null;
}

async function state(request: Request, env: Env, cfg: GatewayConfig, account: Account): Promise<Response> {
  const { routes, domains, backends, container } = await readRules(env.DB, cfg);
  const [keys, ips, events, activity, address] = await env.DB.batch([
    env.DB.prepare("SELECT id, name, paths, created_at, last_used_at FROM service_keys ORDER BY created_at DESC"),
    env.DB.prepare("SELECT id, range, label, created_at, expires_at FROM allowed_ips ORDER BY created_at DESC"),
    env.DB.prepare("SELECT at, kind, method, path, ip FROM events ORDER BY id DESC LIMIT 200"),
    env.DB.prepare("SELECT at, who, what FROM activity ORDER BY id DESC LIMIT 50"),
    env.DB.prepare(PUBLIC_ADDRESS),
  ]);
  return json({
    account,
    version,
    yourIp: request.headers.get("cf-connecting-ip"),
    routes: routes.map((r) => ({ id: routeId(r), path: r.path, methods: r.methods, access: r.access ?? "private", keys: r.keys ?? null, ips: r.ips ?? null, backend: r.backend ?? null })),
    backends: backends.map((b) => ({ ...b, address: bareAddress(b) })),
    // Without a connection to OSapi Home, there is nothing that can send calls to a backend.
    connected: Boolean(homeSecret(env, container)),
    container: container ? new URL(container.address).host : null,
    domains: domains.map((domain) => ({ id: toId(domain), domain })),
    keys: (keys!.results as { paths: string }[]).map((k) => ({ ...k, paths: JSON.parse(k.paths) })),
    ips: ips!.results,
    events: events!.results,
    activity: activity!.results,
    address: (address!.results as { origin: string }[])[0]?.origin ?? null,
  });
}

async function homeStatus(request: Request, env: Env, cfg: GatewayConfig): Promise<Response> {
  const started = Date.now();
  const { backends, container } = await readRules(env.DB, cfg);
  const connected = Boolean(homeSecret(env, container));
  // Any answer from home, a 404 included, proves the tunnel and the API are up.
  const probe = new Request(new URL("/", request.url), { method: "GET" });
  const { response, problem } = await proxyToHome(probe, env, cfg.timeoutMs, "manager", connected ? HOME_CHECK : undefined, container);
  const ms = Date.now() - started;
  const misconfigured = response.status === 500 && (await response.clone().text()).includes("gateway_misconfigured");
  // A reverse proxy that sends every call back to the same address also answers, but
  // nothing gets through. With a cookie it can be a normal first visit instead.
  const loops = response.headers.get("location") === probe.url && !response.headers.has("set-cookie");
  await response.body?.cancel();
  return json({
    state: problem ?? (misconfigured ? "gateway_misconfigured" : loops ? "home_redirects" : "online"),
    status: response.status,
    ms,
    // Asks every backend for its front page. Any answer means it's running.
    backends: connected && !problem && !misconfigured ? await Promise.all(backends.map(async (backend) => {
      const answer = await proxyToHome(probe, env, cfg.timeoutMs, "manager", backend, container);
      await answer.response.body?.cancel();
      return { id: backend.id, online: !answer.problem };
    })) : [],
  });
}

type Log = (what: string) => Promise<void>;

async function addKey(input: Record<string, unknown>, env: Env, cfg: GatewayConfig, log: Log): Promise<Response> {
  const name = text(input.name, 60);
  if (!name) return invalid("Give the key a name of up to 60 characters.");
  const paths = input.paths;
  const { routes } = await readRules(env.DB, cfg);
  const known = new Set(routes.map((r) => r.path));
  if (!Array.isArray(paths) || !paths.every((p) => known.has(p))) return invalid("Choose routes from the list.");

  const key = createKey();
  const id = crypto.randomUUID();
  await env.DB.prepare("INSERT INTO service_keys (id, name, hash, paths, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(id, name, await hashKey(key), JSON.stringify([...new Set(paths)]), now())
    .run();
  // A route picked by name has to let the new service in, also when it only allows some.
  if (routes.some((r) => r.keys && paths.includes(r.path))) {
    await saveRoutes(env.DB, routes.map((r) => (r.keys && paths.includes(r.path) ? { ...r, keys: [...r.keys, id] } : r)));
  }
  await log(`Made a key for ${name}`);
  return json({ key }, 201);
}

async function addIp(input: Record<string, unknown>, env: Env, log: Log): Promise<Response> {
  const label = text(input.label, 60);
  if (!label) return invalid("Give the address a label of up to 60 characters.");
  const range = text(input.range, 60)?.toLowerCase() ?? "";
  const problem = rangeProblem(range);
  if (problem) return invalid(problem);
  const days = input.days;
  if (days !== null && !(Number.isInteger(days) && (days as number) > 0 && (days as number) <= MAX_DAYS)) {
    return invalid("Choose how long to allow it.");
  }
  const expires = days === null ? null : now() + (days as number) * 86400;

  // Adding the same address again updates it, which is how an expiry gets extended.
  await env.DB.prepare(
    `INSERT INTO allowed_ips (id, range, label, created_at, expires_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (range) DO UPDATE SET label = excluded.label, expires_at = excluded.expires_at`,
  ).bind(crypto.randomUUID(), range, label, now(), expires).run();
  await log(`Allowed the IP ${range} (${label})`);
  return json({ ok: true }, 201);
}

const ACCESS_NAMES: Record<Access, string> = { private: "allowed IP or key", key: "key only", public: "anyone" };
const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
const describe = (r: Route, backends: Backend[]) => {
  const to = backends.find((b) => b.id === r.backend);
  const only = [r.keys && count(r.keys.length, "service"), r.ips && count(r.ips.length, "IP"), to && `to ${to.name}`].filter(Boolean);
  return `${r.path} (${[r.methods.join(", "), ACCESS_NAMES[r.access ?? "private"], ...only].join(", ")})`;
};

/** Checks a list of ids from the route form. Null means any of them. */
async function chosenIds(value: unknown, db: D1Database, table: "service_keys" | "allowed_ips"): Promise<string[] | null | undefined> {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value)) return undefined;
  const { results } = await db.prepare(`SELECT id FROM ${table}`).all<{ id: string }>();
  const known = new Set(results.map((row) => row.id));
  return value.every((id) => known.has(id)) ? [...new Set(value as string[])] : undefined;
}

/** Adds a route, or changes the one named by `id`. */
async function saveRoute(input: Record<string, unknown>, base: string, env: Env, cfg: GatewayConfig, log: Log): Promise<Response> {
  const { access, id } = input;
  if (access !== "private" && access !== "key" && access !== "public") return invalid("Choose who can call it.");
  const chosen = Array.isArray(input.methods) ? input.methods : [];
  if (!chosen.every((m) => METHODS.includes(m))) return invalid("Choose methods from the list.");
  // In a fixed order, so the same route always gets the same id.
  const route: Route = { path: text(input.path, 300) ?? "", methods: METHODS.filter((m) => chosen.includes(m)), access };
  if (base && (route.path === base || route.path.startsWith(`${base}/`))) return invalid(`${base} is where this manager is. Choose another path.`);

  if (access !== "public") {
    const keys = await chosenIds(input.keys, env.DB, "service_keys");
    const ips = access === "private" ? await chosenIds(input.ips, env.DB, "allowed_ips") : [];
    if (keys === undefined || ips === undefined) return invalid("A service or IP you picked is gone. Close this and look again.");
    if (keys?.length === 0 && ips?.length === 0) {
      return invalid(access === "key" ? "Pick at least one service, or nobody can call this." : "Pick at least one service or IP, or nobody can call this.");
    }
    if (keys) route.keys = keys;
    if (ips && access === "private") route.ips = ips;
  }

  const { routes, backends } = await readRules(env.DB, cfg);
  if (input.backend) {
    if (!backends.some((b) => b.id === input.backend)) return invalid("The backend you picked is gone. Close this and look again.");
    route.backend = input.backend as string;
  }
  const before = id ? routes.find((r) => routeId(r) === id) : undefined;
  if (id && !before) return invalid("That route was changed or removed somewhere else. Close this and look again.");
  const placed = placeRoute(routes.filter((r) => r !== before), route);
  if (typeof placed === "string") return invalid(placed);
  await saveRoutes(env.DB, placed, {
    renamed: before && { from: before.path, to: route.path },
    picked: route.keys && { path: route.path, keys: route.keys },
  });
  await log(before ? `Changed the route ${describe(before, backends)} to ${describe(route, backends)}` : `Added the route ${describe(route, backends)}`);
  return json({ ok: true }, before ? 200 : 201);
}

/** Saves where the container is. An empty secret keeps the one from before. */
async function connect(input: Record<string, unknown>, url: URL, env: Env, cfg: GatewayConfig, log: Log): Promise<Response> {
  const local = url.hostname === "localhost";
  if (!env.HOME_NETWORK && !local) return invalid('Cloudflare doesn\'t let OSapi use your network yet. In Docs, under "3. Connect it", see "Give the deploy permission".');
  const parsed = parseBackend(text(input.address, 300) ?? "");
  if (typeof parsed === "string") return invalid(parsed.replace("192.168.1.50:3000", "192.168.1.20:8080"));
  const address = new URL(parsed.address);
  if (address.protocol !== "http:") return invalid("Leave out https://. The tunnel already protects the way there.");
  if (address.hostname.startsWith("127.") && !local) return invalid("Enter the container's IP on your network, not 127.0.0.1. To find it, run: hostname -I");
  // OSapi Home always uses this port, and it's easy to leave out.
  if (!address.port) address.port = "8080";

  const before = (await readRules(env.DB, cfg)).container;
  const secret = text(input.secret, 200) ?? before?.secret;
  if (!secret) return invalid("Paste the secret from your container. To see it, run: cat /etc/osapi/secret");
  if (!/^[\w-]{16,}$/.test(secret)) return invalid("That isn't the whole secret. To see it in your container, run: cat /etc/osapi/secret");
  await saveContainer(env.DB, { address: address.origin, secret });
  await log(`${before ? "Changed the connection to" : "Connected"} the container at ${address.host}`);
  return json({ ok: true });
}

const bareAddress = (b: Backend) => b.address.replace(/^http:\/\//, "");

/** Adds a backend, or changes the one named by `id`. */
async function saveBackend(input: Record<string, unknown>, env: Env, cfg: GatewayConfig, log: Log): Promise<Response> {
  const name = text(input.name, 60);
  if (!name) return invalid("Give the backend a name of up to 60 characters.");
  const parsed = parseBackend(text(input.address, 300) ?? "");
  if (typeof parsed === "string") return invalid(parsed);

  const { backends } = await readRules(env.DB, cfg);
  const before = input.id ? backends.find((b) => b.id === input.id) : undefined;
  if (input.id && !before) return invalid("That backend was removed somewhere else. Close this and look again.");
  const others = backends.filter((b) => b !== before);
  if (others.some((b) => b.name.toLowerCase() === name.toLowerCase())) return invalid("You already have a backend with that name.");
  if (others.length >= MAX_BACKENDS) return invalid(`You can have up to ${MAX_BACKENDS} backends.`);

  const backend: Backend = { id: before?.id ?? crypto.randomUUID(), name, address: parsed.address };
  await saveBackends(env.DB, before ? backends.map((b) => (b === before ? backend : b)) : [...backends, backend]);
  await log(before
    ? `Changed the backend ${before.name} (${bareAddress(before)}) to ${name} (${bareAddress(backend)})`
    : `Added the backend ${name} (${bareAddress(backend)})`);
  return json({ ok: true, id: backend.id }, before ? 200 : 201);
}

async function saveAddress(input: Record<string, unknown>, env: Env, log: Log): Promise<Response> {
  const address = parseAddress(text(input.address, 300) ?? "");
  if (!address) return invalid("Enter an address such as api.example.com.");
  if (managerAt(new URL(address), env)?.base === "" && !address.startsWith("http://")) {
    return invalid("That is the manager's address. Enter the one for your API.");
  }
  await env.DB.prepare("INSERT INTO settings (name, value) VALUES ('address', ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value")
    .bind(address)
    .run();
  await log(`Set the API's address to ${address}`);
  return json({ address });
}

/** A link that opens a route in the browser. Only routes that need a key get a token. */
async function viewLink(input: Record<string, unknown>, env: Env, cfg: GatewayConfig, log: Log): Promise<Response> {
  const row = await env.DB.prepare(PUBLIC_ADDRESS).first<{ origin: string }>();
  if (!row) return invalid("Set your API's address first.");
  const path = text(input.path, 2000);
  if (!path?.startsWith("/")) return invalid("Enter a path that starts with /.");

  // Parts are assigned, not resolved, so a path such as "//evil.example" stays on this host.
  const url = new URL(row.origin);
  const [pathname = "", ...query] = path.split("#")[0]!.split("?");
  url.pathname = pathname;
  url.search = query.join("?");
  url.searchParams.delete(VIEW_PARAM);

  const match = matchRoute((await readRules(env.DB, cfg)).routes, "GET", url.pathname);
  if (match.kind !== "ok") return invalid("No route that can be viewed covers that path.");
  if (match.route.access !== "public") {
    url.searchParams.set(VIEW_PARAM, await createViewToken(env.DB, url.pathname));
    await log(`Opened ${url.pathname} with a ${VIEW_MINUTES}-minute link`);
  }
  return json({ url: url.href });
}

async function logActivity(db: D1Database, who: string, what: string): Promise<void> {
  try {
    await db.batch([
      db.prepare("INSERT INTO activity (at, who, what) VALUES (?, ?, ?)").bind(now(), who, what),
      db.prepare("DELETE FROM activity WHERE id <= (SELECT MAX(id) FROM activity) - ?").bind(ACTIVITY_KEPT),
    ]);
  } catch (error) {
    // The change itself worked, so it must not look like it failed.
    console.error("could not record activity", String(error));
  }
}

const file = (data: ArrayBuffer, type: string) =>
  new Response(data, { headers: { "content-type": type, "cache-control": "private, max-age=86400", "x-content-type-options": "nosniff" } });

function text(value: unknown, max: number): string | null {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed && trimmed.length <= max ? trimmed : null;
}

const invalid = (message: string) => json({ error: "invalid", message }, 422);

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });

function html(page: string): Response {
  const nonce = crypto.randomUUID();
  return new Response(page.replaceAll("__NONCE__", nonce), {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "cross-origin-opener-policy": "same-origin",
      "x-content-type-options": "nosniff",
      "content-security-policy":
        `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; ` +
        "img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    },
  });
}
