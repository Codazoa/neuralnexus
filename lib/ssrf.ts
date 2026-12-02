import { isIP } from 'node:net';
import * as dns from 'node:dns';

/**
 * SSRF guard for feed urls (issue #62).
 *
 * Feed urls are fetched *server-side* in three places: `fetchFeedTitle`
 * (lib/feedmeta) when a feed is added, and `freshFeed` (app/api/feeds/links)
 * on every refresh. rss-parser will happily fetch any http(s) url it is
 * given — so a feed url like `http://192.168.1.1:80` (router admin),
 * `http://169.254.169.254/` (cloud metadata) or a docker-bridge gateway is
 * a server-side request forgery: the response body comes back in the API
 * JSON (content exfiltration) and the error messages leak which ports are
 * open (scan oracle).
 *
 * The guard enforces, at both add-time and fetch-time:
 *   1. the url must be http/https;
 *   2. every IP the host resolves to must be a *public* address —
 *      loopback, private, link-local, CGNAT, multicast and other reserved
 *      ranges are rejected (fail closed on unresolvable or mixed answers).
 *
 * Known limitation: DNS is re-resolved by the HTTP client at connect time,
 * so a DNS-rebinding flip in the millisecond between check and connect is
 * not covered. Pinning the resolved IP in a custom agent would close that
 * window; for a single-user LAN app the check-then-fetch race is accepted.
 */

export class SafeUrlError extends Error {}

/** Parse an IPv4/IPv6 string to a 16-byte buffer (IPv4 expanded to 16 bytes). */
function ipToBytes(ip: string): Buffer | null {
  const v4 = ipToBytesV4(ip);
  if (v4) return v4;
  return ipToBytesV6(ip);
}

function ipToBytesV4(ip: string): Buffer | null {
  if (isIP(ip) !== 4) return null;
  const parts = ip.split('.').map((p) => parseInt(p, 10));
  if (parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return null;
  const out = Buffer.alloc(16);
  out[12] = parts[0];
  out[13] = parts[1];
  out[14] = parts[2];
  out[15] = parts[3];
  return out;
}

function ipToBytesV6(ip: string): Buffer | null {
  // Strip a zone id (fe80::1%eth0) — it can never appear in a url host we
  // care about, but reject rather than misparse.
  const bare = ip.split('%')[0];
  const halves = bare.split('::');
  if (halves.length > 2) return null;
  let groups: string[];
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves[1] ? halves[1].split(':') : [];
    // A dotted-IPv4 tail (::ffff:1.2.3.4) would put 4 dots in one group —
    // reject: we fail closed on anything we cannot parse exactly.
    if (left.some((g) => g.includes('.')) || right.some((g) => g.includes('.'))) return null;
    if (left.length + right.length > 7) return null;
    const pad = 8 - left.length - right.length;
    groups = [...left, ...Array<string>(pad).fill('0'), ...right];
  } else {
    if (bare.includes('.')) return null;
    groups = bare.split(':');
    if (groups.length !== 8) return null;
  }
  const out = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) {
    const g = groups[i];
    if (g.length > 4 || !/^[0-9a-fA-F]+$/.test(g)) return null;
    out.writeUInt16BE(parseInt(g, 16), i * 2);
  }
  return out;
}

/** True when the address falls in a range the app must never fetch. */
export function isBlockedIp(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map((p) => parseInt(p, 10));
    if (a === 0) return true; // 0.0.0.0/8 — "this" network
    if (a === 10) return true; // 10/8 private
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64/10 CGNAT
    if (a === 127) return true; // 127/8 loopback
    if (a === 169 && b === 254) return true; // 169.254/16 link-local (+ metadata 169.254.169.254)
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12 private
    if (a === 192 && (b === 0 || b === 2 || b === 168)) return true; // 192.0.0/24, TEST-NET-1, 192.168/16
    if (a === 192 && b === 88 && parseInt(ip.split('.')[3], 10) === 99) return true; // 192.88.99/24 6to4 relay
    if (a === 198 && (b === 18 || b === 19)) return true; // 198.18/15 benchmark
    if (a === 198 && b === 51 && parseInt(ip.split('.')[3], 10) === 100) return true; // TEST-NET-2
    if (a === 203 && b === 0 && parseInt(ip.split('.')[3], 10) === 113) return true; // TEST-NET-3
    if (a >= 224) return true; // 224/4 multicast + 240/4 reserved
    return false;
  }
  if (isIP(ip) === 6) {
    const b = ipToBytesV6(ip);
    if (!b) return true; // unparseable → fail closed
    const allZero = b.every((x) => x === 0);
    if (allZero) return true; // ::/128 unspecified
    if (b.slice(0, 15).every((x) => x === 0) && b[15] === 1) return true; // ::1/128 loopback
    if (b[0] === 0xfc || b[0] === 0xfd) return true; // fc00::/7 unique-local
    if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return true; // fe80::/10 link-local
    if (b[0] === 0xff) return true; // ff00::/8 multicast
    if (b[0] === 0x64 && b[1] === 0xff && b[2] === 0x9b) return true; // 64:ff9b::/96 NAT64
    if (b[0] === 0x20 && b[1] === 0x02) return true; // 2002::/16 6to4 (embeds IPv4)
    if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return true; // 2001:db8::/32 documentation
    if (b[0] === 0x10 && b[1] === 0 && b[2] === 0 && b[3] === 0) return true; // 100::/64 discard
    return false;
  }
  return true; // not an IP literal and not resolvable → fail closed
}

/**
 * Validate a feed url before the server fetches it. Resolves the hostname
 * and rejects if ANY resolved address is in a blocked range (a host that
 * serves both a public and a private answer is treated as untrusted).
 *
 * @throws {SafeUrlError} with a generic, client-safe message.
 */
export async function assertSafeFeedUrl(rawUrl: string): Promise<void> {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new SafeUrlError('Feed url must be a valid http(s) url');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new SafeUrlError('Feed url must use http or https');
  }
  const host = u.hostname;
  if (!host) {
    throw new SafeUrlError('Feed url must have a host');
  }
  if (isIP(host)) {
    if (isBlockedIp(host)) {
      throw new SafeUrlError('Feed url points to a reserved network address');
    }
    return;
  }
  let addrs: { address: string }[];
  try {
    addrs = await dns.promises.lookup(host, { all: true, verbatim: true });
  } catch {
    throw new SafeUrlError('Feed host could not be resolved');
  }
  if (!addrs.length) {
    throw new SafeUrlError('Feed host could not be resolved');
  }
  for (const a of addrs) {
    if (isBlockedIp(a.address)) {
      throw new SafeUrlError('Feed url points to a reserved network address');
    }
  }
}

/**
 * Reduce a feed-fetch failure to a generic, client-safe string (issue #62).
 * The raw upstream error text used to be echoed into the API response, which
 * turned /api/feeds/links into a port-scan oracle (ECONNREFUSED vs timeout
 * vs 404 vs 403). Only a small fixed set of categories is surfaced.
 */
export function safeFeedError(e: unknown): string {
  if (e instanceof SafeUrlError) return e.message;
  if (e instanceof Error && /empty feed/i.test(e.message)) return 'empty feed';
  const msg = e instanceof Error ? e.message : String(e);
  if (/statuscode/i.test(msg)) return 'Feed fetch failed';
  if (
    /ECONNREFUSED|ETIMEDOUT|ESOCKETTIMEDOUT|ENETUNREACH|EHOSTUNREACH|EAI_AGAIN|timeout|aborted|socket/i.test(
      msg
    )
  ) {
    return 'Could not connect to feed';
  }
  return 'Feed fetch failed';
}
