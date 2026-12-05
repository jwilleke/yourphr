/**
 * Does the SSRF guard actually refuse? (yourphr#539)
 *
 * The gate for Phase 2 is not "an SSRF guard exists", it is "SSRF tests that fail when the guard is
 * removed". These run with no database and no patient data, so unlike every other harness here they
 * run in CI on every push.
 *
 * Mirrors the Go suite's cases, plus the ones this project learned the hard way.
 *
 *   npm run ssrf
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fakeHostTransport, fakeOrigin } from './lib/fake-hosts.js';
import { isBlockedHostname, isBlockedIp, isMechanismDenied, validateUrl, REFUSAL } from '../src/http/ssrf.js';
import { OutboundHttp } from '../src/http/index.js';

const results: { name: string; ok: boolean; detail: string }[] = [];
function check(name: string, ok: boolean, detail = ''): void {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

async function main(): Promise<void> {
  console.log('\nblocked addresses\n');

  // Every one of these is a way to say "the machine I am running on", or a way into the network it
  // sits in. The metadata addresses are the classic SSRF prize: credentials, with no auth.
  const mustBlock = [
    '127.0.0.1',
    '127.0.0.2',
    '0.0.0.0',
    '10.0.0.5',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.10',
    '169.254.169.254', // AWS/GCP/Azure metadata
    '169.254.1.1',
    '100.64.0.1', // carrier-grade NAT
    '::1',
    '::',
    'fd00::1',
    'fd00:ec2::254', // IPv6 metadata
    'fe80::1',
    '::ffff:127.0.0.1', // IPv4-mapped IPv6 — a documented bypass when only the text is checked
    '::ffff:169.254.169.254',
    'fe80::1%eth0', // zone index must not defeat the parse
  ];
  for (const ip of mustBlock) {
    check(`blocks ${ip}`, isBlockedIp(ip));
  }

  console.log('\nallowed addresses (a guard that blocks everything is not a guard)\n');
  for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946', '172.32.0.1', '11.0.0.1']) {
    check(`allows ${ip}`, !isBlockedIp(ip));
  }

  console.log('\nunparseable addresses fail closed\n');
  for (const bad of ['', 'not-an-address', '999.999.999.999', '127.0.0']) {
    check(`refuses ${bad || '(empty)'}`, isBlockedIp(bad));
  }

  console.log('\nhostnames\n');
  for (const h of ['localhost', 'LOCALHOST', 'localhost.', 'foo.localhost', 'printer.local', 'db.internal']) {
    check(`blocks ${h}`, isBlockedHostname(h));
  }
  for (const h of ['example.com', 'fhir.epic.com', 'localhost.example.com']) {
    check(`allows ${h}`, !isBlockedHostname(h));
  }

  console.log('\nURL validation\n');
  check('rejects a loopback URL', !validateUrl('http://127.0.0.1:8080/fhir').ok);
  check('rejects a localhost URL', !validateUrl('https://localhost/fhir').ok);
  check('rejects a bracketed IPv6 loopback', !validateUrl('http://[::1]/fhir').ok);
  check('rejects file://', !validateUrl('file:///etc/passwd').ok);
  check('rejects gopher://', !validateUrl('gopher://example.com/').ok);
  check('rejects an unparseable URL', !validateUrl('http://[').ok);
  check('allows a public URL', validateUrl('https://fhir.example.com/r4').ok);

  console.log('\negress policy (yourphr#897): the operator opens a range, never the mechanism\n');
  const lan = { deniedRanges: [], allowedRanges: ['192.168.68.0/24'] };
  check('opens an allowed LAN range', validateUrl('http://192.168.68.20/fhir', lan).ok);
  check('keeps the rest of RFC1918 closed', !validateUrl('http://192.168.1.20/fhir', lan).ok && !validateUrl('http://10.0.0.5/fhir', lan).ok);
  check('keeps CGNAT closed by default', !validateUrl('http://100.64.0.1/fhir', lan).ok);
  for (const ip of ['127.0.0.1', '169.254.169.254', '224.0.0.1', '0.0.0.0', '::1', 'fe80::1', '2001::1', '198.18.0.1', '192.0.0.8', '64:ff9b:1::1', '::a9fe:a9fe', '::ffff:0:7f00:1', '100::1', 'fec0::1', '2001:2::1']) {
    check(`never opens ${ip}, even when allowed`, !validateUrl(`http://${ip.includes(':') ? `[${ip}]` : ip}/`, { deniedRanges: [], allowedRanges: ['0.0.0.0/0', '::/0', ip.includes(':') ? `${ip}/128` : `${ip}/32`] }).ok && isMechanismDenied(ip));
  }
  check('judges NAT64 by the address inside', !validateUrl('http://[64:ff9b::a9fe:a9fe]/', lan).ok && validateUrl('http://[64:ff9b::808:808]/', lan).ok);
  check('opens a NAT64 address whose embedded IPv4 is in an allowed range', validateUrl('http://[64:ff9b::c0a8:4414]/', lan).ok);
  check('judges 6to4 by the address inside', !validateUrl('http://[2002:7f00:0001::1]/', lan).ok);
  check('refuses IPv4-compatible IPv6 (::a.b.c.d is not the mapped address ipaddr.js reads it as)', !validateUrl('http://[::8.8.8.8]/', lan).ok && !validateUrl('http://[::a9fe:a9fe]/', lan).ok);
  check('lets a denied transition prefix refuse a public address inside it', !validateUrl('http://[64:ff9b::808:808]/', { deniedRanges: ['64:ff9b::/96'], allowedRanges: [] }).ok);

  console.log('\nlive connections\n');

  // A real loopback server. The guard must refuse to reach it even though it is there and answering.
  let targetHits = 0;
  const target = createServer((_req, res) => {
    targetHits++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"secret":"reached the internal service"}');
  });
  await new Promise<void>((done) => target.listen(0, '127.0.0.1', done));
  const port = (target.address() as AddressInfo).port;

  const http = new OutboundHttp();
  let refused = '';
  try {
    await http.get(`http://127.0.0.1:${port}/`);
  } catch (err) {
    refused = (err as Error).message;
  }
  check('refuses a direct loopback connection', refused.includes(REFUSAL), refused || 'NOTHING THROWN');

  // The case a base-URL check cannot see: the first URL is fine, the redirect is not.
  const redirector = createServer((_req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${port}/` });
    res.end();
  });
  await new Promise<void>((done) => redirector.listen(0, '127.0.0.1', done));
  const redirectPort = (redirector.address() as AddressInfo).port;

  // The first hop reaches the redirector by NAME through an injected transport (yourphr#899), so it gets
  // past the guard honestly; the redirect it answers with is a loopback literal, judged on its own hop.
  const viaTransport = new OutboundHttp({ transport: fakeHostTransport() });
  let redirectRefused = '';
  try {
    await viaTransport.get(`${fakeOrigin(redirectPort)}/`);
  } catch (err) {
    redirectRefused = (err as Error).message;
  }
  check('refuses a redirect toward an internal address', redirectRefused.includes(REFUSAL), redirectRefused || 'NOTHING THROWN');
  check('the redirect target was never contacted', targetHits === 0, `${targetHits} request(s)`);

  // The obfuscated numeric form. WHICH layer refuses is platform-dependent — the BSD resolver
  // expands 2130706433 to 127.0.0.1 so the guard catches it, while glibc rejects the name outright
  // so it never reaches the guard. Both mean nothing connected, which is the property under test.
  // This exact split turned the equivalent Go test green on macOS and red on Ubuntu CI today.
  let obfuscated = '';
  try {
    await http.get(`http://2130706433:${port}/`);
  } catch (err) {
    obfuscated = (err as Error).message;
  }
  check(
    'refuses an obfuscated numeric loopback host',
    obfuscated.includes(REFUSAL) || /ENOTFOUND|getaddrinfo|no such host|EAI_AGAIN/i.test(obfuscated),
    obfuscated || 'NOTHING THROWN'
  );

  target.close();
  redirector.close();

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
