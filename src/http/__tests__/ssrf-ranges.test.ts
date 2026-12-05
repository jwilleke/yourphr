import { describe, expect, it } from 'vitest';
import { guardedLookup, ESSRF_BLOCKED, type Resolver } from '../guardedLookup.js';
import { isBlockedIp, isAddressAllowed, isMechanismDenied, validateUrl, reconcilePolicy, DEFAULT_EGRESS_POLICY } from '../ssrf.js';

describe('the SSRF guard covers the special-purpose ranges it missed (yourphr#817)', () => {
  it('blocks 198.18.0.0/15 (benchmarking) and 192.0.0.0/24 (IETF), not their neighbours', () => {
    for (const ip of ['198.18.0.1', '198.19.255.254', '192.0.0.8']) expect(isBlockedIp(ip), ip).toBe(true);
    for (const ip of ['198.17.255.255', '198.20.0.1', '192.0.2.1', '192.0.1.1']) expect(isBlockedIp(ip), ip).toBe(false);
  });

  it('judges the IPv4 inside a NAT64 address — internal blocked, public allowed', () => {
    expect(isBlockedIp('64:ff9b::10.0.0.1')).toBe(true);
    expect(isBlockedIp('64:ff9b::a9fe:a9fe')).toBe(true); // 169.254.169.254, the metadata endpoint
    expect(isBlockedIp('64:ff9b::7f00:1')).toBe(true); // 127.0.0.1
    expect(isBlockedIp('64:ff9b::8.8.8.8')).toBe(false);
    expect(isBlockedIp('64:ff9b:1::1')).toBe(true); // local-use NAT64 prefix
  });

  it('judges the IPv4 inside a 6to4 address', () => {
    expect(isBlockedIp('2002:c0a8:0101::1')).toBe(true); // 192.168.1.1
    expect(isBlockedIp('2002:0a00:0001::')).toBe(true); // 10.0.0.1
    expect(isBlockedIp('2002:0808:0808::1')).toBe(false); // 8.8.8.8
  });

  it('still blocks what it blocked, still allows a public IPv6, and refuses what it cannot parse', () => {
    for (const ip of ['127.0.0.1', '::1', 'fd00:ec2::254', 'fe80::1%eth0', '::ffff:10.0.0.1']) expect(isBlockedIp(ip), ip).toBe(true);
    expect(isBlockedIp('2606:4700:4700::1111')).toBe(false);
    expect(isBlockedIp('1:2:3:4:5:6:7:8:9')).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Every special-purpose range named on yourphr#817, plus the IPv6 forms that carry an IPv4 destination, proven
// against the whole decision (`isAddressAllowed` with the default policy), the early URL check and the connect-time
// lookup. A row is a range; a "public" row beside it proves the guard still lets the legitimate address through.
// ---------------------------------------------------------------------------------------------------------------

const OPEN_EVERYTHING = { deniedRanges: [], allowedRanges: ['0.0.0.0/0', '::/0'] };

/** [range, addresses inside it that must be refused, even when an operator opens everything]. */
const NEVER_OPENABLE: [string, string[]][] = [
  ['NAT64 local-use 64:ff9b:1::/48', ['64:ff9b:1::1', '64:ff9b:1::808:808', '64:ff9b:1:ffff:ffff:ffff:ffff:ffff']],
  ['Teredo 2001::/32', ['2001::1', '2001:0:4136:e378:8000:63bf:3fff:fdd2', '2001:0:ffff:ffff::1']],
  ['IPv4-compatible IPv6 ::/96', ['::7f00:1', '::a9fe:a9fe', '::a00:1', '::808:808', '::8.8.8.8', '::127.0.0.1', '::169.254.169.254']],
  ['IPv4-translated (SIIT) ::ffff:0:0:0/96', ['::ffff:0:7f00:1', '::ffff:0:a9fe:a9fe', '::ffff:0:808:808', '::ffff:0:127.0.0.1']],
  ['IPv6 discard-only 100::/64', ['100::', '100::1', '100:0:0:0:ffff:ffff:ffff:ffff']],
  ['IPv6 site-local fec0::/10', ['fec0::1', 'feff:ffff::1']],
  ['IPv6 benchmarking 2001:2::/48', ['2001:2::1', '2001:2:0:ffff::1']],
  ['IPv4 benchmarking 198.18.0.0/15', ['198.18.0.1', '198.19.255.254']],
  ['IPv4 IETF protocol assignments 192.0.0.0/24', ['192.0.0.1', '192.0.0.255']],
  ['IPv4-mapped loopback and link-local', ['::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:169.254.169.254', '0:0:0:0:0:ffff:a9fe:a9fe']]
];

/** NAT64 and 6to4 carry an IPv4 destination, which is judged as if it were the address itself. */
const REFUSED_BY_EMBEDDED_IPV4: [string, string][] = [
  ['NAT64 → 10.0.0.1', '64:ff9b::a00:1'],
  ['NAT64 → 172.16.0.1', '64:ff9b::ac10:1'],
  ['NAT64 → 192.168.1.1', '64:ff9b::c0a8:101'],
  ['NAT64 → 100.64.0.1 (CGNAT)', '64:ff9b::6440:1'],
  ['NAT64 → 127.0.0.1', '64:ff9b::7f00:1'],
  ['NAT64 → 169.254.169.254 (dotted form)', '64:ff9b::169.254.169.254'],
  ['NAT64 → 0.0.0.0', '64:ff9b::'],
  ['NAT64 → 224.0.0.1', '64:ff9b::e000:1'],
  ['6to4 → 10.0.0.1', '2002:a00:1::'],
  ['6to4 → 172.16.0.1', '2002:ac10:1::5'],
  ['6to4 → 192.168.1.1', '2002:c0a8:101::1'],
  ['6to4 → 127.0.0.1', '2002:7f00:1::1'],
  ['6to4 → 169.254.169.254', '2002:a9fe:a9fe::1'],
  ['6to4 → 198.18.0.1', '2002:c612:1::1'],
  ['6to4 → 0.0.0.0', '2002::']
];

describe('yourphr#817: every special-purpose range is refused', () => {
  for (const [range, addresses] of NEVER_OPENABLE) {
    it(`${range} is refused by default, and no allow-list opens it`, () => {
      for (const ip of addresses) {
        expect(isAddressAllowed(ip, DEFAULT_EGRESS_POLICY), `${ip} by default`).toBe(false);
        expect(isMechanismDenied(ip), `${ip} is mechanism-tier`).toBe(true);
        expect(isAddressAllowed(ip, OPEN_EVERYTHING), `${ip} with everything allowed`).toBe(false);
        expect(isAddressAllowed(ip, { deniedRanges: [], allowedRanges: [`${ip}/${ip.includes(':') ? 128 : 32}`] }), `${ip} allowed by its own /32`).toBe(false);
      }
    });
  }

  for (const [label, ip] of REFUSED_BY_EMBEDDED_IPV4) {
    it(`${label} is refused`, () => {
      expect(isAddressAllowed(ip, DEFAULT_EGRESS_POLICY)).toBe(false);
    });
  }

  it('lets a NAT64 or 6to4 address through only when its IPv4 destination is public', () => {
    for (const ip of ['64:ff9b::808:808', '64:ff9b::8.8.8.8', '64:ff9b::1.1.1.1', '2002:808:808::1', '2002:101:101::']) {
      expect(isAddressAllowed(ip, DEFAULT_EGRESS_POLICY), ip).toBe(true);
    }
  });

  it('opens a NAT64 or 6to4 address to a LAN only by opening the IPv4 range it reaches', () => {
    const lan = { deniedRanges: [], allowedRanges: ['192.168.68.0/24'] };
    expect(isAddressAllowed('64:ff9b::c0a8:4414', lan)).toBe(true); // 192.168.68.20
    expect(isAddressAllowed('2002:c0a8:4414::1', lan)).toBe(true);
    expect(isAddressAllowed('64:ff9b::c0a8:101', lan)).toBe(false); // 192.168.1.1
    expect(isAddressAllowed('2002:c0a8:101::1', lan)).toBe(false);
    // The prefix itself is not an allow-list target: allowing 64:ff9b::/96 opens nothing private.
    const prefix = { deniedRanges: [], allowedRanges: ['64:ff9b::/96', '2002::/16'] };
    expect(isAddressAllowed('64:ff9b::a00:1', prefix)).toBe(false);
    expect(isAddressAllowed('2002:a00:1::', prefix)).toBe(false);
  });

  it('does not judge the dotted tail of ::a.b.c.d as the IPv4-mapped address (a parser differential)', () => {
    // ipaddr.js reads `::8.8.8.8` as ::ffff:808:808 (public, allowed), the system resolver as ::808:808.
    expect(isAddressAllowed('::8.8.8.8', DEFAULT_EGRESS_POLICY)).toBe(false);
    expect(isAddressAllowed('::ffff:8.8.8.8', DEFAULT_EGRESS_POLICY)).toBe(true);
    expect(isAddressAllowed('::ffff:808:808', DEFAULT_EGRESS_POLICY)).toBe(true);
    expect(isAddressAllowed('::ffff:10.0.0.1', DEFAULT_EGRESS_POLICY)).toBe(false);
  });

  it('refuses a dotted tail it cannot read cleanly', () => {
    for (const ip of ['::300.1.1.1', '::1.2.3', '::1.2.3.4.5', '64:ff9b::256.0.0.1']) {
      expect(isAddressAllowed(ip, DEFAULT_EGRESS_POLICY), ip).toBe(false);
    }
  });

  it('does not touch what must stay reachable', () => {
    for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '2001:4860:4860::8888', '2a00:1450:4001::200e', '2001:200::1', '198.17.255.255', '198.20.0.1', '192.0.1.1', '192.0.2.1']) {
      expect(isAddressAllowed(ip, DEFAULT_EGRESS_POLICY), ip).toBe(true);
    }
  });

  it('keeps RFC1918, CGNAT and ULA a policy matter an operator can open', () => {
    expect(isAddressAllowed('10.1.2.3', DEFAULT_EGRESS_POLICY)).toBe(false);
    expect(isAddressAllowed('10.1.2.3', { deniedRanges: [], allowedRanges: ['10.1.0.0/16'] })).toBe(true);
    expect(isAddressAllowed('fd12::1', { deniedRanges: [], allowedRanges: ['fd12::/32'] })).toBe(true);
  });

  it('reports an allow-list entry that reaches one of the new ranges, at boot', () => {
    for (const range of ['::/96', '::7f00:1/128', '::ffff:0:0:0/96', '100::/64', 'fec0::/10', '2001:2::/48']) {
      expect(reconcilePolicy([], [range]).conflicts.length, range).toBeGreaterThan(0);
    }
  });
});

describe('yourphr#817: an operator can refuse a whole transition prefix', () => {
  it('denies NAT64 and 6to4 wholesale, even for a public IPv4 inside', () => {
    const policy = { deniedRanges: ['64:ff9b::/96', '2002::/16'], allowedRanges: [] };
    expect(isAddressAllowed('64:ff9b::808:808', policy)).toBe(false);
    expect(isAddressAllowed('2002:808:808::1', policy)).toBe(false);
    expect(isAddressAllowed('8.8.8.8', policy)).toBe(true);
    expect(isAddressAllowed('2606:4700:4700::1111', policy)).toBe(true);
  });

  it('still lets a denied IPv4 range catch the address a transition prefix carries', () => {
    const policy = { deniedRanges: ['8.8.8.0/24'], allowedRanges: [] };
    expect(isAddressAllowed('64:ff9b::808:808', policy)).toBe(false);
    expect(isAddressAllowed('2002:808:808::1', policy)).toBe(false);
    expect(isAddressAllowed('::ffff:8.8.8.8', policy)).toBe(false);
  });
});

describe('yourphr#817: the URL check and the connect-time lookup refuse the same addresses', () => {
  const urlOf = (ip: string) => `http://[${ip}]/fhir`;
  const resolverTo = (addresses: string[]): Resolver => (_host, _opts, cb) =>
    cb(null, addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));

  const everyRefused = [...NEVER_OPENABLE.flatMap(([, ips]) => ips.filter((ip) => ip.includes(':'))), ...REFUSED_BY_EMBEDDED_IPV4.map(([, ip]) => ip)];

  it('validateUrl refuses every address above as a bracketed literal', () => {
    for (const ip of everyRefused) {
      expect(validateUrl(urlOf(ip)).ok, ip).toBe(false);
    }
  });

  it('guardedLookup refuses a name that resolves to any address above', async () => {
    for (const ip of everyRefused) {
      const lookup = guardedLookup(DEFAULT_EGRESS_POLICY, resolverTo([ip]));
      const { err } = await new Promise<{ err: NodeJS.ErrnoException | null }>((resolve) =>
        (lookup as unknown as (h: string, o: unknown, c: (e: NodeJS.ErrnoException | null) => void) => void)('example.test', { all: true }, (e) => resolve({ err: e })));
      expect(err?.code, ip).toBe(ESSRF_BLOCKED);
    }
  });

  it('guardedLookup refuses one bad record among good ones', async () => {
    const lookup = guardedLookup(DEFAULT_EGRESS_POLICY, resolverTo(['8.8.8.8', '::a9fe:a9fe']));
    const { err } = await new Promise<{ err: NodeJS.ErrnoException | null }>((resolve) =>
      (lookup as unknown as (h: string, o: unknown, c: (e: NodeJS.ErrnoException | null) => void) => void)('example.test', { all: true }, (e) => resolve({ err: e })));
    expect(err?.code).toBe(ESSRF_BLOCKED);
  });
});
