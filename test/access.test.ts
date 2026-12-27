import assert from "node:assert/strict";
import { after, before, beforeEach, mock, test } from "node:test";
import { defineConfig, type Route } from "../src/config.ts";
import { handleGateway } from "../src/gateway.ts";
import { ipInRange, rangeProblem } from "../src/ip.ts";
import { handleManage, isManageHost } from "../src/manage.ts";
import { parseAddress, PUBLIC_ADDRESS, rememberAddress } from "../src/address.ts";
import { isNewer } from "../src/update.ts";
import { testDb } from "./d1.ts";

const cfg = defineConfig({
  timeoutMs: 1000,
  routes: [
    { path: "/api/open", methods: ["GET"], access: "public" },
    { path: "/api/secret", methods: ["GET"], access: "key" },
    { path: "/api/*", methods: ["GET"] },
  ],
});

const TEAM = "team";
const AUD = "aud-1";
const MANAGE = "https://manage.test";
let db: ReturnType<typeof testDb>;
let env: never;
let forwarded: Headers | undefined;
let pending: Promise<unknown>[] = [];
let signing: CryptoKeyPair;
let certs: unknown;

before(async () => {
  const alg = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) };
  signing = await crypto.subtle.generateKey(alg, true, ["sign", "verify"]) as CryptoKeyPair;
  certs = { keys: [{ ...(await crypto.subtle.exportKey("jwk", signing.publicKey)), kid: "k1" }] };
  mock.method(globalThis, "fetch", async (url: URL | string, init?: RequestInit) => {
    if (String(url) === `https://${TEAM}.cloudflareaccess.com/cdn-cgi/access/certs`) return Response.json(certs);
    forwarded = new Headers(init?.headers);
    return new Response("from home");
  });
});
after(() => mock.restoreAll());
beforeEach(() => {
  db = testDb();
  forwarded = undefined;
  env = { DB: db, HOME_ORIGIN: "http://127.0.0.1:1", MANAGE_TEAM: TEAM, MANAGE_AUD: AUD } as never;
});

async function call(path: string, headers: Record<string, string> = {}) {
  const res = await handleGateway(new Request(`https://api.test${path}`, { headers }), env, cfg, (w) => pending.push(w));
  await Promise.all(pending.splice(0));
  return res;
}

const b64 = (data: string | ArrayBuffer) => Buffer.from(data as string).toString("base64url");
async function jwt(claims: object = {}, header: object = {}) {
  const body = { aud: [AUD], iss: `https://${TEAM}.cloudflareaccess.com`, exp: Date.now() / 1000 + 300, email: "me@test", ...claims };
  const signed = `${b64(JSON.stringify({ alg: "RS256", kid: "k1", ...header }))}.${b64(JSON.stringify(body))}`;
  return `${signed}.${b64(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", signing.privateKey, new TextEncoder().encode(signed)))}`;
}
async function manage(method: string, path: string, body?: object, headers: Record<string, string> = {}) {
  return handleManage(new Request(MANAGE + path, {
    method,
    body: body && JSON.stringify(body),
    headers: { "cf-access-jwt-assertion": await jwt(), origin: MANAGE, ...headers },
  }), env, cfg, files);
}
const files = { page: "<p>__NONCE__</p>", font: new ArrayBuffer(4), cloudflare: new ArrayBuffer(4) };
const newKey = async (paths: string[] = []) =>
  ((await (await manage("POST", "/api/keys", { name: "bot", paths })).json()) as { key: string }).key;

test("without a key or allowed IP only public routes open", async () => {
  assert.equal((await call("/api/open")).status, 200);
  for (const path of ["/api/secret", "/api/other"]) {
    forwarded = undefined;
    assert.equal((await call(path, { "cf-connecting-ip": "1.2.3.4", "x-osapi-key": "osapi_nope" })).status, 403);
    assert.equal(forwarded, undefined, "must not reach home");
  }
  const events = db.sqlite.prepare("SELECT kind, path, ip FROM events").all();
  assert.equal(events.length, 2);
  assert.deepEqual({ ...events[0] }, { kind: "access_denied", path: "/api/secret", ip: "1.2.3.4" });
});

test("a key works, never reaches home, and stops after it is revoked", async () => {
  const key = await newKey();
  assert.equal((await call("/api/secret", { "x-osapi-key": key, "x-osapi-client": "forged" })).status, 200);
  assert.equal(forwarded!.get("x-osapi-key"), null);
  assert.match(forwarded!.get("x-osapi-client")!, /^key:/);
  const row = db.sqlite.prepare("SELECT * FROM service_keys").get() as { id: string; hash: string; last_used_at: number };
  assert.ok(!JSON.stringify(row).includes(key), "the key itself must not be stored");
  assert.ok(row.last_used_at > 0);
  assert.equal((await manage("DELETE", `/api/keys/${row.id}`)).status, 200);
  assert.equal((await call("/api/secret", { "x-osapi-key": key })).status, 403);
});

test("a limited key only opens its routes", async () => {
  const key = await newKey(["/api/secret"]);
  assert.equal((await call("/api/secret", { "x-osapi-key": key })).status, 200);
  assert.equal((await call("/api/other", { "x-osapi-key": key })).status, 403);
});

test("an allowed IP opens private routes, not key routes, until it expires", async () => {
  assert.equal((await manage("POST", "/api/ips", { range: "203.0.113.0/24", label: "office", days: 1 })).status, 201);
  const from = { "cf-connecting-ip": "203.0.113.9" };
  assert.equal((await call("/api/other", from)).status, 200);
  assert.equal((await call("/api/secret", from)).status, 403);
  assert.equal((await call("/api/other", { "cf-connecting-ip": "203.0.114.9" })).status, 403);
  assert.equal((await call("/api/other", { "x-forwarded-for": "203.0.113.9" })).status, 403);
  db.sqlite.exec("UPDATE allowed_ips SET expires_at = 1");
  assert.equal((await call("/api/other", from)).status, 403);
});

test("a database failure closes everything except public routes", async () => {
  env = { HOME_ORIGIN: "http://127.0.0.1:1", DB: { prepare() { throw new Error("down"); } } } as never;
  assert.equal((await call("/api/other", { "cf-connecting-ip": "1.1.1.1" })).status, 500);
  assert.equal((await call("/api/open")).status, 200);
});

test("tables are created on first use, and a failed attempt is retried", async () => {
  const flaky = testDb();
  const batch = flaky.batch;
  flaky.batch = () => Promise.reject(new Error("not yet"));
  env = { HOME_ORIGIN: "http://127.0.0.1:1", DB: flaky } as never;
  assert.equal((await call("/api/other")).status, 500);
  flaky.batch = batch;
  assert.equal((await call("/api/other")).status, 403);
  env = { HOME_ORIGIN: "http://127.0.0.1:1" } as never;
  assert.equal((await call("/api/other")).status, 500, "no database at all stays closed");
});

test("ip ranges", () => {
  assert.ok(ipInRange("10.1.2.3", "10.1.0.0/16"));
  assert.ok(!ipInRange("10.2.0.0", "10.1.0.0/16"));
  assert.ok(ipInRange("255.255.255.255", "255.255.255.255"));
  assert.ok(ipInRange("2001:db8::1", "2001:0DB8:0:0::/64"));
  assert.ok(ipInRange("2001:db8:0:0:ffff::1", "2001:db8::/64"));
  assert.ok(!ipInRange("2001:db8:0:1::1", "2001:db8::/64"));
  assert.ok(ipInRange("::1", "::1"));
  assert.ok(!ipInRange("1.2.3.4", "2001:db8::/32"));
  for (const ok of ["1.2.3.4", "10.0.0.0/16", "2001:db8::/32"]) assert.equal(rangeProblem(ok), null, ok);
  for (const bad of ["", "1.2.3", "256.1.1.1", "1.2.3.4/33", "1.2.3.4/", "1.2.3.4/8/8", "0.0.0.0/0", "::/0", "a]b", "example.com",
    "2a06:98c0:3600::103", "2a06:98c0:3600::/48"]) assert.ok(rangeProblem(bad), bad);
});

test("a broad route above a stricter one is rejected", () => {
  const make = (...routes: Route[]) => () => defineConfig({ timeoutMs: 1, routes });
  const get = (path: string): Route => ({ path, methods: ["GET"] });
  assert.throws(make(get("/api/*"), get("/api/secret")), /hidden by/);
  assert.throws(make(get("/api/:id"), get("/api/secret")), /hidden by/);
  assert.throws(make(get("/api/*"), get("/api/files/*")), /hidden by/);
  assert.doesNotThrow(make(get("/api/secret"), get("/api/:id"), get("/api/*")));
  assert.doesNotThrow(make(get("/api/*"), { path: "/api/secret", methods: ["POST"] }));
});

test("the manager only accepts a valid Access token", async () => {
  const status = async (token?: string) =>
    (await handleManage(new Request(`${MANAGE}/api/state`, { headers: token ? { "cf-access-jwt-assertion": token } : {} }), env, cfg, files)).status;
  assert.equal(await status(await jwt()), 200);
  assert.equal(await status(), 403);
  assert.equal(await status("a.b.c"), 403);
  assert.equal(await status(await jwt({ aud: ["other"] })), 403);
  assert.equal(await status(await jwt({ iss: "https://evil.cloudflareaccess.com" })), 403);
  assert.equal(await status(await jwt({ exp: 1 })), 403);
  assert.equal(await status(await jwt({ exp: undefined })), 403);
  assert.equal(await status(await jwt({}, { alg: "none" })), 403);
  assert.equal(await status(await jwt({}, { kid: "unknown" })), 403);
  const [head, , sig] = (await jwt()).split(".");
  assert.equal(await status(`${head}.${b64(JSON.stringify({ aud: AUD, exp: 9e9, iss: `https://${TEAM}.cloudflareaccess.com` }))}.${sig}`), 403);
  env = { DB: db, MANAGE_TEAM: ` https://${TEAM}.cloudflareaccess.com/ `, MANAGE_AUD: `${AUD} ` } as never;
  assert.equal(await status(await jwt()), 200, "a pasted team URL works too");
  for (const blank of [{}, { MANAGE_TEAM: "", MANAGE_AUD: "" }, { MANAGE_TEAM: TEAM, MANAGE_AUD: " " }, { MANAGE_TEAM: "later", MANAGE_AUD: "later" }]) {
    env = { DB: db, ...blank } as never;
    assert.equal(await status(await jwt()), 403, "missing settings mean locked");
  }
});

test("only the manager's own hostname opens it", () => {
  const is = (host: string, value?: string) => isManageHost(host, { MANAGE_HOST: value } as never);
  assert.ok(is("manage.test", "manage.test"));
  assert.ok(is("manage.test", " https://Manage.test/ "));
  assert.ok(!is("api.test", "manage.test"));
  assert.ok(!is("osapi.me.workers.dev", "manage.test"));
  assert.ok(!is("", ""));
  assert.ok(!is("api.test"));
});

test("changes from another site are refused", async () => {
  assert.equal((await manage("POST", "/api/keys", { name: "x", paths: [] }, { origin: "https://evil.test" })).status, 403);
  assert.equal((await manage("POST", "/api/keys", { name: "x", paths: [] }, { origin: "https://api.test" })).status, 403);
  assert.equal(db.sqlite.prepare("SELECT count(*) AS n FROM service_keys").get()!.n, 0);
});

test("the manager says who signed in and lists what they changed", async () => {
  type State = { account: object; version: string; activity: { who: string; what: string }[] };
  const load = async () => (await (await manage("GET", "/api/state")).json()) as State;
  assert.deepEqual((await load()).account, { provider: "cloudflare", name: "me@test" });
  assert.match((await load()).version, /^\d+\.\d+\.\d+$/);

  await newKey();
  await manage("POST", "/api/ips", { range: "203.0.113.7", label: "Office", days: null });
  const id = (table: string) => (db.sqlite.prepare(`SELECT id FROM ${table}`).get() as { id: string }).id;
  assert.equal((await manage("DELETE", `/api/ips/${id("allowed_ips")}`)).status, 200);
  assert.equal((await manage("DELETE", `/api/keys/${id("service_keys")}`)).status, 200);
  assert.equal((await manage("DELETE", "/api/keys/gone")).status, 404);
  assert.deepEqual((await load()).activity.map((a) => `${a.who}: ${a.what}`), [
    "me@test: Revoked the key for bot",
    "me@test: Removed the IP 203.0.113.7 (Office)",
    "me@test: Allowed the IP 203.0.113.7 (Office)",
    "me@test: Made a key for bot",
  ]);
});

test("the font and icon need a login too", async () => {
  for (const path of ["/font.woff2", "/cloudflare.png"]) {
    assert.equal((await manage("GET", path)).status, 200, path);
    assert.equal((await handleManage(new Request(MANAGE + path), env, cfg, files)).status, 403, path);
  }
});

test("remembers its own address, and prefers your domain", async () => {
  const latest = () => (db.sqlite.prepare(PUBLIC_ADDRESS).get() as { origin: string } | undefined)?.origin;
  const visit = (url: string) => rememberAddress(db as never, new URL(url));
  await visit("https://osapi.me.workers.dev/x?token=1");
  assert.equal(latest(), "https://osapi.me.workers.dev");
  await visit("http://api.test/api/posts");
  assert.equal(latest(), "https://api.test");
  const state = (await (await manage("GET", "/api/state")).json()) as { address: string };
  assert.equal(state.address, "https://api.test");
});

test("a view link opens one private route, for reading, for 10 minutes", async () => {
  const link = async (path: string) => (await manage("POST", "/api/view", { path })).json() as Promise<{ url?: string; message?: string }>;
  assert.match((await link("/api/secret")).message!, /address first/);
  await manage("POST", "/api/address", { address: "API.test/" });

  const { url } = await link("/api/secret?day=a%20b&x=1");
  const view = new URL(url!);
  assert.equal(view.origin + view.pathname, "https://api.test/api/secret");
  const token = view.searchParams.get("osapi_token")!;
  assert.match(token, /^osv_.{43}$/);

  let home = "";
  const real = globalThis.fetch;
  mock.method(globalThis, "fetch", async (u: URL, init: RequestInit) => { home = String(u); return real(u, init); });
  const res = await call(view.pathname + view.search);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "private, no-store");
  assert.equal(forwarded!.get("x-osapi-client"), "view");
  assert.ok(!home.includes("osapi_token") && home.includes("x=1"), "home never sees the token");

  assert.equal((await call(`/api/other?osapi_token=${token}`)).status, 403, "another path");
  assert.equal((await call("/api/secret?osapi_token=osv_wrong")).status, 403);
  assert.ok(!JSON.stringify(db.sqlite.prepare("SELECT * FROM view_tokens").all()).includes(token), "only a hash is stored");
  db.sqlite.exec("UPDATE view_tokens SET expires_at = 1");
  assert.equal((await call(view.pathname + view.search)).status, 403, "expired");

  assert.equal((await link("/api/open")).url, "https://api.test/api/open", "public routes need no token");
  for (const path of ["//evil.test/x", "/nope", "https://evil.test/", "/api/a%2fb"]) assert.ok((await link(path)).message, path);
});

test("a view link cannot change anything", async () => {
  const cfgPost = defineConfig({ timeoutMs: 1000, routes: [{ path: "/api/secret", methods: ["GET", "POST"], access: "key" }] });
  await manage("POST", "/api/address", { address: "api.test" });
  const { url } = (await (await manage("POST", "/api/view", { path: "/api/secret" })).json()) as { url: string };
  const send = (method: string) => handleGateway(new Request(url, { method }), env, cfgPost, () => {});
  assert.equal((await send("GET")).status, 200);
  assert.equal((await send("POST")).status, 403);
});

test("addresses", async () => {
  assert.equal(parseAddress(" https://API.example.com/x?y "), "https://api.example.com");
  assert.equal(parseAddress("localhost:8787"), "http://localhost:8787");
  for (const bad of ["", "api", "a b.com", "javascript:alert(1)", "x@evil.com", "api.example.com:99", "-a.com", "1.2.3.4"]) assert.equal(parseAddress(bad), null, bad);
  await rememberAddress(db as never, new URL("https://seen.test/"));
  await manage("POST", "/api/address", { address: "typed.test" });
  const state = (await (await manage("GET", "/api/state")).json()) as { address: string };
  assert.equal(state.address, "https://typed.test", "what you typed wins");
  env = { ...(env as object), MANAGE_HOST: "manage.test" } as never;
  assert.equal((await manage("POST", "/api/address", { address: "manage.test" })).status, 422);
});

test("versions compare by number", () => {
  assert.ok(isNewer("0.10.0", "0.9.9"));
  assert.ok(isNewer("1.0.0", "0.9.9"));
  assert.ok(!isNewer("0.2.0", "0.2.0"));
  assert.ok(!isNewer("0.1.9", "0.2.0"));
  assert.ok(!isNewer("oops", "0.2.0"));
});

test("the manager rejects bad input", async () => {
  const bad = async (path: string, body: object) => assert.equal((await manage("POST", path, body)).status, 422, JSON.stringify(body));
  await bad("/api/keys", { name: " ", paths: [] });
  await bad("/api/keys", { name: "x", paths: ["/not/a/route"] });
  await bad("/api/keys", { name: "x" });
  await bad("/api/ips", { range: "0.0.0.0/0", label: "x", days: 1 });
  await bad("/api/ips", { range: "1.2.3.4", label: "x", days: 0 });
  await bad("/api/ips", { range: "1.2.3.4", label: "x" });
});

test("event log stays bounded during a flood", async () => {
  for (let i = 0; i < 200; i++) await call("/api/other");
  assert.ok((db.sqlite.prepare("SELECT count(*) AS n FROM events").get()!.n as number) <= 20);
});
