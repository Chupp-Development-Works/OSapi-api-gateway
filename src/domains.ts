const MAX_DOMAINS = 50;

// Anyone can get a name under these, so allowing all of them would allow strangers.
const SHARED = new Set([
  "workers.dev", "pages.dev", "github.io", "gitlab.io", "vercel.app", "netlify.app", "web.app", "firebaseapp.com",
  "herokuapp.com", "onrender.com", "fly.dev", "glitch.me", "co.uk", "com.au", "co.nz", "com.br", "co.jp",
]);

const NAME = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

/** Adds what someone typed to the list. Returns the new list, or why it can't be added. */
export function addDomain(domains: string[], typed: string): { domains: string[]; added: string } | string {
  const domain = typed.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  const wildcard = domain.startsWith("*.");
  const name = wildcard ? domain.slice(2) : domain;
  const local = !wildcard && /^localhost(:\d{1,5})?$/.test(domain);
  if (!local && !NAME.test(name)) return "Enter a domain such as example.com, or *.example.com for everything under it.";
  if (wildcard && SHARED.has(name)) return `Anyone can get a website under ${name}. Enter the full name of yours.`;
  if (domains.includes(domain)) return "That domain is already allowed.";
  if (domains.length >= MAX_DOMAINS) return `You can allow up to ${MAX_DOMAINS} domains.`;
  return { domains: [...domains, domain].sort(), added: domain };
}

/** Whether a page with this Origin may call the API. */
export function domainAllowed(origin: string, domains: string[]): boolean {
  if (!URL.canParse(origin)) return false;
  const { protocol, host, hostname } = new URL(origin);
  if (hostname === "localhost") return protocol === "http:" && (domains.includes(host) || domains.includes("localhost"));
  if (protocol !== "https:") return false;
  return domains.some((domain) => (domain.startsWith("*.") ? host.endsWith(domain.slice(1)) : host === domain));
}

/** Tells the browser that this website may read the answer, in place of anything home said about it. */
export function withCors(response: Response, origin: string | null): Response {
  for (const name of [...response.headers.keys()]) {
    if (name.startsWith("access-control-")) response.headers.delete(name);
  }
  response.headers.append("vary", "Origin");
  if (origin) {
    response.headers.set("access-control-allow-origin", origin);
    response.headers.set("access-control-allow-credentials", "true");
  }
  return response;
}

/** The browser's question before a call that could change something. It never carries a key or a login. */
export function preflight(request: Request, methods: string[], origin: string): Response {
  const response = withCors(new Response(null, { status: 204 }), origin);
  response.headers.set("access-control-allow-methods", methods.join(", "));
  response.headers.set("access-control-max-age", "600");
  const asked = request.headers.get("access-control-request-headers");
  if (asked) response.headers.set("access-control-allow-headers", asked);
  return response;
}
