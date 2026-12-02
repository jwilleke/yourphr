/**
 * GET /.well-known/jwks.json (yourphr#1050): the app serves its own public JWK Set, with no
 * session, whatever sits in front of it — bare metal, Docker or Kubernetes. A login proxy is the
 * install's business; this asserts the app's half: public keys only, no sign-in, nothing else.
 */
import type { Server } from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createYourPhrServer } from '../server.js';
import { Engine } from '../framework/Engine.js';
import { loadClientKey, publicJwks } from '../sources/client-key.js';
import { OutboundHttp } from '../http/index.js';
import { fakeHostTransport, fakeOrigin } from '../../scripts/lib/fake-hosts.js';

// Through the guarded client like every other request in src (scripts/check-http-boundary.sh); the server is a
// `.test` name reached by a transport passed in code (yourphr#899), not a loopback the guard was told to allow.
const http = new OutboundHttp({ transport: fakeHostTransport() });

let server: Server | undefined;
afterEach(async () => { if (server) await new Promise<void>((r) => server!.close(() => r())); server = undefined; });

async function serve(jwks?: ReturnType<typeof publicJwks>, jwksNonProd?: ReturnType<typeof publicJwks>): Promise<string> {
  server = createYourPhrServer({ engine: new Engine(), auth: {}, jwks, jwksNonProd });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  return fakeOrigin((server.address() as { port: number }).port);
}

describe('/.well-known/jwks.json', () => {
  it('answers the public JWK Set without a session, cacheable, and with no private member', async () => {
    const key = loadClientKey(generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs8' }).toString());
    const base = await serve(publicJwks(key));
    const res = await http.get(`${base}/.well-known/jwks.json`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/json');
    expect(res.headers['cache-control']).toBe('public, max-age=3600');
    const body = JSON.parse(res.body.toString('utf8')) as { keys: Record<string, unknown>[] };
    expect(body).toEqual(publicJwks(key));
    for (const m of ['d', 'p', 'q', 'dp', 'dq', 'qi']) expect(body.keys[0]).not.toHaveProperty(m);
  });

  it('is 404, saying why, when no key is configured', async () => {
    const base = await serve();
    const res = await http.get(`${base}/.well-known/jwks.json`);
    expect(res.status).toBe(404);
    expect(JSON.parse(res.body.toString('utf8'))).toEqual({ error: 'no SMART client key is configured on this instance' });
  });

  it('opens nothing else under /.well-known and takes no writes', async () => {
    const key = loadClientKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'pem', type: 'pkcs8' }).toString());
    const base = await serve(publicJwks(key));
    for (const path of ['/.well-known/openid-configuration', '/.well-known/smart-configuration', '/.well-known/jwks', '/.well-known/']) {
      const res = await http.get(`${base}${path}`);
      expect(res.body.toString('utf8'), path).not.toContain(key.kid);
    }
    const post = await http.get(`${base}/.well-known/jwks.json`, { method: 'POST', form: {} });
    expect(post.body.toString('utf8')).not.toContain(key.kid);
  });
});

describe('/.well-known/jwks-nonprod.json (Epic wants a different URL, and key, for non-production)', () => {
  const mk = () => loadClientKey(generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs8' }).toString());

  it('serves the non-production key at its own URL and the production key at the unchanged one, never each other\'s', async () => {
    const prod = mk();
    const nonProd = mk();
    const base = await serve(publicJwks(prod), publicJwks(nonProd));
    const p = await http.get(`${base}/.well-known/jwks.json`);
    const n = await http.get(`${base}/.well-known/jwks-nonprod.json`);
    expect(p.status).toBe(200);
    expect(n.status).toBe(200);
    expect(n.headers['cache-control']).toBe('public, max-age=3600');
    expect(JSON.parse(p.body.toString('utf8'))).toEqual(publicJwks(prod));
    expect(JSON.parse(n.body.toString('utf8'))).toEqual(publicJwks(nonProd));
    expect(p.body.toString('utf8')).not.toContain(nonProd.kid);
    expect(n.body.toString('utf8')).not.toContain(prod.kid);
    for (const m of ['d', 'p', 'q', 'dp', 'dq', 'qi']) expect(n.body.toString('utf8')).not.toContain(`"${m}":`);
  });

  it('is 404 without a non-production key, even when the production key is set (no silent reuse)', async () => {
    const prod = mk();
    const base = await serve(publicJwks(prod));
    const n = await http.get(`${base}/.well-known/jwks-nonprod.json`);
    expect(n.status).toBe(404);
    expect(n.body.toString('utf8')).not.toContain(prod.kid);
    expect(JSON.parse(n.body.toString('utf8'))).toEqual({ error: 'no SMART non-production client key is configured on this instance' });
  });
});
