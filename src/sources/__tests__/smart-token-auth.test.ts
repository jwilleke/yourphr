/**
 * The token request authenticates the way the catalog entry says (yourphr#1050): the client secret
 * (client_secret_basic, unchanged), private_key_jwt with the instance key, or not at all for a
 * public client — on the code exchange AND on refresh. Driven by a fake token endpoint on loopback
 * that verifies the client assertion against the JWKS it was given, as Epic does against the JWK
 * Set URL. Keys are generated in the test; none is checked in.
 */
import { createServer, type Server } from 'node:http';
import { createPublicKey, generateKeyPairSync, verify, type JsonWebKey } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SmartClient, type Endpoints, type SmartConfig } from '../smart.js';
import { fakeHostTransport, fakeOrigin } from '../../../scripts/lib/fake-hosts.js';
import { CLIENT_ASSERTION_TYPE, loadClientKey, publicJwks, type ClientKey } from '../client-key.js';

const newKey = (): ClientKey => loadClientKey(generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs8' }).toString());

interface Seen { form: Record<string, string>; authorization?: string }

/** A token endpoint that accepts a valid assertion from `trusted`, or the right Basic secret, and says why it refuses anything else. */
function fakeTokenEndpoint(trusted: { jwks?: JsonWebKey[]; clientId: string; secret?: string }) {
  const seen: Seen[] = [];
  const server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const form = Object.fromEntries(new URLSearchParams(raw));
      seen.push({ form, authorization: req.headers.authorization });
      const tokenUrl = `${fakeOrigin((server.address() as { port: number }).port)}/token`;
      const refuse = (why: string): void => { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'invalid_client', error_description: why })); };
      if (form['client_assertion']) {
        if (form['client_assertion_type'] !== CLIENT_ASSERTION_TYPE) return refuse('wrong client_assertion_type');
        const [h, p, s] = form['client_assertion'].split('.');
        const header = JSON.parse(Buffer.from(h!, 'base64url').toString()) as { alg: string; kid: string };
        const claims = JSON.parse(Buffer.from(p!, 'base64url').toString()) as Record<string, unknown>;
        const jwk = trusted.jwks?.find((k) => k.kid === header.kid);
        if (!jwk) return refuse(`no key with kid ${header.kid} in the JWK Set`);
        const ok = verify(`sha${header.alg.slice(2)}`, Buffer.from(`${h}.${p}`), createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(s!, 'base64url'));
        if (!ok) return refuse('client assertion signature did not verify');
        if (claims['iss'] !== trusted.clientId || claims['sub'] !== trusted.clientId) return refuse('iss/sub is not the client id');
        if (claims['aud'] !== tokenUrl) return refuse(`aud ${String(claims['aud'])} is not ${tokenUrl}`);
      } else if (trusted.secret !== undefined) {
        const expected = `Basic ${Buffer.from(`${trusted.clientId}:${trusted.secret}`).toString('base64')}`;
        if (req.headers.authorization !== expected) return refuse('bad client secret');
        // As athenahealth does: Basic plus a client_id in the body is two sets of credentials.
        if (form['client_id'] !== undefined) return refuse('Cannot supply multiple client credentials');
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'at', refresh_token: 'rt2', token_type: 'Bearer', expires_in: 300, scope: 'patient/*.read', patient: 'p1' }));
    });
  });
  return { server, seen };
}

let server: Server;
let seen: Seen[];
let endpoints: Endpoints;

async function start(trusted: Parameters<typeof fakeTokenEndpoint>[0]): Promise<void> {
  ({ server, seen } = fakeTokenEndpoint(trusted));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = fakeOrigin((server.address() as { port: number }).port);
  endpoints = { authorization: `${base}/authorize`, token: `${base}/token` };
}

const client = (over: Partial<SmartConfig>): SmartClient =>
  new SmartClient({ fhirBaseUrl: 'http://fake.test/fhir', clientId: 'cid', redirectUri: 'https://relay.example.org/callback', scopes: [], transport: fakeHostTransport(), ...over });

afterEach(async () => { await new Promise<void>((r) => server.close(() => r())); });

describe('private_key_jwt (yourphr#1050)', () => {
  let key: ClientKey;
  beforeEach(async () => {
    key = newKey();
    await start({ jwks: publicJwks(key).keys, clientId: 'cid' });
  });

  it('the code exchange sends a client assertion the endpoint verifies against the JWKS, and no secret', async () => {
    const token = await client({ tokenAuthMethod: 'private_key_jwt', clientKey: key, clientSecret: 'ignored' }).exchangeCode(endpoints, 'code-1', 'verifier-1');
    expect(token).toMatchObject({ accessToken: 'at', refreshToken: 'rt2', patient: 'p1' });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.authorization).toBeUndefined();
    expect(seen[0]!.form).toMatchObject({ grant_type: 'authorization_code', code: 'code-1', code_verifier: 'verifier-1', client_id: 'cid', client_assertion_type: CLIENT_ASSERTION_TYPE });
    expect(JSON.stringify(seen[0])).not.toContain('ignored');
  });

  it('the refresh authenticates the same way', async () => {
    const token = await client({ tokenAuthMethod: 'private_key_jwt', clientKey: key }).refresh(endpoints, 'rt1');
    expect(token.accessToken).toBe('at');
    expect(seen[0]!.form).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'rt1', client_assertion_type: CLIENT_ASSERTION_TYPE });
    expect(seen[0]!.authorization).toBeUndefined();
  });

  it('a failed assertion is reported clearly: the provider\'s own invalid_client reason reaches the caller', async () => {
    await expect(client({ tokenAuthMethod: 'private_key_jwt', clientKey: newKey() }).exchangeCode(endpoints, 'c', 'v'))
      .rejects.toThrow(/token endpoint HTTP 401: .*invalid_client.*no key with kid/);
    await expect(client({ tokenAuthMethod: 'private_key_jwt', clientKey: key, clientId: 'someone-else' }).refresh(endpoints, 'rt1'))
      .rejects.toThrow(/token endpoint HTTP 401: .*iss\/sub is not the client id/);
  });

  it('with no key configured it refuses before sending anything, and names the setting', async () => {
    await expect(client({ tokenAuthMethod: 'private_key_jwt' }).exchangeCode(endpoints, 'c', 'v')).rejects.toThrow(/no SMART client key is configured.*YOURPHR_SMART_PRIVATE_KEY/);
    expect(seen).toHaveLength(0);
  });
});

describe('client secret and public clients are unchanged', () => {
  it('client_secret_basic on exchange and refresh, with no assertion', async () => {
    await start({ clientId: 'cid', secret: 's3cret' });
    await client({ clientSecret: 's3cret' }).exchangeCode(endpoints, 'c', 'v');
    await client({ clientSecret: 's3cret' }).refresh(endpoints, 'rt1');
    expect(seen.map((s) => s.authorization)).toEqual(Array(2).fill(`Basic ${Buffer.from('cid:s3cret').toString('base64')}`));
    expect(seen.every((s) => s.form['client_assertion'] === undefined && s.form['client_secret'] === undefined)).toBe(true);
    await expect(client({ clientSecret: 'wrong' }).refresh(endpoints, 'rt1')).rejects.toThrow(/HTTP 401: .*bad client secret/);
  });

  it('client_secret_basic names the client only in the header, never also in the body (athenahealth refuses both)', async () => {
    await start({ clientId: 'cid', secret: 's3cret' });
    await client({ clientSecret: 's3cret' }).exchangeCode(endpoints, 'c', 'v');
    await client({ clientSecret: 's3cret' }).refresh(endpoints, 'rt1');
    expect(seen.map((s) => s.form['client_id'])).toEqual([undefined, undefined]);
  });

  it('a public client sends neither, even when an instance key exists', async () => {
    await start({ clientId: 'cid' });
    await client({ clientKey: newKey() }).exchangeCode(endpoints, 'c', 'v');
    expect(seen[0]!.authorization).toBeUndefined();
    expect(seen[0]!.form['client_assertion']).toBeUndefined();
    expect(seen[0]!.form['client_id']).toBe('cid');
  });
});
