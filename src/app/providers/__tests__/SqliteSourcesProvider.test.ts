import { beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3-multiple-ciphers';
import { SqliteSourcesProvider } from '../SqliteSourcesProvider.js';

let db: InstanceType<typeof Database>;
let provider: SqliteSourcesProvider;
const src = (userId: string, over: Record<string, unknown> = {}) => ({
  userId, display: 'Clinic', fhirBaseUrl: 'https://fhir.example.org/r4', tokenUrl: 'https://fhir.example.org/token', clientId: 'cid', patient: 'p1',
  resourceTypes: ['Condition', 'Observation'], accessToken: 'tok', refreshToken: 'ref', expiresAt: 500, ...over,
});

beforeEach(async () => {
  db = new Database(':memory:');
  provider = new SqliteSourcesProvider(db);
  await provider.initialize();
});

describe('SqliteSourcesProvider — the connected_sources and dynamic_clients tables', () => {
  it('adds and reads back a source with the types joined and the unknowns empty', async () => {
    const added = await provider.add(src('alice'));
    expect(added).toMatchObject({ id: 1, userId: 'alice', resourceTypes: ['Condition', 'Observation'], lastSyncAt: 0, platformType: '', environment: '' });
    expect(await provider.byId(1)).toEqual(added);
    expect(await provider.byId(2)).toBeUndefined();
    expect(await provider.count()).toBe(1);
  });

  it('lists in id order and carries platform_type + environment when given', async () => {
    await provider.add(src('alice'));
    await provider.add(src('bob', { platformType: 'ehr', environment: 'production' }));
    expect((await provider.list()).map((s) => [s.id, s.userId, s.platformType, s.environment])).toEqual([[1, 'alice', '', ''], [2, 'bob', 'ehr', 'production']]);
  });

  it('updates tokens, the token endpoint, the sync stamp; clears tokens on disconnect', async () => {
    await provider.add(src('alice', { tokenUrl: '' }));
    await provider.updateTokenUrl(1, 'https://idp.example.org/token');
    await provider.updateTokens(1, 'a2', 'r2', 900);
    await provider.markSynced(1, 123);
    expect(await provider.byId(1)).toMatchObject({ tokenUrl: 'https://idp.example.org/token', accessToken: 'a2', refreshToken: 'r2', expiresAt: 900, lastSyncAt: 123 });
    await provider.clearTokens(1);
    expect(await provider.byId(1)).toMatchObject({ accessToken: '', refreshToken: '', expiresAt: 0, lastSyncAt: 123 });
  });

  it('reauthorize replaces the grant in one write and leaves who, what and when alone (yourphr#705)', async () => {
    await provider.add(src('alice', { platformType: 'ehr', environment: 'production' }));
    await provider.markSynced(1, 123);
    await provider.clearTokens(1);
    await provider.reauthorize(1, { tokenUrl: 'https://idp2.example.org/token', clientId: 'cid-2', resourceTypes: ['Condition'], accessToken: 'a3', refreshToken: 'r3', expiresAt: 999, capability: '{"v":1}', grantedScopes: 'patient/Condition.read' });
    expect(await provider.byId(1)).toEqual({
      id: 1, userId: 'alice', display: 'Clinic', fhirBaseUrl: 'https://fhir.example.org/r4', patient: 'p1', platformType: 'ehr', environment: 'production', lastSyncAt: 123,
      tokenUrl: 'https://idp2.example.org/token', clientId: 'cid-2', resourceTypes: ['Condition'], accessToken: 'a3', refreshToken: 'r3', expiresAt: 999, capability: '{"v":1}', grantedScopes: 'patient/Condition.read',
    });
  });

  it('a dynamic client is one per source, replaced on re-registration, removed with the source', async () => {
    await provider.add(src('alice'));
    const dyn = { clientId: 'dyn-1', clientSecret: 's', registrationAccessToken: 'rat', registrationClientUri: 'https://idp.example.org/reg/1' };
    await provider.saveDynamicClient(1, dyn);
    expect(await provider.dynamicClientFor(1)).toEqual(dyn);
    await provider.saveDynamicClient(1, { ...dyn, clientId: 'dyn-2' });
    expect((await provider.dynamicClientFor(1))?.clientId).toBe('dyn-2');
    expect(await provider.dynamicClientFor(2)).toBeUndefined();
    await provider.remove(1);
    expect(await provider.byId(1)).toBeUndefined();
    expect(await provider.dynamicClientFor(1)).toBeUndefined();
  });
});

describe('SqliteSourcesProvider — document_fetches (yourphr#776)', () => {
  const status = (binaryId: string, over: Record<string, unknown> = {}) => ({
    binaryId, owner: `DocumentReference/dr-${binaryId}`, state: 'stored' as const, reason: '', httpStatus: 200, attempts: 1,
    lastAttemptAt: 100, nextAttemptAt: 0, sizeBytes: 10, contentType: 'application/pdf', ...over,
  });

  it('keeps one row per source and document, updated in place', async () => {
    await provider.saveDocumentStatus(1, status('a', { state: 'retry', reason: 'HTTP 503', httpStatus: 503, nextAttemptAt: 900 }));
    await provider.saveDocumentStatus(1, status('a', { attempts: 2 }));
    await provider.saveDocumentStatus(2, status('a'));
    expect((await provider.documentStatuses(1)).get('a')).toMatchObject({ state: 'stored', attempts: 2, reason: '', nextAttemptAt: 0 });
    expect((await provider.documentStatuses(1)).size).toBe(1);
    expect((await provider.documentStatuses(2)).size).toBe(1);
  });

  it('counts by state, zero for a state with none', async () => {
    await provider.saveDocumentStatus(1, status('a'));
    await provider.saveDocumentStatus(1, status('b'));
    await provider.saveDocumentStatus(1, status('c', { state: 'unavailable', httpStatus: 403 }));
    expect(await provider.documentCounts(1)).toEqual({ stored: 2, retry: 0, unavailable: 1, 'too-large': 0, invalid: 0 });
    expect(await provider.documentCounts(9)).toEqual({ stored: 0, retry: 0, unavailable: 0, 'too-large': 0, invalid: 0 });
  });

  it('lets what was refused or failed be asked for at the next sync, and leaves what is stored or too large alone', async () => {
    await provider.saveDocumentStatus(1, status('r', { state: 'retry', nextAttemptAt: 5000 }));
    await provider.saveDocumentStatus(1, status('u', { state: 'unavailable', nextAttemptAt: 5000 }));
    await provider.saveDocumentStatus(1, status('i', { state: 'invalid', nextAttemptAt: 5000 }));
    await provider.saveDocumentStatus(1, status('t', { state: 'too-large', nextAttemptAt: 0, sizeBytes: 99 }));
    await provider.saveDocumentStatus(1, status('s'));
    await provider.resetDocumentRetries(1);
    const rows = await provider.documentStatuses(1);
    expect(['r', 'u', 'i', 't', 's'].map((id) => rows.get(id)!.nextAttemptAt)).toEqual([0, 0, 0, 0, 0]);
    expect(rows.get('t')).toMatchObject({ state: 'too-large', sizeBytes: 99 });
  });

  it('forgets a source\'s documents when the source is removed, and only that source\'s', async () => {
    await provider.add(src('alice'));
    await provider.saveDocumentStatus(1, status('a'));
    await provider.saveDocumentStatus(2, status('a'));
    await provider.remove(1);
    expect((await provider.documentStatuses(1)).size).toBe(0);
    expect((await provider.documentStatuses(2)).size).toBe(1);
  });
});
