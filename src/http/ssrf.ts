/**
 * The outbound address boundary (yourphr#897).
 *
 * Ported from ngdpbase's `src/http/ssrf.ts` (ngdpbase#1133, ngdpbase#1144), which was itself adapted from this
 * repository's own guard (yourphr#539, #817): one rule set in both products, as decided on yourphr#817.
 * Two tiers decide an address:
 *
 *   1. Mechanism — loopback, link-local (169.254.169.254), multicast, Teredo and the other ranges below.
 *      Never openable, by a setting or by anything else. A switch that could open them is "precisely the
 *      switch that gets left on" (ngdpbase `guardedFetch.ts`).
 *   2. Policy — RFC1918, CGNAT and IPv6 ULA. Denied by default, openable per range by the operator through
 *      `yourphr.security.egress.allowed-ranges` (and narrowed again by `denied-ranges`). Longest prefix wins;
 *      a tie goes to deny.
 *
 * THE REAL BOUNDARY IS AT CONNECT TIME, AFTER DNS. `validateUrl` is a courtesy that produces a friendly
 * error early; the guarded lookup (./guardedLookup.ts) runs for every connection, every redirect hop
 * included, and is what holds. A URL check cannot be the boundary: numeric host forms the resolver
 * understands (2130706433, 0x7f.0.0.1, 127.1) and DNS rebinding both walk past it.
 *
 * Kept from yourphr#817 part 1 and NOT in ngdpbase's lists (so this is the one place the two diverge, noted
 * on yourphr#897): 198.18.0.0/15 (benchmarking), 192.0.0.0/24 (IETF protocol assignments) and 64:ff9b:1::/48
 * (local-use NAT64) stay in the mechanism tier. Dropping them would loosen a guard that already refuses them.
 *
 * Pure functions on purpose: the rules are checkable without a socket, an engine or a filesystem.
 */
import ipaddr from 'ipaddr.js';

type Addr = ReturnType<typeof ipaddr.parse>;
type Cidr = readonly [Addr, number];

/** Message every refusal carries, so callers and tests recognise the guard's own decision. */
export const REFUSAL = 'refusing to connect to an internal address';

/** The operator-settable half of the boundary. Both lists hold IPv4 and IPv6 CIDRs. */
export interface EgressPolicy {
  /** Ranges refused in addition to the defaults. */
  deniedRanges: string[];
  /** Ranges permitted despite the defaults — e.g. a home instance opening its own LAN. */
  allowedRanges: string[];
}

/**
 * Tier 1 — the mechanism. Never overridable, by an allow-list or a profile.
 *
 * These are the addresses an editor cannot otherwise reach. On a LAN instance
 * the editor is already on the LAN, so the server reaching 192.168.x grants
 * them nothing new — but `127.0.0.1` on the server is a capability they do not
 * have, and that is the actual privilege boundary.
 *
 * Teredo is here rather than in the policy tier because its embedded IPv4 is
 * obfuscated and so cannot be decoded and judged the way NAT64 and 6to4 are.
 * The range is a legacy transition mechanism with no innocent use here.
 */
const MECHANISM_DENIED: readonly string[] = [
  '0.0.0.0/8',        // "this network", includes the unspecified address
  '127.0.0.0/8',      // loopback
  '169.254.0.0/16',   // link-local, includes the 169.254.169.254 metadata address
  '224.0.0.0/4',      // multicast
  '240.0.0.0/4',      // reserved
  '::/128',           // unspecified
  '::1/128',          // loopback
  'fe80::/10',        // link-local
  'ff00::/8',         // multicast
  '2001::/32',        // Teredo — undecodable, denied wholesale
  // Everything below is yourphr#817, and not in ngdpbase's lists:
  '192.0.0.0/24',     // IETF protocol assignments
  '198.18.0.0/15',    // benchmarking
  '64:ff9b:1::/48',   // local-use NAT64: embedded addresses are local by definition
  '::/96',            // IPv4-compatible IPv6 (RFC 4291, deprecated): ::a9fe:a9fe is 169.254.169.254 to a stack that honours it
  '::ffff:0:0:0/96',  // IPv4-translated (SIIT, RFC 2765): ::ffff:0:7f00:1 names 127.0.0.1
  '100::/64',         // discard-only (RFC 6666)
  'fec0::/10',        // site-local (RFC 3879, deprecated): internal by intent, and an old stack may still route it
  '2001:2::/48'       // IPv6 benchmarking (RFC 5180), the companion of 198.18.0.0/15
];

/**
 * Tier 2 — policy. Denied by default, and an allow-list entry may override it.
 *
 * This is the tier a home deployment typically opens to reach its own NAS or
 * another host on the same segment — what the `baseline` recommendation
 * describes, and which the operator opens themselves by setting the allow-list.
 * Nothing here reads a posture name.
 */
const DEFAULT_POLICY_DENIED: readonly string[] = [
  '10.0.0.0/8',       // RFC1918
  '172.16.0.0/12',    // RFC1918
  '192.168.0.0/16',   // RFC1918
  '100.64.0.0/10',    // RFC6598 carrier-grade NAT
  'fc00::/7'          // unique-local, includes fd00:ec2::254
];

/** The defaults alone: nothing opened, nothing extra denied. What a caller with no operator policy gets. */
export const DEFAULT_EGRESS_POLICY: EgressPolicy = { deniedRanges: [], allowedRanges: [] };

const MECHANISM_CIDRS: readonly Cidr[] = MECHANISM_DENIED.map((c) => ipaddr.parseCIDR(c));
const DEFAULT_POLICY_CIDRS: readonly Cidr[] = DEFAULT_POLICY_DENIED.map((c) => ipaddr.parseCIDR(c));

/**
 * The host as an address string, with the decorations URL parsing leaves on.
 *
 * `new URL('http://[::1]/').hostname` is the string `"[::1]"`, and
 * `net.isIP('[::1]')` is 0 — so a literal-address check that skips the
 * brackets concludes "not an address" and lets every IPv6 literal through.
 * That was measured reaching a live local service.
 */
export function normalizeHost(hostname: string): string {
  let host = hostname.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  const zone = host.indexOf('%');
  return zone === -1 ? host : host.slice(0, zone);
}

/**
 * Names that never leave the machine, refused before any resolution.
 *
 * The suffixes are the ones mDNS, container runtimes and cloud providers use
 * for names that are internal by definition.
 */
export function isBlockedHostname(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/\.$/, '');
  if (h === 'localhost') return true;
  return ['.localhost', '.local', '.internal'].some((suffix) => h.endsWith(suffix));
}

/** Build an IPv4 address from four octets, or null if any is out of range. */
function ipv4From(octets: number[]): Addr | null {
  return octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
    ? ipaddr.fromByteArray(octets)
    : null;
}

/**
 * Parse an address, unwrapping the IPv6 forms that carry an IPv4 destination.
 *
 * Returns null for anything unparseable, which callers treat as a refusal: an
 * address we cannot parse is not one we can vouch for, and the alternative is
 * connecting blind.
 *
 * `ipaddr.js` 2 decodes the short and numeric forms this comment used to say it
 * rejected — `127.1`, `0x7f.1`, `2130706433` all now parse, with the same octal
 * and hex reading the system resolver uses. The verdict on each is unchanged,
 * because what refuses them is the loopback range, not a parse failure; the
 * difference is that the guard now judges the address the resolver would reach
 * instead of refusing a string it could not read. That closes the differential
 * rather than covering it, so the null path here is the narrower fallback it
 * was always meant to be.
 */
function canonicalise(address: string): Addr | null {
  const parsed = parseRaw(address);
  if (!parsed) return null;
  if (parsed.kind() !== 'ipv6') return parsed;

  const v6 = parsed as ipaddr.IPv6;
  // ::ffff:0:0/96 — the documented bypass when a guard reads only the text.
  if (v6.isIPv4MappedAddress()) return v6.toIPv4Address();

  // Eight 16-bit groups; the `?? 0` only satisfies noUncheckedIndexedAccess.
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = v6.parts;
  // 64:ff9b::/96 — NAT64. The last 32 bits are the IPv4 destination, so on a
  // NAT64 deployment 64:ff9b::a9fe:a9fe reaches 169.254.169.254.
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    const v4 = ipv4From([g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff]);
    if (v4) return v4;
  }
  // 2002::/16 — 6to4. The IPv4 address sits in the second and third groups.
  if (g0 === 0x2002) {
    const v4 = ipv4From([g1 >> 8, g1 & 0xff, g2 >> 8, g2 & 0xff]);
    if (v4) return v4;
  }
  return v6;
}

/**
 * Does `addr` fall inside `cidr`?
 *
 * `ipaddr.parse` returns `IPv4 | IPv6`, and the two `match` signatures do not
 * unify — so the families are narrowed apart rather than cast across. A
 * cross-family comparison is false, never an error: an IPv4 address is not in
 * an IPv6 range, and mapped forms were already unwrapped by `canonicalise`.
 */
function inRange(addr: Addr, cidr: Cidr): boolean {
  if (addr.kind() !== cidr[0].kind()) return false;
  return addr.kind() === 'ipv4'
    ? (addr as ipaddr.IPv4).match(cidr as [ipaddr.IPv4, number])
    : (addr as ipaddr.IPv6).match(cidr as [ipaddr.IPv6, number]);
}

/** Longest prefix among `cidrs` that contains `addr`, or null when none does. */
function longestMatch(addr: Addr, cidrs: readonly Cidr[]): number | null {
  let best: number | null = null;
  for (const cidr of cidrs) {
    if (inRange(addr, cidr) && (best === null || cidr[1] > best)) {
      best = cidr[1];
    }
  }
  return best;
}

function maxPrefix(a: number | null, b: number | null): number | null {
  return a === null ? b : b === null ? a : Math.max(a, b);
}

/**
 * Rewrite an IPv6 literal that ends in a dotted quad (`::a.b.c.d`, `64:ff9b::a.b.c.d`) with the tail as two
 * hex groups. ipaddr.js reads `::8.8.8.8` as the IPv4-MAPPED `::ffff:808:808`, but the system resolver
 * (`inet_pton`) reads it as the IPv4-COMPATIBLE `::808:808`. Judging the mapped reading while the socket
 * connects to the other is a differential, so the tail is normalised first and both spellings are judged as
 * what the resolver makes of them. Anything that is not a clean dotted quad is left for ipaddr.js to refuse.
 */
function hexTail(host: string): string {
  const m = /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return host;
  const [a = 0, b = 0, c = 0, d = 0] = m.slice(2).map(Number);
  if ([a, b, c, d].some((n) => n > 255)) return host;
  const group = (hi: number, lo: number): string => ((hi << 8) | lo).toString(16);
  return `${m[1]}${group(a, b)}:${group(c, d)}`;
}

/** The address exactly as written, with no IPv6-to-IPv4 unwrapping; null when it does not parse. */
function parseRaw(address: string): Addr | null {
  try {
    return ipaddr.parse(hexTail(normalizeHost(address)));
  } catch {
    return null;
  }
}

/** Parse a CIDR list, silently dropping malformed entries — `reconcilePolicy` reports those. */
function parseList(ranges: readonly string[]): Cidr[] {
  const out: Cidr[] = [];
  for (const range of ranges) {
    try {
      out.push(ipaddr.parseCIDR(range));
    } catch {
      // Reported at boot by reconcilePolicy; ignoring it here would be the
      // only place a malformed range could widen access.
    }
  }
  return out;
}

/**
 * Tier 1 only: is this an address no configuration may permit?
 *
 * Separate from `isAddressAllowed` so the mechanism can be asserted on its own
 * — a profile or an allow-list that could reach these would be a control that
 * can be switched off, which is not a control.
 */
export function isMechanismDenied(address: string): boolean {
  const addr = canonicalise(address);
  if (!addr) return true;
  return longestMatch(addr, MECHANISM_CIDRS) !== null;
}

/**
 * The full decision for one address.
 *
 * Order, and the reasoning behind it:
 *
 *   1. Unparseable  -> refuse. Fail closed.
 *   2. Tier 1       -> refuse, whatever the policy says.
 *   3. Explicit policy, longest prefix wins; a tie goes to deny. Explicit
 *      entries outrank the built-in defaults at equal length, mirroring the
 *      profile rule that an explicit key always beats a preset (ngdpbase#1137).
 *   4. Built-in policy defaults -> refuse.
 *   5. Otherwise public -> allow.
 *
 * Longest-prefix is the ROUTING convention, chosen deliberately over the
 * access-control conventions (iptables, Cisco ACLs and AWS NACLs all resolve
 * by rule order). It is used here because the values are routes: specificity
 * is intrinsic to a CIDR and needs no operator-maintained ordering, which in a
 * JSON config would drift silently.
 */
export function isAddressAllowed(address: string, policy: EgressPolicy): boolean {
  const addr = canonicalise(address);
  if (!addr) return false;
  if (longestMatch(addr, MECHANISM_CIDRS) !== null) return false;

  // A deny entry is judged against the address as written too, not only against the IPv4 it decodes to,
  // so an operator can refuse a whole transition prefix (`64:ff9b::/96`, `2002::/16`) and not just the
  // private IPv4s inside it. Allow entries are judged on the decoded address only: opening NAT64 or 6to4
  // is done by naming the IPv4 range it reaches.
  const denied = parseList(policy.deniedRanges);
  const raw = parseRaw(address);
  const deniedPrefix = maxPrefix(longestMatch(addr, denied), raw ? longestMatch(raw, denied) : null);
  const allowedPrefix = longestMatch(addr, parseList(policy.allowedRanges));
  if (deniedPrefix !== null || allowedPrefix !== null) {
    if (allowedPrefix === null) return false;
    if (deniedPrefix === null) return true;
    return allowedPrefix > deniedPrefix;
  }

  return longestMatch(addr, DEFAULT_POLICY_CIDRS) === null;
}

/**
 * The early, friendly check. NOT the boundary — see the file header.
 *
 * A host that is not a literal address passes here and is judged at connect
 * time instead, which is the only place a name's resolution can be seen.
 */
export function validateUrl(
  raw: string,
  policy: EgressPolicy = DEFAULT_EGRESS_POLICY
): { ok: true; url: URL } | { ok: false; reason: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: 'not a valid URL' };
  }
  // An exact allow-list, not `startsWith('http')` — which accepts `httpfoo:`
  // and happens to be safe only because fetch rejects unknown schemes.
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, reason: `unsupported scheme ${url.protocol}` };
  }
  const host = normalizeHost(url.hostname);
  if (isBlockedHostname(host)) {
    return { ok: false, reason: `${REFUSAL}: ${host}` };
  }
  if (canonicalise(host) && !isAddressAllowed(host, policy)) {
    return { ok: false, reason: `${REFUSAL}: ${host}` };
  }
  return { ok: true, url };
}

/**
 * Reconcile the two configured lists at BOOT, so a contradiction is a startup
 * message rather than one dropped image months later — which would surface as
 * a `fetch` warning indistinguishable from the remote host being down.
 *
 * An overlap between the lists is the normal case and not a conflict: the
 * allow-list exists to narrow the deny-list. Only these are contradictions.
 */
export interface ReconciledPolicy {
  /** Every contradiction, human-readable. */
  conflicts: string[];
  /** Ranges that do not parse as CIDR. No safe silent resolution — see ngdpbase#1152. */
  malformed: string[];
  /** Ranges present verbatim in both lists. A prefix-length tie; the deny wins. */
  duplicates: string[];
}

export function reconcilePolicy(
  deniedRanges: readonly string[],
  allowedRanges: readonly string[]
): ReconciledPolicy {
  const conflicts: string[] = [];
  // ngdpbase#1144: the three flagged cases are not equivalent, and a caller that can
  // only see message strings cannot tell them apart. `malformed` has no safe
  // silent resolution — dropping a malformed DENY fails open — while the other
  // two resolve by convention (D8).
  const malformed: string[] = [];
  const duplicates: string[] = [];

  for (const [label, ranges] of [['denied-ranges', deniedRanges], ['allowed-ranges', allowedRanges]] as const) {
    for (const range of ranges) {
      try {
        ipaddr.parseCIDR(range);
      } catch {
        conflicts.push(`${label}: '${range}' is not a valid CIDR range`);
        malformed.push(range);
      }
    }
  }

  for (const range of allowedRanges) {
    let cidr: Cidr;
    try {
      cidr = ipaddr.parseCIDR(range);
    } catch {
      continue; // already reported above
    }
    const hits = MECHANISM_CIDRS.filter((m) => cidrsIntersect(cidr, m));
    if (hits.length > 0) {
      conflicts.push(
        `allowed-ranges: '${range}' covers an address range that is never permitted ` +
        `(${hits.map(([a, p]) => `${a.toString()}/${p}`).join(', ')}). ` +
        'Loopback, link-local and multicast are the mechanism, not policy.'
      );
    }
  }

  const deniedSet = new Set(deniedRanges);
  for (const range of allowedRanges) {
    if (deniedSet.has(range)) {
      conflicts.push(`'${range}' appears verbatim in both denied-ranges and allowed-ranges — the deny wins`);
      duplicates.push(range);
    }
  }

  return { conflicts, malformed, duplicates };
}

/** Do two CIDRs overlap at all? True when either network address falls inside the other. */
function cidrsIntersect(a: Cidr, b: Cidr): boolean {
  return inRange(a[0], b) || inRange(b[0], a);
}

/**
 * Is this address refused under the defaults alone? The shape the pre-#897 guard exported; kept for the
 * harness and for callers that hold no operator policy. Anything with a policy calls `isAddressAllowed`.
 */
export function isBlockedIp(address: string, policy: EgressPolicy = DEFAULT_EGRESS_POLICY): boolean {
  return !isAddressAllowed(address, policy);
}
