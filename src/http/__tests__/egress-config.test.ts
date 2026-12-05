import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ALLOWED_RANGES_KEY, DENIED_RANGES_KEY, resolveEgressPolicy } from '../egressPolicy.js';

// The shipped file is the list of keys the build understands (docs/guides/configuration-developer-guide.md),
// so Admin -> Configuration shows these two only if they are declared there, with a default that opens nothing.
const shipped = JSON.parse(readFileSync(new URL('../../../config/app-default-config.json', import.meta.url), 'utf8')) as Record<string, unknown>;

describe('the egress policy settings (yourphr#897)', () => {
  it('are declared in the shipped configuration, empty by default', () => {
    expect(ALLOWED_RANGES_KEY).toBe('yourphr.security.egress.allowed-ranges');
    expect(DENIED_RANGES_KEY).toBe('yourphr.security.egress.denied-ranges');
    expect(shipped[ALLOWED_RANGES_KEY]).toEqual([]);
    expect(shipped[DENIED_RANGES_KEY]).toEqual([]);
  });

  it('resolve to the built-in defaults when nothing is set', () => {
    const resolved = resolveEgressPolicy((key) => shipped[key] as string[]);
    expect(resolved.policy).toEqual({ deniedRanges: [], allowedRanges: [] });
    expect(resolved.conflicts).toEqual([]);
    expect(resolved.malformed).toEqual([]);
  });

  it('read an operator override of the LAN range from the same keys', () => {
    const resolved = resolveEgressPolicy((key) => (key === ALLOWED_RANGES_KEY ? ['192.168.68.0/24'] : []));
    expect(resolved.policy.allowedRanges).toEqual(['192.168.68.0/24']);
  });
});
