import { ipInRange } from "./ip.ts";

/** A program on the home network that answers calls. OSapi Home sends them there. */
export interface Backend {
  id: string;
  name: string;
  /** Such as "http://192.168.1.50:3000". */
  address: string;
}

// The manager checks every backend in one go, and a Worker can only make so many calls at once.
export const MAX_BACKENDS = 20;

// Private networks, this machine, and Tailscale. With anything else, OSapi Home would
// be a way to reach the internet through someone's home.
const HOME_RANGES = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "127.0.0.0/8"];

/** Turns what someone typed into an address, or says why it can't be used. */
export function parseBackend(typed: string): { address: string } | string {
  const example = "Enter an IP and port, such as 192.168.1.50:3000.";
  const full = /^https?:\/\//i.test(typed) ? typed : `http://${typed}`;
  if (!URL.canParse(full)) return example;
  const url = new URL(full);
  if (/^localhost$/i.test(url.hostname)) return "Use 127.0.0.1 in place of localhost.";
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(url.hostname)) return `Names don't work here. ${example}`;
  if (url.pathname !== "/" || url.search || url.hash || url.username) return `Leave out everything after the port. ${example}`;
  if (!HOME_RANGES.some((range) => ipInRange(url.hostname, range))) return "Enter an address on your home network, such as 192.168.1.50:3000.";
  return { address: url.origin };
}
