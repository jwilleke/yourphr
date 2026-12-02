/**
 * The instance's SMART client key (yourphr#1050): `private_key_jwt` client authentication
 * (RFC 7523 §2.2, OpenID Connect Core §9, SMART App Launch "Client Authentication: Asymmetric").
 *
 * One key per INSTANCE, not per catalog entry: Epic's advice for a cloud app (yourphr#924) is one
 * app-level JWK Set URL reused for every organization, and every catalog entry that says
 * `private_key_jwt` signs with this key. The private key comes from instance configuration — the
 * environment, a mounted file — never the catalog form and never git. What leaves this module is
 * the PUBLIC half (`publicJwks`, served at /.well-known/jwks.json) and short-lived signed
 * assertions; nothing here ever returns, logs or serialises the private key.
 *
 * Node's own crypto, no JOSE library: one signature over one compact JWT is all this needs.
 */
import { createHash, createPrivateKey, createPublicKey, randomUUID, sign, type JsonWebKey, type KeyObject } from 'node:crypto';

export type ClientKeyAlg = 'RS256' | 'RS384' | 'RS512' | 'ES256' | 'ES384';

/** What Epic accepts (RS256/384/512, ES256/384) and SMART names (RS384, ES384). */
const RSA_ALGS: readonly ClientKeyAlg[] = ['RS256', 'RS384', 'RS512'];
const EC_ALG_FOR_CURVE: Record<string, ClientKeyAlg> = { prime256v1: 'ES256', secp384r1: 'ES384' };
const HASH_FOR: Record<ClientKeyAlg, string> = { RS256: 'sha256', RS384: 'sha384', RS512: 'sha512', ES256: 'sha256', ES384: 'sha384' };

/** The RFC 7523 client-assertion type, as the token request names it. */
export const CLIENT_ASSERTION_TYPE = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';

/**
 * How far ahead an assertion expires. Epic refuses an `exp` more than five minutes out; four leaves
 * room for a clock that runs a little ahead of the provider's.
 */
export const ASSERTION_LIFETIME_SECONDS = 240;

export interface ClientKey {
  readonly alg: ClientKeyAlg;
  readonly kid: string;
  /** The public JWK exactly as published: kty, the bare key members, kid, alg, use. */
  readonly publicJwk: Readonly<JsonWebKey>;
  /** Never serialised: a KeyObject does not JSON.stringify to its material. */
  readonly privateKey: KeyObject;
}

export interface JwkSet {
  keys: JsonWebKey[];
}

/**
 * RFC 7638 thumbprint: SHA-256 over the required members in lexicographic order, base64url. The
 * default `kid`, so the same key always publishes the same id and a new key a new one.
 */
export function jwkThumbprint(jwk: JsonWebKey): string {
  const members = jwk.kty === 'EC' ? { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y } : { e: jwk.e, kty: jwk.kty, n: jwk.n };
  return createHash('sha256').update(JSON.stringify(members)).digest('base64url');
}

/**
 * Parses and checks the configured private key. Accepts PKCS#8 or PKCS#1/SEC1 PEM; a value whose
 * line breaks arrived as literal `\n` (a one-line environment variable) is accepted too.
 *
 * Refuses, with a reason that never quotes the key: anything that is not a private RSA or EC key,
 * RSA under 2048 bits, an EC curve other than P-256/P-384, and an `alg` that does not fit the key.
 */
export function loadClientKey(pem: string, options: { alg?: string; kid?: string } = {}): ClientKey {
  const text = pem.includes('\\n') && !pem.includes('\n') ? pem.replace(/\\n/g, '\n') : pem;
  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey({ key: text.trim(), format: 'pem' });
  } catch {
    throw new Error('the SMART client key is not a readable PEM private key');
  }

  const wanted = (options.alg ?? '').trim().toUpperCase();
  let alg: ClientKeyAlg;
  if (privateKey.asymmetricKeyType === 'rsa') {
    const bits = privateKey.asymmetricKeyDetails?.modulusLength ?? 0;
    if (bits < 2048) throw new Error(`the SMART client key is RSA ${bits}-bit; 2048 or more is required`);
    alg = wanted === '' ? 'RS384' : (wanted as ClientKeyAlg);
    if (!RSA_ALGS.includes(alg)) throw new Error(`the SMART client key is RSA, so its alg must be one of ${RSA_ALGS.join(', ')} (got ${wanted})`);
  } else if (privateKey.asymmetricKeyType === 'ec') {
    const curve = privateKey.asymmetricKeyDetails?.namedCurve ?? '';
    const fits = EC_ALG_FOR_CURVE[curve];
    if (!fits) throw new Error(`the SMART client key is EC on ${curve || 'an unknown curve'}; P-256 or P-384 is required`);
    alg = wanted === '' ? fits : (wanted as ClientKeyAlg);
    if (alg !== fits) throw new Error(`the SMART client key is EC on ${curve}, so its alg must be ${fits} (got ${wanted})`);
  } else {
    throw new Error(`the SMART client key is ${privateKey.asymmetricKeyType ?? 'an unknown type'}; an RSA or EC key is required`);
  }

  const exported = createPublicKey(privateKey).export({ format: 'jwk' });
  const bare: JsonWebKey = exported.kty === 'EC' ? { kty: 'EC', crv: exported.crv, x: exported.x, y: exported.y } : { kty: 'RSA', n: exported.n, e: exported.e };
  const kid = (options.kid ?? '').trim() || jwkThumbprint(bare);
  return { alg, kid, privateKey, publicJwk: Object.freeze({ ...bare, kid, alg, use: 'sig' }) };
}

/** The path an EHR fetches the PRODUCTION key from. It never changed when the non-production key was added (yourphr#1050). */
export const JWKS_PATH = '/.well-known/jwks.json';
/** The path an EHR fetches the NON-PRODUCTION key from: Epic requires a different URL, and a different key, for each. */
export const JWKS_NONPROD_PATH = '/.well-known/jwks-nonprod.json';

export interface ClientKeys {
  /** The default key: signs for production entries, and is what JWKS_PATH publishes. */
  production?: ClientKey;
  /** The optional second key: signs for sandbox (non-production) entries, and is what JWKS_NONPROD_PATH publishes. */
  nonProduction?: ClientKey;
}

/**
 * The key a catalog entry signs with. A `sandbox` entry (Epic's Non-Production) uses the
 * non-production key when one is configured, and the production key otherwise so an instance with
 * one key keeps working for vendors that do not care. Production entries NEVER use the
 * non-production key.
 */
export function clientKeyFor(environment: string | undefined, keys: ClientKeys): ClientKey | undefined {
  return environment === 'sandbox' ? keys.nonProduction ?? keys.production : keys.production;
}

/** Whether two keys publish the same public material (Epic asks that the two URLs never do). */
export function samePublicKey(a: ClientKey, b: ClientKey): boolean {
  return jwkThumbprint(a.publicJwk) === jwkThumbprint(b.publicJwk);
}

/** The JWK Set an authorization server fetches, or an operator pastes: public members only. */
export function publicJwks(key: ClientKey): JwkSet {
  return { keys: [{ ...key.publicJwk }] };
}

/**
 * A one-time client assertion for one token request. `iss` and `sub` are the client id, `aud` the
 * token endpoint exactly as it will be posted to, `jti` unique, `exp` within Epic's five minutes.
 */
export function clientAssertion(key: ClientKey, clientId: string, tokenEndpoint: string, nowSeconds = Math.floor(Date.now() / 1000)): string {
  const header = { alg: key.alg, typ: 'JWT', kid: key.kid };
  const claims = { iss: clientId, sub: clientId, aud: tokenEndpoint, jti: randomUUID(), iat: nowSeconds, exp: nowSeconds + ASSERTION_LIFETIME_SECONDS };
  const input = `${b64(header)}.${b64(claims)}`;
  const signature = key.alg.startsWith('ES')
    ? sign(HASH_FOR[key.alg], Buffer.from(input), { key: key.privateKey, dsaEncoding: 'ieee-p1363' })
    : sign(HASH_FOR[key.alg], Buffer.from(input), key.privateKey);
  return `${input}.${signature.toString('base64url')}`;
}

function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}
