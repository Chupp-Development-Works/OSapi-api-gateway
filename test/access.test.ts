import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, beforeEach, mock, test } from "node:test";
import { parseBackend } from "../src/backends.ts";
import { defineConfig, type Route } from "../src/config.ts";
import { handleGateway } from "../src/gateway.ts";
import { ipInRange, rangeProblem } from "../src/ip.ts";
import { handleManage, managerAt } from "../src/manage.ts";
import { keepApart, wouldControl } from "../src/page.ts";
import { parseAddress, PUBLIC_ADDRESS, rememberAddress } from "../src/address.ts";
import { placeRoute } from "../src/routes.ts";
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
const TAB = { "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" };
/** Opens the manager's page in a tab, as a browser does, and returns the token in it. */
async function pageToken(at = MANAGE, login?: string): Promise<string> {
  const page = await handleManage(new Request(at, { headers: { "cf-access-jwt-assertion": login ?? await jwt(), ...TAB } }), env, cfg, files);
  return /token=([^<]*)/.exec(await page.text())?.[1] ?? "";
}
async function manage(method: string, path: string, body?: object, headers: Record<string, string> = {}, at = MANAGE) {
  return handleManage(new Request(at + path, {
    method,
    body: body && JSON.stringify(body),
    headers: { "cf-access-jwt-assertion": await jwt(), origin: new URL(at).origin, "x-osapi-page": await pageToken(at), ...headers },
  }), env, cfg, files);
}
const files = { page: "<p>__NONCE__ __BASE__ token=__TOKEN__</p>", docs: "", font: new ArrayBuffer(4), cloudflare: new ArrayBuffer(4) };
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

test("a database failure closes everything, but the page and known routes stay up", async () => {
  const broken = testDb();
  broken.prepare = () => { throw new Error("down"); };
  const ASSETS = { fetch: async (r: Request) => new Response("page", { status: new URL(r.url).pathname === "/" ? 200 : 404 }) };
  env = { HOME_ORIGIN: "http://127.0.0.1:1", DB: broken, ASSETS } as never;
  assert.equal((await call("/api/open")).status, 500, "the file must not reopen a route closed in the manager");
  assert.equal(await (await call("/")).text(), "page");

  env = { HOME_ORIGIN: "http://127.0.0.1:1", DB: db } as never;
  assert.equal((await call("/api/open")).status, 200);
  db.prepare = () => { throw new Error("down"); };
  mock.timers.enable({ apis: ["Date"], now: Date.now() + 60_000 });
  assert.equal((await call("/api/open")).status, 200, "last known routes");
  assert.equal((await call("/api/other")).status, 403);
  assert.equal((await call("/api/other", { "x-osapi-key": "osapi_any" })).status, 500, "a key can't be checked");
  mock.timers.reset();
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
    (await handleManage(new Request(`${MANAGE}/font.woff2`, { headers: token ? { "cf-access-jwt-assertion": token } : {} }), env, cfg, files)).status;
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

test("the manager is only at its own address, or its own path", () => {
  const at = (url: string, value?: string) => { const m = managerAt(new URL(url), { MANAGE_HOST: value } as never); return m && (m.isHere ? `here${m.base}` : "shares the host"); };
  assert.equal(at("https://manage.test/x", "manage.test"), "here");
  assert.equal(at("https://manage.test/", " https://Manage.test/ "), "here");
  for (const url of ["https://api.test/", "https://osapi.me.workers.dev/"]) assert.equal(at(url, "manage.test"), null, url);
  assert.equal(at("https://api.test/"), null);
  assert.equal(at("https://api.test/", ""), null);

  const shared = "https://api.test/manage/";
  for (const path of ["/manage", "/manage/", "/manage/api/state"]) assert.equal(at(`https://api.test${path}`, shared), "here/manage", path);
  for (const path of ["/", "/management", "/manage.html", "/api/manage", "/manage/../api/posts", "/%6danage", "//manage"]) assert.equal(at(`https://api.test${path}`, shared), "shares the host", path);
  assert.equal(at("https://other.test/manage", shared), null);
});

test("only a tab gets the manager's page, and only its page can use the manager", async () => {
  const at = "https://api.test/manage";
  env = { ...(env as object), MANAGE_HOST: "api.test/manage" } as never;
  const login = { "cf-access-jwt-assertion": await jwt() };
  const open = async (headers: Record<string, string>) => handleManage(new Request(at, { headers: { ...login, ...headers } }), env, cfg, files);
  const page = await open(TAB);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("cross-origin-opener-policy"), "same-origin");
  assert.match(await page.text(), / \/manage token=\d{10}\.[0-9a-f]{64}</);
  // fetch(), a frame, a link preload and an old browser.
  for (const h of [{ "sec-fetch-dest": "empty", "sec-fetch-mode": "cors" }, { "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate" }, { "sec-fetch-dest": "document", "sec-fetch-mode": "no-cors" }, {}]) {
    assert.equal((await open(h as Record<string, string>)).status, 403, JSON.stringify(h));
  }

  // A script on the same address has the login and the right origin, but not the token.
  const use = async (token: string, method = "GET", path = "/api/state") => (await manage(method, path, method === "POST" ? { address: "x.test" } : undefined, { "x-osapi-page": token }, at)).status;
  const token = await pageToken(at);
  assert.equal(await use(token), 200);
  assert.equal(await use(token, "POST", "/api/address"), 200);
  const [until, signature] = token.split(".");
  const other = await pageToken(at, await jwt({ email: "someone@else" }));
  for (const bad of ["", "x", `${Number(until) + 1}.${signature}`, `${until}.${"0".repeat(64)}`, other]) {
    assert.equal(await use(bad), 401, bad);
    assert.equal(await use(bad, "POST", "/api/address"), 401, bad);
  }
  mock.timers.enable({ apis: ["Date"], now: Date.now() + 13 * 3600_000 });
  try { assert.equal(await use(token), 401, "the page has to be loaded again after a while"); } finally { mock.timers.reset(); }

  assert.match(((await (await manage("POST", "/api/routes", { path: "/manage/x", methods: ["GET"], access: "public" }, {}, at)).json()) as { message: string }).message, /where this manager is/);
});

test("on a shared address, your API can't hold on to the manager", () => {
  const safe = keepApart(new Response("page", { status: 201, headers: { "cross-origin-opener-policy": "same-origin", "service-worker-allowed": "/", "x-other": "kept" } }));
  assert.deepEqual([safe.status, [...safe.headers.keys()].filter((k) => k !== "content-type")], [201, ["x-other"]]);
  const worker = (path: string, base = "/manage", headers: Record<string, string> = { "service-worker": "script" }) => wouldControl(new Request(`https://api.test${path}`, { headers }), base);
  assert.ok(worker("/sw.js"));
  assert.ok(worker("/tools/sw.js", "/tools/manage"));
  assert.ok(!worker("/casino/sw.js"));
  assert.ok(!worker("/sw.js", "/manage", {}));
});

test("the container is reached over the private network", async () => {
  const calls: { url: string; headers: Headers }[] = [];
  let answer: () => Response = () => new Response("from the container", { headers: { "x-osapi-home": "1" } });
  const HOME_NETWORK = { fetch: async (url: URL, init: RequestInit) => { calls.push({ url: String(url), headers: new Headers(init.headers) }); return answer(); } };
  const secret = "a1b2".repeat(16);
  const save = async (body: object) => { const res = await manage("POST", "/api/container", body); return { status: res.status, ...((await res.json()) as { message?: string }) }; };
  const load = async () => (await manage("GET", "/api/state")).text();
  env = { DB: db, MANAGE_TEAM: TEAM, MANAGE_AUD: AUD } as never;
  assert.match((await save({ address: "192.168.1.20:8080", secret })).message!, /permission/);
  assert.match(await load(), /"connected":false,"container":null/);
  assert.deepEqual(await (await call("/api/open")).json(), { error: "gateway_misconfigured" });

  // An old address and its lock are still set. The container takes over from them.
  env = { ...(env as object), HOME_NETWORK, HOME_ORIGIN: "https://home-api.test", ACCESS_CLIENT_ID: "id", ACCESS_CLIENT_SECRET: "lock", HOME_SECRET: "old" } as never;
  for (const [address, why] of [["8.8.8.8:8080", /home network/], ["127.0.0.1:8080", /hostname -I/], ["https://192.168.1.20", /https/], ["osapi.lan", /Names/]] as const) {
    assert.match((await save({ address, secret })).message!, why, address);
  }
  assert.match((await save({ address: "192.168.1.20" })).message!, /Paste the secret/);
  assert.match((await save({ address: "192.168.1.20", secret: "short" })).message!, /whole secret/);
  assert.equal((await save({ address: " 192.168.1.20 ", secret: ` ${secret} ` })).status, 200);
  const state = await load();
  assert.match(state, /"connected":true,"container":"192\.168\.1\.20:8080"/);
  assert.ok(!state.includes(secret), "the manager never shows the secret again");

  forwarded = undefined;
  assert.equal(await (await call("/api/open?a=1")).text(), "from the container");
  assert.equal(calls.at(-1)!.url, "http://192.168.1.20:8080/api/open?a=1");
  assert.equal(calls.at(-1)!.headers.get("cf-access-client-secret"), null);
  assert.equal(forwarded, undefined, "nothing goes to the old address");

  const { id } = (await (await manage("POST", "/api/backends", { name: "Casino", address: "192.168.1.50:3000" })).json()) as { id: string };
  await manage("POST", "/api/routes", { path: "/casino/*", methods: ["GET"], access: "public", backend: id });
  await call("/casino/spin");
  assert.equal(calls.at(-1)!.headers.get("x-osapi-secret"), secret);
  assert.equal(calls.at(-1)!.headers.get("x-osapi-backend"), "http://192.168.1.50:3000");
  assert.deepEqual(((await (await manage("GET", "/api/home")).json()) as { state: string; backends: unknown[] }).backends, [{ id, online: true }]);

  // Moving the container keeps the secret.
  assert.equal((await save({ address: "192.168.1.30:8080", secret: "" })).status, 200);
  await call("/casino/spin");
  assert.deepEqual([calls.at(-1)!.url, calls.at(-1)!.headers.get("x-osapi-secret")], ["http://192.168.1.30:8080/casino/spin", secret]);
  answer = () => { throw new Error("no route to host"); };
  assert.deepEqual(await (await call("/casino/spin")).json(), { error: "home_offline" });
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
  await manage("POST", "/api/routes", { path: "/api/both", methods: ["GET", "POST"], access: "key" });
  await manage("POST", "/api/address", { address: "api.test" });
  const { url } = (await (await manage("POST", "/api/view", { path: "/api/both" })).json()) as { url: string };
  const send = (method: string) => handleGateway(new Request(url, { method }), env, cfg, () => {});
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

test("routes can be added, changed and removed in the manager", async () => {
  type R = { id: string; path: string; methods: string[]; access: string };
  const list = async () => ((await (await manage("GET", "/api/state")).json()) as { routes: R[] }).routes;
  const save = async (body: object) => { const r = await manage("POST", "/api/routes", body); return { status: r.status, ...(await r.json() as { message?: string }) }; };
  const paths = async () => (await list()).map((r) => r.path);
  assert.deepEqual(await paths(), ["/api/open", "/api/secret", "/api/*"], "starts from the file");
  const key = await newKey(["/api/secret"]);

  // A specific route goes above the broad one that would hide it.
  assert.equal((await save({ path: "/api/stats/*", methods: ["POST", "GET"], access: "public" })).status, 201);
  assert.deepEqual(await paths(), ["/api/open", "/api/secret", "/api/stats/*", "/api/*"]);
  assert.equal((await call("/api/stats/day")).status, 200);
  assert.equal((await call("/elsewhere")).status, 404);
  assert.equal((await save({ path: "/elsewhere", methods: ["GET"], access: "public" })).status, 201);
  assert.equal((await call("/elsewhere")).status, 200);

  // Closing one works, and a renamed path keeps its keys.
  const open = (await list()).find((r) => r.path === "/api/open")!;
  assert.equal((await save({ ...open, access: "key" })).status, 200);
  assert.equal((await call("/api/open")).status, 403);
  const secret = (await list()).find((r) => r.path === "/api/secret")!;
  assert.equal((await save({ ...secret, path: "/api/hidden" })).status, 200);
  assert.equal((await call("/api/hidden", { "x-osapi-key": key })).status, 200);
  assert.match((await save({ ...secret, path: "/api/again" })).message!, /somewhere else/, "an old copy can't overwrite");

  assert.equal((await manage("DELETE", `/api/routes/${(await list()).find((r) => r.path === "/elsewhere")!.id}`)).status, 200);
  assert.equal((await call("/elsewhere")).status, 404);
  assert.equal((await manage("DELETE", "/api/routes/nope")).status, 404);

  const before = await paths();
  const bad: [object, RegExp][] = [
    [{ path: "api", methods: ["GET"], access: "key" }, /start with/],
    [{ path: "/a*", methods: ["GET"], access: "key" }, /only works at the end/],
    [{ path: "/a b", methods: ["GET"], access: "key" }, /address bar/],
    [{ path: "/a?x=1", methods: ["GET"], access: "key" }, /address bar/],
    [{ path: "/a/../b", methods: ["GET"], access: "key" }, /address bar/],
    [{ path: "//evil.test", methods: ["GET"], access: "key" }, /address bar/],
    [{ path: "/a%2fb", methods: ["GET"], access: "key" }, /address bar/],
    [{ path: "/a", methods: [], access: "key" }, /at least one method/],
    [{ path: "/a", methods: ["TRACE"], access: "key" }, /from the list/],
    [{ path: "/a", methods: ["GET"] }, /who can call/],
    [{ path: "/api/open", methods: ["GET", "POST"], access: "public" }, /already covers/],
  ];
  for (const [body, message] of bad) {
    const result = await save(body);
    assert.equal(result.status, 422, JSON.stringify(body));
    assert.match(result.message!, message);
  }
  assert.deepEqual(await paths(), before);
});

test("a new broad route goes below the specific ones", () => {
  const get = (path: string): Route => ({ path, methods: ["GET"] });
  const placed = placeRoute([get("/a/b"), get("/x"), get("/a/:id")], get("/a/*"));
  assert.deepEqual((placed as Route[]).map((r) => r.path), ["/a/b", "/x", "/a/:id", "/a/*"]);
  assert.doesNotThrow(() => defineConfig({ timeoutMs: 1, routes: placed as Route[] }));
  assert.match(placeRoute([get("/a/:id")], get("/a/:name")) as string, /already covers/);
  assert.equal((placeRoute([get("/a")], { path: "/a", methods: ["POST"] }) as Route[]).length, 2, "same path, other method");
});

test("pages on allowed websites can call the API, others can't", async () => {
  const add = async (domain: string) => { const r = await manage("POST", "/api/domains", { domain }); return { status: r.status, ...(await r.json() as { message?: string }) }; };
  const from = (origin: string, path = "/api/open", init: RequestInit = {}) =>
    handleGateway(new Request(`https://api.test${path}`, { ...init, headers: { origin, ...init.headers } }), env, cfg, () => {});

  const real = globalThis.fetch;
  mock.method(globalThis, "fetch", async (u: URL, init: RequestInit) => {
    const res = await real(u, init);
    return String(u).startsWith("http://127") ? new Response(res.body, { headers: { "access-control-allow-origin": "*" } }) : res;
  });
  assert.equal((await from("https://any.test")).headers.get("access-control-allow-origin"), "*", "without a list, home decides");

  assert.equal((await add("https://Site.test/page")).status, 201);
  assert.equal((await add("*.apps.test")).status, 201);
  const ok = await from("https://site.test");
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("access-control-allow-origin"), "https://site.test");
  assert.match(ok.headers.get("vary")!, /Origin/);
  assert.equal((await from("https://one.apps.test")).status, 200);
  for (const origin of ["https://evil.test", "http://site.test", "https://site.test.evil.test", "https://xsite.test", "https://apps.test", "https://evilapps.test", "https://site.test:8443", "null"]) {
    const res = await from(origin);
    assert.equal(res.status, 403, origin);
    assert.equal(res.headers.get("access-control-allow-origin"), null, origin);
  }

  assert.equal((await call("/api/open")).status, 200, "programs send no origin");
  assert.equal((await from("https://api.test")).status, 200, "its own page");
  const denied = await from("https://site.test", "/api/secret");
  assert.equal(denied.status, 403, "a domain never opens a private route");
  assert.equal(denied.headers.get("access-control-allow-origin"), "https://site.test", "but the page can read why");

  const ask = (method: string, path = "/api/secret") => from("https://site.test", path, {
    method: "OPTIONS", headers: { "access-control-request-method": method, "access-control-request-headers": "content-type,x-osapi-key" } });
  forwarded = undefined;
  const yes = await ask("GET");
  assert.equal(yes.status, 204);
  assert.equal(yes.headers.get("access-control-allow-headers"), "content-type,x-osapi-key");
  assert.equal(forwarded, undefined, "home is not asked");
  assert.equal((await ask("DELETE")).status, 405);

  for (const bad of ["", "site", "a b.test", "*.com", "*.workers.dev", "*", "https://", "site.test"]) assert.equal((await add(bad)).status, 422, bad);
  const list = async () => ((await (await manage("GET", "/api/state")).json()) as { domains: { id: string; domain: string }[] }).domains;
  assert.deepEqual((await list()).map((d) => d.domain), ["*.apps.test", "site.test"]);
  for (const d of await list()) assert.equal((await manage("DELETE", `/api/domains/${d.id}`)).status, 200);
  assert.equal((await from("https://evil.test")).status, 200, "back to letting home decide");
});

test("a route can let in only the services and IPs you pick", async () => {
  type State = { routes: { id: string; path: string; methods: string[]; access: string; keys: string[] | null; ips: string[] | null }[]; keys: { id: string; name: string; paths: string[] }[]; ips: { id: string; label: string }[] };
  const load = async () => (await (await manage("GET", "/api/state")).json()) as State;
  const add = async (name: string, paths: string[] = []) => {
    const { key } = (await (await manage("POST", "/api/keys", { name, paths })).json()) as { key: string };
    return { key, id: (await load()).keys.find((k) => k.name === name)!.id };
  };
  const save = async (body: object) => { const r = await manage("POST", "/api/routes", body); return { status: r.status, ...(await r.json() as { message?: string }) }; };
  const route = async (path: string) => (await load()).routes.find((r) => r.path === path)!;
  const use = async (path: string, key: string) => (await call(path, { "x-osapi-key": key })).status;
  const from = async (path: string, ip: string) => (await call(path, { "cf-connecting-ip": ip })).status;

  const [bot, backup] = [await add("bot"), await add("backup", ["/api/*"])];
  for (const [range, label] of [["203.0.113.1", "Office"], ["203.0.113.2", "Home"]]) await manage("POST", "/api/ips", { range, label, days: null });
  const saved = (await load()).ips;
  const [home, office] = ["Home", "Office"].map((label) => saved.find((i) => i.label === label)!.id);

  // Key only: one service. Its own limit is widened, so picking it is enough.
  assert.equal((await save({ ...(await route("/api/secret")), keys: [backup.id], ips: null })).status, 200);
  assert.equal(await use("/api/secret", backup.key), 200);
  assert.equal(await use("/api/secret", bot.key), 403, "a key for every route is not a way around it");
  assert.deepEqual((await load()).keys.find((k) => k.id === backup.id)!.paths, ["/api/*", "/api/secret"]);

  // Allowed IP or key: any key, but one IP.
  assert.equal((await save({ ...(await route("/api/*")), keys: null, ips: [office] })).status, 200);
  assert.equal(await use("/api/other", bot.key), 200);
  assert.equal(await from("/api/other", "203.0.113.1"), 200);
  assert.equal(await from("/api/other", "203.0.113.2"), 403);
  assert.equal((await save({ ...(await route("/api/*")), keys: [], ips: [home] })).status, 200, "IPs only");
  assert.equal(await use("/api/other", bot.key), 403);
  assert.equal(await from("/api/other", "203.0.113.2"), 200);

  // Removing the last one leaves nobody, not everybody.
  await manage("DELETE", `/api/ips/${home}`);
  assert.deepEqual((await route("/api/*")).ips, []);
  assert.equal(await from("/api/other", "203.0.113.1"), 403);
  await manage("DELETE", `/api/keys/${backup.id}`);
  assert.deepEqual((await route("/api/secret")).keys, []);
  assert.equal(await use("/api/secret", bot.key), 403);

  // A new service that names the route gets in. One for every route does not.
  const named = await add("named", ["/api/secret"]);
  const every = await add("every");
  assert.equal(await use("/api/secret", named.key), 200);
  assert.equal(await use("/api/secret", every.key), 403);

  const secret = await route("/api/secret");
  assert.match((await save({ ...secret, keys: [], ips: null })).message!, /at least one service/);
  assert.match((await save({ ...(await route("/api/*")), keys: [], ips: [] })).message!, /service or IP/);
  assert.match((await save({ ...secret, keys: ["made-up"] })).message!, /is gone/);
  assert.match((await save({ ...secret, keys: "all" })).message!, /is gone/);
  await save({ ...secret, access: "public", keys: [named.id] });
  assert.equal((await route("/api/secret")).keys, null, "public routes keep no list");
});

test("a server that only redirects to itself is not online", async () => {
  const state = async (location: string, headers: Record<string, string> = {}) => {
    const fake = mock.method(globalThis, "fetch", async () => new Response(null, { status: 301, headers: { location, ...headers } }));
    // Local, so the check itself is the only thing that is fetched.
    const res = await manage("GET", "/api/home", undefined, {}, "http://localhost");
    fake.mock.restore();
    return ((await res.json()) as { state: string }).state;
  };
  assert.equal(await state("http://127.0.0.1:1/"), "home_redirects");
  assert.equal(await state("/"), "home_redirects");
  assert.equal(await state("/login"), "online", "a normal redirect is an answer");
  assert.equal(await state("/", { "set-cookie": "seen=1" }), "online", "a first visit can set a cookie and come back");
});

test("every tab has docs, and links in them lead somewhere", async () => {
  const [page, docs] = await Promise.all(["manage.html", "docs.html"].map((f) => readFile(new URL(`../src/${f}`, import.meta.url), "utf8")));
  const all = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].map((m) => m[1]!);
  const tabs = all(page, /<section class="view" id="([^"]+)"/g);
  const topics = all(docs, /<article data-topic="([^"]+)" data-group="[^"]+" data-title="[^"]+" data-about="[^"]+">/g);
  assert.equal(topics.length, all(docs, /<article ([^>]*)>/g).length, "every topic has a group, title and text for the list");
  assert.equal(new Set(topics).size, topics.length);
  for (const tab of tabs) assert.ok(topics.includes(tab), `no docs for ${tab}`);
  for (const topic of all(docs + page, /data-docs="([^"]+)"/g)) assert.ok(topics.includes(topic), `no topic called ${topic}`);
  for (const link of all(docs, /href="#([^"]+)"/g)) assert.ok(tabs.includes(link), `no tab called ${link}`);
  const filledIn = new Set(all(page, /live\("([^"]+)"/g));
  for (const name of all(docs, /data-live="([^"]+)"/g)) assert.ok(filledIn.has(name), `nothing fills in ${name}`);
});

test("backends: only addresses on the home network", () => {
  const address = (typed: string) => { const r = parseBackend(typed); return typeof r === "string" ? null : r.address; };
  assert.equal(address("192.168.1.50:3000"), "http://192.168.1.50:3000");
  assert.equal(address("http://10.0.0.5/"), "http://10.0.0.5");
  assert.equal(address("https://172.16.4.4:8443"), "https://172.16.4.4:8443");
  assert.equal(address("127.0.0.1:3000"), "http://127.0.0.1:3000");
  assert.equal(address("100.100.1.1:80"), "http://100.100.1.1");
  // 3232235826 is 192.168.1.50 written as one number. It has to end up as the address it is.
  assert.equal(address("3232235826:3000"), "http://192.168.1.50:3000");
  for (const bad of ["", "casino", "casino.lan:3000", "localhost:3000", "8.8.8.8", "169.254.169.254", "0.0.0.0:80", "134744072", "192.168.1.50:3000/api",
    "192.168.1.50:99999", "user@192.168.1.50", "ftp://192.168.1.50", "[::1]:3000", "192.168.1.50:80 x", "http://192.168.1.50:80\r\nX: y"]) {
    assert.equal(address(bad), null, bad);
  }
});

test("backends: a route is sent to the one you picked", async () => {
  env = { ...(env as object), HOME_SECRET: "s3cret" } as never;
  type State = { connected: boolean; backends: { id: string; name: string; address: string }[]; routes: { id: string; path: string; backend: string | null }[]; activity: { what: string }[] };
  const load = async () => (await (await manage("GET", "/api/state")).json()) as State;
  const save = async (what: string, body: object) => { const r = await manage("POST", `/api/${what}`, body); return { status: r.status, ...(await r.json() as { message?: string; id?: string }) }; };
  const route = async (path: string) => (await load()).routes.find((r) => r.path === path)!;

  assert.match((await save("backends", { name: "Casino", address: "8.8.8.8" })).message!, /home network/);
  assert.match((await save("backends", { name: " ", address: "192.168.1.50:3000" })).message!, /name/);
  const { id } = await save("backends", { name: "Casino", address: "192.168.1.50:3000" });
  assert.match((await save("backends", { name: "casino", address: "192.168.1.51:3000" })).message!, /already/);
  assert.match((await save("routes", { ...(await route("/api/open")), backend: "made-up" })).message!, /is gone/);
  assert.equal((await save("routes", { ...(await route("/api/open")), backend: id })).status, 200);
  assert.equal((await route("/api/open")).backend, id);

  // Home is a stand-in here, so its answer isn't marked. That is reported, not passed on.
  const forged = { "x-osapi-backend": "http://10.0.0.1", "x-osapi-secret": "guess", "x-osapi-check": "home" };
  const missing = await call("/api/open", forged);
  assert.deepEqual([missing.status, await missing.json()], [502, { error: "home_part_missing" }]);
  assert.equal(forwarded!.get("x-osapi-backend"), "http://192.168.1.50:3000");
  assert.equal(forwarded!.get("x-osapi-secret"), "s3cret");
  assert.equal(forwarded!.get("x-osapi-check"), null);

  // Without a backend, neither goes along: the tunnel may lead straight to someone's API.
  await manage("POST", "/api/routes", { path: "/plain", methods: ["GET"], access: "public" });
  assert.equal((await call("/plain", forged)).status, 200);
  for (const name of Object.keys(forged)) assert.equal(forwarded!.get(name), null, name);

  // A new address applies to its routes, and it can't be removed from under them.
  assert.equal((await save("backends", { id, name: "Boardwalk", address: "192.168.1.60:4000" })).status, 200);
  await call("/api/open");
  assert.equal(forwarded!.get("x-osapi-backend"), "http://192.168.1.60:4000");
  const kept = await manage("DELETE", `/api/backends/${id}`);
  assert.equal(kept.status, 422);
  assert.match(((await kept.json()) as { message: string }).message, /\/api\/open still uses it/);
  await save("routes", { ...(await route("/api/open")), backend: null });
  assert.equal((await manage("DELETE", `/api/backends/${id}`)).status, 200);
  assert.deepEqual((await load()).backends, []);
  assert.ok((await load()).activity.some((a) => a.what.includes("to Boardwalk") || a.what.includes("to Casino")));

  // Without the secret nothing is sent, instead of being sent without it.
  const again = await save("backends", { name: "Casino", address: "192.168.1.50:3000" });
  await save("routes", { ...(await route("/api/open")), backend: again.id });
  env = { ...(env as object), HOME_SECRET: " " } as never;
  forwarded = undefined;
  assert.deepEqual(await (await call("/api/open")).json(), { error: "gateway_misconfigured" });
  assert.equal(forwarded, undefined);
  assert.equal((await load()).connected, false);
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
