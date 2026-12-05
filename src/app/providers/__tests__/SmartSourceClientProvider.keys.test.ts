/**
 * Which instance key a refresh signs with (yourphr#1050). Epic requires a different JWK Set URL for
 * non-production and production and advises a different key behind each: a sandbox entry signs with
 * the non-production key, a production entry with the production key, and a production entry never
 * with the non-production one. A loopback token endpoint checks the assertion's `kid`. Keys are
 * generated in the test.
 */
import { createServer, type Server } from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { SmartSourceClientProvider } from '../SmartSourceClientProvider.js';
import type { ConnectedSource } from '../BaseSourcesProvider.js';
import { loadClientKey } from '../../../sources/client-key.js';
import { fakeHostTransport, fakeOrigin } from '../../../../scripts/lib/fake-hosts.js';

const newKey = (kid: string) => loadClientKey(generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(), { kid });

let server: Server;
const kidsSeen: string[] = [];
afterEach(async () => { kidsSeen.length = 0; await new Promise<void>((r) => server.close(() => r())); });

async function tokenUrl(): Promise<string> {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const assertion = new URLSearchParams(raw).get('client_assertion') ?? '';
      const header = assertion ? (JSON.parse(Buffer.from(assertion.split('.')[0]!, 'base64url').toString()) as { kid: string }) : undefined;
      kidsSeen.push(header?.kid ?? 'none');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'at', token_type: 'Bearer', expires_in: 300 }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `${fakeOrigin((server.address() as { port: number }).port)}/token`;
}

const source = (url: string): ConnectedSource => ({
  id: 1, userId: 'u', display: 'Org', fhirBaseUrl: 'http://fake.test/fhir', tokenUrl: url, clientId: 'cid', patient: 'p', resourceTypes: [], accessToken: '', refreshToken: 'rt',
  expiresAt: 0, lastSyncAt: 0, platformType: '', environment: '', capability: '', grantedScopes: '',
});

describe('SmartSourceClientProvider: the key follows the entry\'s environment', () => {
  const prod = newKey('prod-key');
  const nonProd = newKey('nonprod-key');

  it('a sandbox refresh signs with the non-production key, a production refresh with the production key', async () => {
    const url = await tokenUrl();
    const provider = new SmartSourceClientProvider({ transport: fakeHostTransport(), clientKey: prod, nonProdClientKey: nonProd });
    await provider.refresh(source(url), 1_000, undefined, 'private_key_jwt', 'sandbox');
    await provider.refresh(source(url), 1_000, undefined, 'private_key_jwt', 'production');
    await provider.refresh(source(url), 1_000, undefined, 'private_key_jwt', '');
    expect(kidsSeen).toEqual(['nonprod-key', 'prod-key', 'prod-key']);
  });

  it('with only the production key, a sandbox entry still works (one-key instances), and a production entry with only a non-production key refuses', async () => {
    const url = await tokenUrl();
    await new SmartSourceClientProvider({ transport: fakeHostTransport(), clientKey: prod }).refresh(source(url), 1_000, undefined, 'private_key_jwt', 'sandbox');
    expect(kidsSeen).toEqual(['prod-key']);
    await expect(new SmartSourceClientProvider({ transport: fakeHostTransport(), nonProdClientKey: nonProd }).refresh(source(url), 1_000, undefined, 'private_key_jwt', 'production'))
      .rejects.toThrow(/no SMART client key is configured/);
    expect(kidsSeen).toEqual(['prod-key']);
  });

  it('a client-secret entry is untouched by either key', async () => {
    const url = await tokenUrl();
    await new SmartSourceClientProvider({ transport: fakeHostTransport(), clientKey: prod, nonProdClientKey: nonProd }).refresh(source(url), 1_000, 's3cret', '', 'sandbox');
    expect(kidsSeen).toEqual(['none']);
  });
});
