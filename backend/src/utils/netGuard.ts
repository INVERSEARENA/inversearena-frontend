/**
 * Outbound destination guard for operator-supplied URLs (#1881).
 *
 * `assertPublicDestination` resolves a URL's host and rejects it unless every
 * address is publicly routable. `fetchPinned` then connects to exactly those
 * addresses, so a DNS answer that changes after validation is never used, and
 * refuses redirects, which would otherwise lead to an unvalidated host.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import type { LookupAddress } from "node:dns";
import type { LookupFunction } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import ipaddr from "ipaddr.js";
import { Agent, fetch as undiciFetch } from "undici";
import { env } from "../config/env";

export type ForbiddenReason =
  | "invalid_url"
  | "scheme_not_allowed"
  | "credentials_not_allowed"
  | "port_not_allowed"
  | "loopback"
  | "private"
  | "cgnat"
  | "link_local"
  | "metadata"
  | "multicast"
  | "unspecified"
  | "unique_local"
  | "reserved"
  | "redirect_refused";

/** The URL, or an address it resolves to, must never be contacted. */
export class ForbiddenDestinationError extends Error {
  constructor(
    readonly reason: ForbiddenReason,
    /** Response status, when the refusal came after a response. */
    readonly httpStatus: number | null = null,
  ) {
    super(reason);
    this.name = "ForbiddenDestinationError";
  }
}

/** The host did not resolve. Possibly transient, so not a policy decision. */
export class DestinationUnresolvedError extends Error {
  constructor() {
    super("dns_resolution_failed");
    this.name = "DestinationUnresolvedError";
  }
}

export type HostResolver = (hostname: string) => Promise<LookupAddress[]>;

export interface DestinationOptions {
  /** Overrides DNS. Defaults to the system resolver (A and AAAA). */
  resolve?: HostResolver;
}

export interface PublicDestination {
  /** Normalized URL: the one to connect to. */
  url: string;
  addresses: LookupAddress[];
}

/** getaddrinfo has no timeout of its own. */
const DNS_TIMEOUT_MS = 5_000;
const DEFAULT_ALLOWED_PORTS = "443,8443";

const IPV4_REASONS: Record<string, ForbiddenReason> = {
  loopback: "loopback",
  private: "private",
  carrierGradeNat: "cgnat",
  linkLocal: "link_local",
  multicast: "multicast",
  unspecified: "unspecified",
};
const IPV6_REASONS: Record<string, ForbiddenReason> = {
  loopback: "loopback",
  uniqueLocal: "unique_local",
  linkLocal: "link_local",
  multicast: "multicast",
  unspecified: "unspecified",
};

/** Cloud metadata services, including two outside the link-local ranges. */
const METADATA_ADDRESSES = new Set([
  "169.254.169.254",
  "169.254.170.2", // AWS ECS task credentials
  "100.100.100.200", // Alibaba Cloud
  "168.63.129.16", // Azure wire server; publicly routable range
  "fd00:ec2::254", // AWS over IPv6
]);

/** Ranges `ipaddr.js` classifies as ordinary unicast. */
const EXTRA_RESERVED_V4 = [ipaddr.IPv4.parseCIDR("198.18.0.0/15")]; // benchmarking
const EXTRA_RESERVED_V6 = [
  ipaddr.IPv6.parseCIDR("2001::/23"), // IETF protocol assignments
  ipaddr.IPv6.parseCIDR("3fff::/20"), // documentation
];
/** The only IPv6 block allocated for public unicast. */
const GLOBAL_UNICAST_V6 = ipaddr.IPv6.parseCIDR("2000::/3");

/** Why `address` must not be contacted, or `null` when it is public. */
export function forbiddenAddressReason(address: string): ForbiddenReason | null {
  // Not an address: fail closed.
  if (!ipaddr.isValid(address)) return "reserved";

  // `process` unwraps IPv4-mapped IPv6, so ::ffff:127.0.0.1 is judged as 127.0.0.1.
  const ip = ipaddr.process(address);
  if (METADATA_ADDRESSES.has(ip.toString())) return "metadata";

  if (ip instanceof ipaddr.IPv4) {
    const range = ip.range();
    if (range !== "unicast") return IPV4_REASONS[range] ?? "reserved";
    return EXTRA_RESERVED_V4.some((cidr) => ip.match(cidr)) ? "reserved" : null;
  }

  const v6 = ip as ipaddr.IPv6;
  const range = v6.range();
  // Anything else non-unicast (NAT64, 6to4, Teredo, ...) can embed a private IPv4.
  if (range !== "unicast") return IPV6_REASONS[range] ?? "reserved";
  const isPublic = v6.match(GLOBAL_UNICAST_V6) && !EXTRA_RESERVED_V6.some((cidr) => v6.match(cidr));
  return isPublic ? null : "reserved";
}

function assertAllowedPort(url: URL): void {
  const allowed = (env.WEBHOOK_ALLOWED_PORTS || DEFAULT_ALLOWED_PORTS).split(",").map((port) => port.trim());
  // http only gets here outside production, where its default port is fine too.
  if (url.protocol === "http:") allowed.push("80");
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  if (!allowed.includes(port)) throw new ForbiddenDestinationError("port_not_allowed");
}

const systemResolver: HostResolver = (hostname) => dnsLookup(hostname, { all: true, verbatim: true });

/**
 * Resolve `rawUrl` and return the addresses it is safe to connect to.
 *
 * @throws ForbiddenDestinationError when the URL or any resolved address is
 *   refused. One private address among public ones refuses the whole host.
 * @throws DestinationUnresolvedError when the host has no address.
 */
export async function assertPublicDestination(
  rawUrl: string,
  options: DestinationOptions = {},
): Promise<PublicDestination> {
  let url: URL;
  try {
    // The WHATWG parser normalizes decimal, octal and hex IPv4 forms
    // (2130706433, 0x7f.1) to dotted quads and IDN hosts to punycode.
    url = new URL(rawUrl);
  } catch {
    throw new ForbiddenDestinationError("invalid_url");
  }

  const httpAllowed = env.NODE_ENV !== "production";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && httpAllowed)) {
    throw new ForbiddenDestinationError("scheme_not_allowed");
  }
  if (url.username || url.password) throw new ForbiddenDestinationError("credentials_not_allowed");
  assertAllowedPort(url);

  const host = url.hostname.replace(/^\[|\]$/g, "");
  let addresses: LookupAddress[];
  if (ipaddr.isValid(host)) {
    addresses = [{ address: host, family: ipaddr.parse(host).kind() === "ipv6" ? 6 : 4 }];
  } else {
    try {
      addresses = await Promise.race([
        (options.resolve ?? systemResolver)(host),
        sleep(DNS_TIMEOUT_MS, [] as LookupAddress[], { ref: false }),
      ]);
    } catch {
      throw new DestinationUnresolvedError();
    }
    if (addresses.length === 0) throw new DestinationUnresolvedError();
  }

  for (const { address } of addresses) {
    const reason = forbiddenAddressReason(address);
    if (reason) throw new ForbiddenDestinationError(reason);
  }
  return { url: url.href, addresses };
}

/** A `lookup` that ignores DNS and answers with the validated addresses. */
export function pinnedLookup(addresses: readonly LookupAddress[]): LookupFunction {
  return (_hostname, options, callback) => {
    const family = options.family === "IPv4" ? 4 : options.family === "IPv6" ? 6 : options.family;
    const usable = family ? addresses.filter((entry) => entry.family === family) : [...addresses];
    const first = usable[0];
    if (!first) {
      callback(Object.assign(new Error("no validated address"), { code: "ENOTFOUND" }), "");
    } else if (options.all) {
      callback(null, usable);
    } else {
      callback(null, first.address, first.family);
    }
  };
}

export interface PinnedRequest {
  method: string;
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
}

/**
 * Send a request to a validated destination and return the response status.
 * The URL keeps its hostname, so Host and TLS SNI are the original ones.
 *
 * @throws ForbiddenDestinationError (`redirect_refused`) on any 3xx response.
 */
export async function fetchPinned(destination: PublicDestination, request: PinnedRequest): Promise<number> {
  const dispatcher = new Agent({ connect: { lookup: pinnedLookup(destination.addresses) } });
  try {
    const response = await undiciFetch(destination.url, { ...request, redirect: "manual", dispatcher });
    if (response.status >= 300 && response.status < 400) {
      throw new ForbiddenDestinationError("redirect_refused", response.status);
    }
    return response.status;
  } finally {
    // Also drops the unread response body.
    await dispatcher.destroy();
  }
}
