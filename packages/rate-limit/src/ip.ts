import type { HeaderGetter } from "./types";

export const UNTRUSTED_CLIENT_BUCKET = "unknown";

export function getTrustedProxyCount(): number {
  const raw = process.env.TRUSTED_PROXY_COUNT;
  if (!raw) return 0;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) return 0;
  return parsed;
}

function getHeaderValue(headers: HeaderGetter, name: string): string | null {
  if ("get" in headers && typeof headers.get === "function") {
    return headers.get(name);
  }
  const record = headers as Record<string, string | string[] | undefined>;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(record)) {
    if (key.toLowerCase() === lower) {
      if (Array.isArray(value)) return value.join(", ");
      if (typeof value === "string") return value;
      return null;
    }
  }
  return null;
}

/**
 * Resolve the client IP to bucket a rate-limit key on.
 *
 * `X-Forwarded-For` is only honoured when `trustedProxyCount > 0`: the right-most
 * `trustedProxyCount` entries are appended by our own infrastructure, so the real
 * remote client is at index `parts.length - trustedProxyCount`. Anything a caller
 * prepends lands further left and is safely ignored.
 *
 * When not behind a known proxy (trustedProxyCount === 0), callers share the
 * `UNTRUSTED_CLIENT_BUCKET` bucket ("unknown") to fail closed rather than trusting
 * a spoofable header.
 */
export function resolveClientIp(
  headers: HeaderGetter,
  trustedProxyCount: number = getTrustedProxyCount(),
  fallbackBucket: string = UNTRUSTED_CLIENT_BUCKET,
): string {
  if (trustedProxyCount <= 0) {
    return fallbackBucket;
  }

  const forwardedFor = getHeaderValue(headers, "x-forwarded-for");
  if (forwardedFor) {
    const parts = forwardedFor
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);

    if (parts.length >= trustedProxyCount) {
      const clientIp = parts[parts.length - trustedProxyCount];
      if (clientIp) return clientIp;
    }
  }

  const realIp = getHeaderValue(headers, "x-real-ip");
  if (realIp?.trim()) {
    return realIp.trim();
  }

  return fallbackBucket;
}

/** The eight 16-bit groups of an IPv6 address, or null if it is not one. */
function parseIpv6(address: string): number[] | null {
  let text = address;
  const dotted = /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (dotted) {
    const bytes = dotted.slice(2).map(Number);
    if (bytes.some((byte) => byte > 255)) return null;
    const [a, b, c, d] = bytes as [number, number, number, number];
    text = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }

  const halves = text.split("::");
  if (halves.length > 2) return null;
  const groups = (half: string): string[] => (half === "" ? [] : half.split(":"));
  const head = groups(halves[0] ?? "");
  const tail = groups(halves[1] ?? "");
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;

  const all = [...head, ...new Array<string>(missing).fill("0"), ...tail];
  if (!all.every((group) => /^[0-9a-f]{1,4}$/i.test(group))) return null;
  return all.map((group) => parseInt(group, 16));
}

/**
 * The address block to count one client's connections under.
 *
 * An IPv6 host usually controls a whole /64, so every address in it maps to
 * the same bucket. IPv4-mapped IPv6 addresses map to the IPv4 address. IPv4
 * addresses, and values that are not addresses, are returned unchanged.
 */
export function clientAddressBlock(ip: string): string {
  if (!ip.includes(":")) return ip;
  const groups = parseIpv6(ip.replace(/^\[|\]$/g, "").replace(/%.*$/, ""));
  if (!groups) return ip;

  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    const [high, low] = groups.slice(6) as [number, number];
    return [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");
  }
  return `${groups.slice(0, 4).map((group) => group.toString(16)).join(":")}::/64`;
}
