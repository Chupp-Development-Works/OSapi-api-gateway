import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { defineConfig } from "../src/config.ts";
import { handleGateway } from "../src/gateway.ts";
import { HOME_CHECK, proxyToHome } from "../src/proxy.ts";
import { matchRoute } from "../src/router.ts";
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
const home = createServer((req, res) => { seen = req; reply(req, res); });
let env: { HOME_ORIGIN: string; ACCESS_CLIENT_ID: string; ACCESS_CLIENT_SECRET: string };

before(async () => {
  await new Promise<void>((done) => home.listen(0, "127.0.0.1", done));
  const { port } = home.address() as AddressInfo;
  env = { HOME_ORIGIN: `http://127.0.0.1:${port}`, ACCESS_CLIENT_ID: "id", ACCESS_CLIENT_SECRET: "secret", DB: testDb() } as never;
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
  assert.equal(h["cf-access-client-id"], "id");
  assert.equal(h["cf-access-client-secret"], "secret");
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
    const HOME_NETWORK = { fetch: async (_url: URL, init: RequestInit) => { sent = new Headers(init.headers); return new Response("no", { status: 426 }); } };
    const container = { address: "http://192.168.1.20:8080", secret: "s" };
    const { response } = await proxyToHome(
      new Request("https://site.test/live", { headers: { upgrade: to } }), { ...env, HOME_NETWORK } as never, 300, "public", undefined, container,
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

test("redirects: own host rewritten, Access login reported, others kept", async () => {
  const go = async (location: string) => { reply = (_q, res) => res.writeHead(302, { location }).end(); return call("/api/posts"); };
  assert.equal((await go(`${env.HOME_ORIGIN}/api/posts/1?x=2`)).headers.get("location"), "https://site.test/api/posts/1?x=2");
  assert.equal((await go("https://other.test/")).headers.get("location"), "https://other.test/");
  const denied = await go("https://team.cloudflareaccess.com/cdn-cgi/access/login");
  assert.equal(denied.status, 502);
  assert.deepEqual(await denied.json(), { error: "home_auth_failed" });
});

test("home down, tunnel down and slow home all report home_offline", async () => {
  const offline = async (res: Response) => {
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { error: "home_offline" });
  };
  reply = (_req, res) => res.writeHead(530).end("error 1033");
  await offline(await call("/api/posts"));
  reply = () => {};
  await offline(await call("/api/posts"));
  await offline(await handle(new Request("https://site.test/api/posts"), { ...env, HOME_ORIGIN: "http://127.0.0.1:1" } as never, cfg));
});

test("app errors pass through, and slow bodies outlive the timeout", async () => {
  reply = (_req, res) => res.writeHead(500).end("app bug");
  assert.equal((await call("/api/posts")).status, 500);
  reply = (_req, res) => { res.write("a"); setTimeout(() => res.end("b"), 500); };
  assert.equal(await (await call("/api/posts")).text(), "ab");
});

test("refuses to run against a remote home without https or a token", async () => {
  const run = (e: object) => handle(new Request("https://site.test/api/posts"), { DB: testDb(), ...e } as never, cfg);
  assert.equal((await run({ HOME_ORIGIN: "https://home.test" })).status, 500);
  assert.equal((await run({ ...env, HOME_ORIGIN: "http://home.test" })).status, 500);
  assert.equal((await run({})).status, 500);
  assert.equal((await run({ ...env, HOME_ORIGIN: "" })).status, 500);
  assert.equal((await run({ ...env, HOME_ORIGIN: "later" })).status, 500);
});

test("OSapi Home: its own trouble is told apart from a backend's answer", async () => {
  const backend = { id: "1", name: "Casino", address: "http://192.168.1.50:3000" };
  const ask = async (status: number, headers: Record<string, string> = {}, to: typeof backend | typeof HOME_CHECK | null = backend) => {
    reply = (_req, res) => res.writeHead(status, headers).end("body");
    const { response, problem } = await proxyToHome(new Request("https://site.test/casino/x?osapi_token=t&a=1"), { ...env, HOME_SECRET: "s" } as never, 300, "public", to ?? undefined);
    return { status: response.status, problem, text: await response.text(), headers: response.headers };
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
  assert.equal((await ask(301, { location: `${env.HOME_ORIGIN}/casino/x` })).problem, "home_part_missing");
  assert.equal((await ask(302, { location: "https://team.cloudflareaccess.com/x" })).problem, "home_auth_failed");
  assert.equal((await ask(302, { ...home, location: "http://192.168.1.50:3000/login" })).headers.get("location"), "https://site.test/login");
  assert.equal((await ask(200, {}, null)).problem, undefined, "without a backend, any API will do");

  assert.equal((await ask(200, home, HOME_CHECK)).problem, undefined);
  assert.equal(seen!.headers["x-osapi-check"], "home");
  assert.equal(seen!.headers["x-osapi-backend"], undefined);
});
