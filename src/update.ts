import pkg from "../package.json" with { type: "json" };

export const version: string = pkg.version;
const LATEST = "https://raw.githubusercontent.com/Chupp-Development-Works/OSapi-api-gateway/main/package.json";

/** True if version `a` is newer than `b`. Anything that isn't a version isn't. */
export function isNewer(a: string, b: string): boolean {
  const parts = (text: string) => (/^\d+\.\d+\.\d+$/.test(text) ? text.split(".").map(Number) : null);
  const [x, y] = [parts(a), parts(b)];
  if (!x || !y) return false;
  const i = x.findIndex((n, at) => n !== y[at]);
  return i >= 0 && x[i]! > y[i]!;
}

/**
 * The newest version on GitHub, or null if it can't be read just now. Only the
 * manager asks. Cloudflare keeps the answer for an hour, so GitHub rarely sees it.
 */
export async function latestVersion(): Promise<string | null> {
  try {
    const response = await fetch(LATEST, {
      signal: AbortSignal.timeout(5000),
      cf: { cacheTtl: 3600, cacheEverything: true },
    } as RequestInit);
    if (!response.ok) return null;
    const { version: latest } = (await response.json()) as { version: string };
    return /^\d+\.\d+\.\d+$/.test(latest) ? latest : null;
  } catch {
    return null;
  }
}
