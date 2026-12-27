interface Range {
  bits: 32 | 128;
  value: bigint;
  prefix: number;
}

// Requests made by any Cloudflare customer's Worker can arrive from this address,
// so allowing it would let strangers in.
const SHARED_WORKER_IP = "2a06:98c0:3600::103";

// Anything wider is almost certainly a typo that opens the API to strangers.
const WIDEST = { 32: 16, 128: 32 } as const;

function parseAddress(text: string): Omit<Range, "prefix"> | null {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(text)) {
    const parts = text.split(".").map(Number);
    if (parts.some((p) => p > 255)) return null;
    return { bits: 32, value: parts.reduce((n, p) => (n << 8n) | BigInt(p), 0n) };
  }
  if (!/^[0-9a-f:.]+$/i.test(text) || !URL.canParse(`http://[${text}]`)) return null;
  // The URL parser validates IPv6 and turns every spelling into plain hex groups.
  const [head = "", tail] = new URL(`http://[${text}]`).hostname.slice(1, -1).split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  return { bits: 128, value: groups.reduce((n: bigint, g: string) => (n << 16n) | BigInt(`0x${g}`), 0n) };
}

export function parseRange(text: string): Range | null {
  const [address = "", prefixText, extra] = text.split("/");
  const parsed = parseAddress(address);
  if (!parsed || extra !== undefined) return null;
  if (prefixText === undefined) return { ...parsed, prefix: parsed.bits };
  if (!/^\d{1,3}$/.test(prefixText) || Number(prefixText) > parsed.bits) return null;
  return { ...parsed, prefix: Number(prefixText) };
}

export function ipInRange(ip: string, range: string): boolean {
  const address = parseAddress(ip);
  const parsed = parseRange(range);
  if (!address || !parsed || address.bits !== parsed.bits) return false;
  const shift = BigInt(parsed.bits - parsed.prefix);
  return address.value >> shift === parsed.value >> shift;
}

/** Returns why a range must not be allowed, or null when it is fine. */
export function rangeProblem(text: string): string | null {
  const range = parseRange(text);
  if (!range) return "Enter an IP address or a range such as 203.0.113.0/24.";
  if (range.prefix < WIDEST[range.bits]) return `That range is too wide. The widest allowed is /${WIDEST[range.bits]}.`;
  if (ipInRange(SHARED_WORKER_IP, text)) return "That range is shared by every Cloudflare customer. Use a service key instead.";
  return null;
}
