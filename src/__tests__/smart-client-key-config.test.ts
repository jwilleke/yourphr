/**
 * Where the SMART client key comes from (yourphr#1050): instance configuration only — the PEM in
 * YOURPHR_SMART_PRIVATE_KEY, or a file named by YOURPHR_SMART_PRIVATE_KEY_FILE (a Docker secret, a
 * mounted Kubernetes Secret, a file on a host). An unusable setting is logged without the key and
 * leaves the instance up. Keys are generated here; none is checked in.
 */
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { smartClientKeyFrom, smartClientKeysFrom } from '../app.js';

const pem = (): string => generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
const config = (values: Record<string, string>) => ({ getString: (k: string): string => values[k] ?? '' });
const N = { inline: 'yourphr.smart.client-key.nonprod.private-key', file: 'yourphr.smart.client-key.nonprod.private-key-file', alg: 'yourphr.smart.client-key.nonprod.alg', kid: 'yourphr.smart.client-key.nonprod.kid' };
const K = { inline: 'yourphr.smart.client-key.private-key', file: 'yourphr.smart.client-key.private-key-file', alg: 'yourphr.smart.client-key.alg', kid: 'yourphr.smart.client-key.kid' };

let dir: string;
let lines: string[];
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'yourphr-1050-')); lines = []; });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('smartClientKeyFrom', () => {
  it('unset is normal: no key, nothing logged', () => {
    expect(smartClientKeyFrom(config({}), (l) => lines.push(l))).toBeUndefined();
    expect(lines).toEqual([]);
  });

  it('reads the PEM from the variable, or from the named file, with alg and kid', () => {
    const key = pem();
    expect(smartClientKeyFrom(config({ [K.inline]: key, [K.alg]: 'RS256', [K.kid]: 'k1' }), (l) => lines.push(l))).toMatchObject({ alg: 'RS256', kid: 'k1' });
    const file = join(dir, 'smart-key.pem');
    writeFileSync(file, key, { mode: 0o600 });
    expect(smartClientKeyFrom(config({ [K.file]: file }), (l) => lines.push(l))).toMatchObject({ alg: 'RS384' });
    expect(lines).toEqual([]);
  });

  it('logs why — never the key — and loads nothing for: both set, an unreadable file, a bad key', () => {
    const key = pem();
    expect(smartClientKeyFrom(config({ [K.inline]: key, [K.file]: join(dir, 'x.pem') }), (l) => lines.push(l))).toBeUndefined();
    expect(smartClientKeyFrom(config({ [K.file]: join(dir, 'missing.pem') }), (l) => lines.push(l))).toBeUndefined();
    expect(smartClientKeyFrom(config({ [K.inline]: 'garbage-value' }), (l) => lines.push(l))).toBeUndefined();
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/both YOURPHR_SMART_PRIVATE_KEY and YOURPHR_SMART_PRIVATE_KEY_FILE are set — set one, not both/);
    expect(lines[1]).toMatch(/cannot read .*ENOENT/);
    expect(lines[2]).toMatch(/not a readable PEM private key/);
    expect(lines.join('\n')).not.toContain('PRIVATE KEY');
    expect(lines.join('\n')).not.toContain('garbage-value');
  });
});

describe('smartClientKeyFrom, the non-production slot (yourphr#1050)', () => {
  it('reads its own variables, never the production ones, and says "non-production" in the log', () => {
    const key = pem();
    expect(smartClientKeyFrom(config({ [K.inline]: key }), (l) => lines.push(l), 'nonprod')).toBeUndefined();
    expect(smartClientKeyFrom(config({ [N.inline]: key, [N.kid]: 'np1' }), (l) => lines.push(l), 'nonprod')).toMatchObject({ alg: 'RS384', kid: 'np1' });
    expect(smartClientKeyFrom(config({ [N.inline]: key }), (l) => lines.push(l))).toBeUndefined();
    const file = join(dir, 'smart-nonprod.pem');
    writeFileSync(file, key, { mode: 0o600 });
    expect(smartClientKeyFrom(config({ [N.file]: file }), (l) => lines.push(l), 'nonprod')).toMatchObject({ alg: 'RS384' });
    expect(lines).toEqual([]);
    expect(smartClientKeyFrom(config({ [N.inline]: key, [N.file]: file }), (l) => lines.push(l), 'nonprod')).toBeUndefined();
    expect(smartClientKeyFrom(config({ [N.inline]: 'garbage-value' }), (l) => lines.push(l), 'nonprod')).toBeUndefined();
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/SMART non-production client key: both YOURPHR_SMART_NONPROD_PRIVATE_KEY and YOURPHR_SMART_NONPROD_PRIVATE_KEY_FILE are set/);
    expect(lines[1]).toMatch(/^SMART non-production client key: the SMART client key is not a readable PEM private key/);
    expect(lines.join('\n')).not.toContain('PRIVATE KEY-----');
    expect(lines.join('\n')).not.toContain('garbage-value');
  });
});

describe('smartClientKeysFrom (yourphr#1050)', () => {
  const info: string[] = [];
  beforeEach(() => { info.length = 0; });

  it('loads both and publishes each; the log names the two URLs', () => {
    const r = smartClientKeysFrom(config({ [K.inline]: pem(), [N.inline]: pem() }), (l) => lines.push(l), (l) => info.push(l));
    expect(r.clientKey).toBeDefined();
    expect(r.nonProdClientKey).toBeDefined();
    expect(r.clientKey!.kid).not.toBe(r.nonProdClientKey!.kid);
    expect(info.join('\n')).toContain('/.well-known/jwks.json');
    expect(info.join('\n')).toContain('/.well-known/jwks-nonprod.json');
    expect(lines).toEqual([]);
  });

  it('refuses a non-production key that is the production key again, and says so', () => {
    const same = pem();
    const r = smartClientKeysFrom(config({ [K.inline]: same, [N.inline]: same }), (l) => lines.push(l), (l) => info.push(l));
    expect(r.clientKey).toBeDefined();
    expect(r.nonProdClientKey).toBeUndefined();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/same key as the production one/);
    expect(lines[0]).not.toContain('PRIVATE KEY-----');
  });

  it('a production key alone is fine and says sandbox entries use it; no keys at all is silent', () => {
    const r = smartClientKeysFrom(config({ [K.inline]: pem() }), (l) => lines.push(l), (l) => info.push(l));
    expect(r.nonProdClientKey).toBeUndefined();
    expect(info.join('\n')).toMatch(/no separate non-production key/);
    info.length = 0;
    expect(smartClientKeysFrom(config({}), (l) => lines.push(l), (l) => info.push(l))).toEqual({ clientKey: undefined, nonProdClientKey: undefined });
    expect(info).toEqual([]);
    expect(lines).toEqual([]);
  });
});
