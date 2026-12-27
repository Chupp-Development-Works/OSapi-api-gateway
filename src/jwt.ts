type Claims = { aud?: string | string[]; iss?: string; exp?: number; nbf?: number; email?: string; common_name?: string };
type Jwk = JsonWebKey & { kid?: string };

const CLOCK_SKEW = 60;
const REFETCH_AFTER_MS = 60_000;
let cached: { team: string; keys: Jwk[]; at: number } | undefined;

/** Checks a Cloudflare Access token. Returns who signed in, or null. */
export async function verifyAccessJwt(token: string, team: string, aud: string): Promise<string | null> {
  try {
    const [head, body, signature, extra] = token.split(".");
    if (!head || !body || !signature || extra !== undefined) return null;

    const { alg, kid } = decode(head) as { alg?: string; kid?: string };
    if (alg !== "RS256" || !kid) return null;
    const jwk = await findKey(team, kid);
    if (!jwk) return null;

    const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
    const key = await crypto.subtle.importKey("jwk", jwk, algorithm, false, ["verify"]);
    const signed = new TextEncoder().encode(`${head}.${body}`);
    if (!(await crypto.subtle.verify(algorithm.name, key, bytes(signature), signed))) return null;

    const claims = decode(body) as Claims;
    const seconds = Date.now() / 1000;
    if (claims.iss !== issuer(team)) return null;
    if (![claims.aud].flat().includes(aud)) return null;
    if (typeof claims.exp !== "number" || claims.exp < seconds - CLOCK_SKEW) return null;
    if (typeof claims.nbf === "number" && claims.nbf > seconds + CLOCK_SKEW) return null;
    return claims.email || claims.common_name || "unknown";
  } catch (error) {
    console.error("Access token check failed", String(error));
    return null;
  }
}

const issuer = (team: string) => `https://${team}.cloudflareaccess.com`;

async function findKey(team: string, kid: string): Promise<Jwk | undefined> {
  const known = cached?.team === team ? cached.keys.find((k) => k.kid === kid) : undefined;
  // Access rotates its keys, so an unknown id means fetch again, but not on every bad token.
  if (known || (cached?.team === team && Date.now() - cached.at < REFETCH_AFTER_MS)) return known;
  const response = await fetch(`${issuer(team)}/cdn-cgi/access/certs`);
  if (!response.ok) throw new Error(`Access certs returned ${response.status}`);
  const { keys } = (await response.json()) as { keys: Jwk[] };
  cached = { team, keys, at: Date.now() };
  return keys.find((k) => k.kid === kid);
}

function bytes(base64url: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(base64url.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
}

const decode = (part: string): unknown => JSON.parse(new TextDecoder().decode(bytes(part)));
