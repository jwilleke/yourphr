/**
 * The instance's SMART client key (yourphr#1050). Every key here is generated in the test and lives
 * only in memory: no private key is checked in, and none is printed.
 */
import { createPublicKey, generateKeyPairSync, verify, type JsonWebKey } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ASSERTION_LIFETIME_SECONDS, clientAssertion, clientKeyFor, jwkThumbprint, loadClientKey, publicJwks, samePublicKey } from '../client-key.js';

const rsaPem = (bits = 2048): string => generateKeyPairSync('rsa', { modulusLength: bits }).privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
const ecPem = (namedCurve: string): string => generateKeyPairSync('ec', { namedCurve }).privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
const PRIVATE_MEMBERS = ['d', 'p', 'q', 'dp', 'dq', 'qi'];

function decode(part: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>;
}

/** Verifies a compact JWS against a published JWK, the way an authorization server would. */
function verifiesWith(jwt: string, jwk: JsonWebKey): boolean {
  const [h, p, s] = jwt.split('.');
  const alg = String(decode(h!)['alg']);
  const hash = `sha${alg.slice(2)}`;
  const key = createPublicKey({ key: jwk, format: 'jwk' });
  return verify(hash, Buffer.from(`${h}.${p}`), alg.startsWith('ES') ? { key, dsaEncoding: 'ieee-p1363' } : key, Buffer.from(s!, 'base64url'));
}

describe('loadClientKey', () => {
  it('an RSA key defaults to RS384, kid is its RFC 7638 thumbprint, and only public members are published', () => {
    const key = loadClientKey(rsaPem());
    expect(key.alg).toBe('RS384');
    expect(key.kid).toBe(jwkThumbprint(key.publicJwk));
    const [jwk] = publicJwks(key).keys;
    expect(jwk).toMatchObject({ kty: 'RSA', alg: 'RS384', use: 'sig', kid: key.kid, e: 'AQAB' });
    for (const m of PRIVATE_MEMBERS) expect(jwk).not.toHaveProperty(m);
    expect(JSON.stringify(publicJwks(key))).not.toContain('PRIVATE');
  });

  it('the same key always gives the same kid; a different key a different one; an operator kid wins', () => {
    const pem = rsaPem();
    expect(loadClientKey(pem).kid).toBe(loadClientKey(pem).kid);
    expect(loadClientKey(pem).kid).not.toBe(loadClientKey(rsaPem()).kid);
    expect(loadClientKey(pem, { kid: 'yourphr-2026-11' }).kid).toBe('yourphr-2026-11');
  });

  it('accepts RS256 and RS512 when asked; EC keys take their alg from the curve', () => {
    expect(loadClientKey(rsaPem(), { alg: 'rs256' }).alg).toBe('RS256');
    expect(loadClientKey(rsaPem(), { alg: 'RS512' }).alg).toBe('RS512');
    const p256 = loadClientKey(ecPem('prime256v1'));
    expect(p256.alg).toBe('ES256');
    expect(p256.publicJwk).toMatchObject({ kty: 'EC', crv: 'P-256' });
    expect(p256.publicJwk).not.toHaveProperty('d');
    expect(loadClientKey(ecPem('secp384r1')).alg).toBe('ES384');
  });

  it('a PEM whose line breaks arrived as literal \\n (a one-line environment variable) still loads', () => {
    const pem = rsaPem();
    expect(loadClientKey(pem.replace(/\n/g, '\\n')).kid).toBe(loadClientKey(pem).kid);
  });

  it('refuses, with a reason and without quoting the key: garbage, a public key, small RSA, the wrong alg, other curves and types', () => {
    const garbage = 'not-a-key-but-a-secret-looking-string';
    expect(() => loadClientKey(garbage)).toThrow(/not a readable PEM private key/);
    try { loadClientKey(garbage); } catch (err) { expect((err as Error).message).not.toContain(garbage); }
    const publicOnly = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ format: 'pem', type: 'spki' }).toString();
    expect(() => loadClientKey(publicOnly)).toThrow(/not a readable PEM private key/);
    expect(() => loadClientKey(rsaPem(1024))).toThrow(/1024-bit; 2048 or more/);
    expect(() => loadClientKey(rsaPem(), { alg: 'ES384' })).toThrow(/must be one of RS256, RS384, RS512/);
    expect(() => loadClientKey(ecPem('prime256v1'), { alg: 'ES384' })).toThrow(/must be ES256/);
    expect(() => loadClientKey(ecPem('secp256k1'))).toThrow(/P-256 or P-384 is required/);
    const ed = generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
    expect(() => loadClientKey(ed)).toThrow(/ed25519; an RSA or EC key is required/);
  });
});

describe('clientAssertion', () => {
  it('signs RFC 7523 claims that verify against the published JWK Set', () => {
    for (const key of [loadClientKey(rsaPem()), loadClientKey(rsaPem(), { alg: 'RS256' }), loadClientKey(ecPem('prime256v1')), loadClientKey(ecPem('secp384r1'))]) {
      const jwt = clientAssertion(key, 'client-123', 'https://idp.example.org/oauth2/token', 1_000_000);
      const [h, p] = jwt.split('.');
      expect(decode(h!)).toEqual({ alg: key.alg, typ: 'JWT', kid: key.kid });
      const claims = decode(p!);
      expect(claims).toMatchObject({ iss: 'client-123', sub: 'client-123', aud: 'https://idp.example.org/oauth2/token', iat: 1_000_000, exp: 1_000_000 + ASSERTION_LIFETIME_SECONDS });
      expect(typeof claims['jti']).toBe('string');
      expect(verifiesWith(jwt, publicJwks(key).keys[0]!), `${key.alg} assertion should verify against its own JWKS`).toBe(true);
    }
  });

  it('expires within Epic\'s five minutes, and every assertion is single-use (a new jti)', () => {
    expect(ASSERTION_LIFETIME_SECONDS).toBeLessThanOrEqual(300);
    const key = loadClientKey(rsaPem());
    const a = decode(clientAssertion(key, 'c', 'https://t').split('.')[1]!);
    const b = decode(clientAssertion(key, 'c', 'https://t').split('.')[1]!);
    expect(a['jti']).not.toBe(b['jti']);
  });

  it('does not verify against a different key — what an EHR holding a stale JWKS would see', () => {
    const jwt = clientAssertion(loadClientKey(rsaPem()), 'c', 'https://t');
    expect(verifiesWith(jwt, publicJwks(loadClientKey(rsaPem())).keys[0]!)).toBe(false);
  });
});

describe('which key an entry signs with (yourphr#1050: Epic wants separate non-production and production keys)', () => {
  const prod = loadClientKey(rsaPem());
  const nonProd = loadClientKey(rsaPem());

  it('a sandbox entry signs with the non-production key; a production entry never does', () => {
    expect(clientKeyFor('sandbox', { production: prod, nonProduction: nonProd })).toBe(nonProd);
    expect(clientKeyFor('production', { production: prod, nonProduction: nonProd })).toBe(prod);
    expect(clientKeyFor('', { production: prod, nonProduction: nonProd })).toBe(prod);
    expect(clientKeyFor(undefined, { nonProduction: nonProd })).toBeUndefined();
    expect(clientKeyFor('production', { nonProduction: nonProd })).toBeUndefined();
  });

  it('with one key only, a sandbox entry falls back to it', () => {
    expect(clientKeyFor('sandbox', { production: prod })).toBe(prod);
    expect(clientKeyFor('sandbox', {})).toBeUndefined();
  });

  it('knows when two keys publish the same public material', () => {
    expect(samePublicKey(prod, nonProd)).toBe(false);
    expect(samePublicKey(prod, loadClientKey(rsaPem()))).toBe(false);
    const pem = rsaPem();
    expect(samePublicKey(loadClientKey(pem, { kid: 'a' }), loadClientKey(pem, { kid: 'b' }))).toBe(true);
  });
});
