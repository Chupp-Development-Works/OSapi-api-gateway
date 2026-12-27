import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { defineConfig } from "../src/config.ts";
import { handleGateway } from "../src/gateway.ts";
import { HOME_CHECK, proxyToHome } from "../src/proxy.ts";
import { matchRoute } from "../src/router.ts";
import { saveContainer } from "../src/routes.ts";
import { withTables } from "../src/schema.ts";
import { testDb } from "./d1.ts";

const handle = (req: Request, env: never, config: typeof cfg) => handleGateway(req, env, config, () => {});

const cfg = defineConfig({
  timeoutMs: 300,
  routes: [
    { path: "/api/posts", methods: ["GET", "POST"], access: "public" },
    { path: "/api/posts/:id", methods: ["GET"], access: "public" },
    { path: "/api/files/*", methods: ["GET"], access: "public" },
    { path: "/*", methods: ["DELETE"], access: "public" },
  ],
});

let reply: (req: IncomingMessage, res: ServerResponse) => void;
let seen: IncomingMessage | undefined;
// Every answer that comes through the container is marked.
const home = createServer((req, res) => { seen = req; if (marked) res.setHeader("x-osapi-home", "1"); reply(req, res); });
let marked = true;
let container: { address: string; secret: string };
let env: { DB: ReturnType<typeof testDb> };
/** An OSapi that is connected to a container at that address. */
async function connectedTo(address: string) {
  const DB = testDb();
  await withTables(DB as never);
  await saveContainer(DB as never, { address, secret: "s3cret" });
  return { DB };
}

before(async () => {
  await new Promise<void>((done) => home.listen(0, "127.0.0.1", done));
  const { port } = home.address() as AddressInfo;
  container = { address: `http://127.0.0.1:${port}`, secret: "s3cret" };
  env = await connectedTo(container.address);
});
after(() => { home.closeAllConnections(); home.close(); });

const call = (path: string, init?: RequestInit) => handle(new Request(`https://site.test${path}`, init), env as never, cfg);

test("routes: exact, parameter, wildcard and method", () => {
  const kind = (m: string, p: string) => matchRoute(cfg.routes.slice(0, 3), m, p).kind;
  assert.equal(kind("GET", "/api/posts"), "ok");
  assert.equal(kind("HEAD", "/api/posts"), "ok");
  assert.equal(kind("GET", "/api/posts/7"), "ok");
  assert.equal(kind("GET", "/api/files/a/b"), "ok");
  assert.equal(kind("PUT", "/api/posts"), "method_not_allowed");
  for (const p of ["/api/posts/", "/api/posts/7/x", "/api/files", "/api/admin", "/api/files/..%2fadmin", "/api/files/%252e"]) {
    assert.equal(kind("GET", p), "not_found", p);
  }
});

test("bad config is rejected", () => {
  const bad = (path: string) => () => defineConfig({ timeoutMs: 1, routes: [{ path, methods: ["GET"] }] });
  assert.throws(bad("api"));
  assert.throws(bad("/a*"));
  assert.throws(bad("/*/a"));
});

test("unlisted paths never reach home", async () => {
  seen = undefined;
  assert.equal((await call("/api/admin")).status, 405);
  assert.equal((await call("/api/files/../admin")).status, 405);
  assert.equal(seen, undefined);
});

test("forwards body and query, replaces forged headers", async () => {
  let body = "";
  reply = async (req, res) => { for await (const c of req) body += c; res.writeHead(201).end("made"); };
  const res = await call("/api/posts?a=1", {
    method: "POST",
    body: "hello",
    headers: {
      "cf-access-client-id": "forged", "cf-access-jwt-assertion": "forged",
      "x-forwarded-for": "6.6.6.6", "x-forwarded-user": "admin", "x-real-ip": "6.6.6.6",
      "cf-connecting-ip": "1.2.3.4", cookie: "CF_Authorization=x; sid=ok",
    },
  });
  assert.equal(res.status, 201);
  assert.equal(await res.text(), "made");
  assert.equal(body, "hello");
  assert.equal(seen!.url, "/api/posts?a=1");
  const h = seen!.headers;
  assert.equal(h["cf-access-client-id"], undefined);
  assert.equal(h["x-osapi-secret"], "s3cret");
  assert.equal(h["cf-access-jwt-assertion"], undefined);
  assert.equal(h["x-forwarded-user"], undefined);
  assert.equal(h["x-real-ip"], undefined);
  assert.equal(h["x-forwarded-for"], "1.2.3.4");
  assert.equal(h.cookie, "sid=ok");
});

// Node can't make a 101 answer, so this only covers what is sent.
test("passes on a WebSocket upgrade, and no other kind", async () => {
  const upgrade = async (to: string) => {
    let sent = new Headers();
    const HOME_NETWORK = { fetch: async (_url: URL, init: RequestInit) => { sent = new Headers(init.headers); return new Response("no", { status: 426, headers: { "x-osapi-home": "1" } }); } };
    const container = { address: "http://192.168.1.20:8080", secret: "s" };
    const { response } = await proxyToHome(
      new Request("https://site.test/live", { headers: { upgrade: to } }), { HOME_NETWORK } as never, 300, "public", container,
    );
    assert.equal(response.status, 426, "a refusal is passed on");
    return sent.get("upgrade");
  };
  assert.equal(await upgrade("WebSocket"), "websocket");
  assert.equal(await upgrade("h2c"), null);
});

test("a // path cannot change the host", async () => {
  reply = (_req, res) => res.end("home");
  assert.equal(await (await call("//evil.example/x", { method: "DELETE" })).text(), "home");
  assert.equal(seen!.url, "//evil.example/x");
});

test("drops the Access cookie, keeps the app's cookies", async () => {
  reply = (_req, res) => res.writeHead(200, { "set-cookie": ["CF_Authorization=jwt; Path=/", "sid=1; Path=/", "t=2"] }).end();
  assert.deepEqual((await call("/api/posts")).headers.getSetCookie(), ["sid=1; Path=/", "t=2"]);
});

test("redirects: own host rewritten, others kept", async () => {
  const go = async (location: string) => { reply = (_q, res) => res.writeHead(302, { location }).end(); return call("/api/posts"); };
  assert.equal((await go(`${container.address}/api/posts/1?x=2`)).headers.get("location"), "https://site.test/api/posts/1?x=2");
  assert.equal((await go("https://other.test/")).headers.get("location"), "https://other.test/");
});

test("home down, tunnel down and slow home all report home_offline", async () => {
  const offline = async (res: Response) => {
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { error: "home_offline" });
  };
  marked = false;
  reply = (_req, res) => res.writeHead(530).end("error 1033");
  await offline(await call("/api/posts"));
  marked = true;
  reply = () => {};
  await offline(await call("/api/posts"));
  await offline(await handle(new Request("https://site.test/api/posts"), await connectedTo("http://127.0.0.1:1") as never, cfg));
});

test("app errors pass through, and slow bodies outlive the timeout", async () => {
  reply = (_req, res) => res.writeHead(500).end("app bug");
  assert.equal((await call("/api/posts")).status, 500);
  reply = (_req, res) => { res.write("a"); setTimeout(() => res.end("b"), 500); };
  assert.equal(await (await call("/api/posts")).text(), "ab");
});

test("without a container, or a way to reach it, nothing is sent", async () => {
  const run = (e: object) => handle(new Request("https://site.test/api/posts"), e as never, cfg);
  assert.equal((await run({ DB: testDb() })).status, 500);
  assert.equal((await run(await connectedTo("http://192.168.1.20:8080"))).status, 500);
});

test("the manager is told why the container can't be reached, and callers aren't", async () => {
  const ask = async (error: unknown) => {
    const HOME_NETWORK = { fetch: async () => { throw error; } };
    const { response, reason } = await proxyToHome(new Request("https://site.test/"), { HOME_NETWORK } as never, 300, "manager", { address: "http://192.168.1.20:8080", secret: "s" }, HOME_CHECK);
    assert.deepEqual(await response.json(), { error: "home_offline" });
    return reason;
  };
  assert.equal(await ask(new Error("ProxyError: connection_refused")), "connection_refused");
  assert.equal(await ask(new Error("Error: ProxyError: destination_ip_unroutable (x)")), "destination_ip_unroutable");
  assert.equal(await ask(new Error("internal error")), "unknown");
});

test("OSapi Home: its own trouble is told apart from a backend's answer", async () => {
  const backend = { id: "1", name: "Casino", address: "http://192.168.1.50:3000" };
  const ask = async (status: number, headers: Record<string, string> = {}, to: typeof backend | typeof HOME_CHECK | null = backend) => {
    marked = false;
    reply = (_req, res) => res.writeHead(status, headers).end("body");
    const { response, problem, reason } = await proxyToHome(new Request("https://site.test/casino/x?osapi_token=t&a=1"), env as never, 300, "public", container, to ?? undefined);
    marked = true;
    return { status: response.status, problem, reason, text: await response.text(), headers: response.headers };
  };
  const home = { "x-osapi-home": "1" };
  const fine = await ask(200, home);
  assert.deepEqual([fine.status, fine.text, fine.problem], [200, "body", undefined]);
  assert.equal(fine.headers.get("x-osapi-home"), null, "callers don't see how it works");
  assert.equal(seen!.url, "/casino/x?a=1");

  assert.equal((await ask(502, home)).text, "body", "a 502 from the backend itself is passed on");
  assert.equal((await ask(502)).problem, "home_offline");
  const down = await ask(503, { ...home, "x-osapi-error": "backend_offline" });
  assert.deepEqual([down.status, down.problem, down.text], [503, "backend_offline", '{"error":"backend_offline"}']);
  assert.equal((await ask(403, { ...home, "x-osapi-error": "secret" })).problem, "home_secret_wrong");
  assert.equal((await ask(200)).problem, "home_part_missing");
  assert.equal((await ask(301, { location: `${container.address}/casino/x` })).problem, "home_part_missing");
  const refused = await ask(403, { ...home, "x-osapi-error": "address", "x-osapi-seen": "192.168.1.9" });
  assert.deepEqual([refused.problem, refused.reason, refused.text], ["home_not_allowed", "192.168.1.9", '{"error":"home_not_allowed"}']);
  assert.equal((await ask(302, { ...home, location: "https://team.cloudflareaccess.com/x" })).problem, undefined, "a backend may have its own login");
  assert.equal((await ask(302, { ...home, location: "http://192.168.1.50:3000/login" })).headers.get("location"), "https://site.test/login");
  assert.equal((await ask(200, {}, null)).problem, "home_part_missing", "also without a backend");
  assert.equal(seen!.headers["x-osapi-secret"], "s3cret");

  assert.equal((await ask(200, home, HOME_CHECK)).problem, undefined);
  assert.equal(seen!.headers["x-osapi-check"], "home");
  assert.equal(seen!.headers["x-osapi-backend"], undefined);
});
