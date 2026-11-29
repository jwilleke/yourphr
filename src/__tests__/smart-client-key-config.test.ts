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
import { smartClientKeyFrom } from '../app.js';

const pem = (): string => generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
const config = (values: Record<string, string>) => ({ getString: (k: string): string => values[k] ?? '' });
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
    expect(lines[0]).toMatch(/set one, not both/);
    expect(lines[1]).toMatch(/cannot read .*ENOENT/);
    expect(lines[2]).toMatch(/not a readable PEM private key/);
    expect(lines.join('\n')).not.toContain('PRIVATE KEY');
    expect(lines.join('\n')).not.toContain('garbage-value');
  });
});
