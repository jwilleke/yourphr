import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { buildAddonHost, openAddonTestDatabase } from '@jwilleke/ngdpbase-types/testing';
import type { ActorContext, Decision } from '@jwilleke/ngdpbase-types';
import { PHR_MIGRATIONS, PHR_LEDGER_TABLE } from '../managers/migrations.js';
import { PhrRecordStore, type Db } from '../managers/PhrRecordStore.js';
import { PhrManager, type PhrCaller } from '../managers/PhrManager.js';
import { healthRecordsReceiver } from '../importers/receiver.js';
import { wearableShim } from '../importers/wearableShim.js';
import { fhirShim } from '../importers/shims.js';
import { fileItem } from './importHelpers.js';

// Synthetic readings only.
type Resource = Record<string, any>;
const defaults = JSON.parse(readFileSync(new URL('../config/default-config.json', import.meta.url), 'utf8')) as Record<string, unknown>;
const user = (username: string): ActorContext => ({ username, roles: ['reader'], isAuthenticated: true } as unknown as ActorContext);
const caller = (username: string): PhrCaller => ({
  subject: user(username), ipAddress: undefined, enforceDeny: async (_p, d) => { throw new Error(d.reason ?? 'refused'); }
});
const context = { options: {}, fetch: async (): Promise<never> => { throw new Error('no fetch in tests'); } };
const fixture = readFileSync(new URL('./fixtures/synthetic-wearables.json', import.meta.url), 'utf8');

const heart = (uuid: string, value: number, start = '2026-03-05T23:30:00-05:00') =>
  ({ uuid, type: 'HKQuantityTypeIdentifierHeartRate', start, end: start, value, unit: 'count/min', source_name: 'Synthetic Watch' });

describe('phr wearable readings', () => {
  let db: Db & { close(): void };
  let phr: PhrManager;
  let receiver: ReturnType<typeof healthRecordsReceiver>;
  let audit: unknown[];
  let permit: boolean;
  let consent: unknown[];
  let enabled: boolean;
  let available: boolean;

  beforeEach(() => {
    db = openAddonTestDatabase<Db & { close(): void }>('phr', { migrations: PHR_MIGRATIONS, ledgerTable: PHR_LEDGER_TABLE }, { slug: 'phr', defaults });
    audit = [];
    permit = true;
    consent = [];
    enabled = true;
    available = true;
    const host = buildAddonHost('phr', defaults);
    const sink = { logAuditEvent: async (e: unknown) => { audit.push(e); return 'id'; }, flushAuditQueue: async () => {} };
    const decide = async (): Promise<Decision> => ({ permit, applicable: true, reason: permit ? 'test-allow' : 'test-deny', policyIds: [] });
    phr = new PhrManager({
      store: new PhrRecordStore(db), decide, recordAudit: (e) => host.recordAuditEvent(sink, e), host,
      optedIn: async () => consent.length ? 'consent' : null,
      identityOf: async (c) => 'urn:test:' + c.username, usernameOf: async (id) => id.replace('urn:test:', '')
    });
    receiver = healthRecordsReceiver({
      records: () => available ? phr : null, healthRecordsOn: async () => enabled, decide,
      pendingConsent: async () => consent, keepInVault: async () => 'vault-file'
    });
  });
  afterEach(() => { try { db.close(); } catch { /* already closed by a test */ } });

  const rows = (username = 'alice'): Resource[] =>
    (db.prepare('SELECT content FROM phr_wearable_samples WHERE owner = ? ORDER BY external_uuid').all('urn:test:' + username) as { content: string }[])
      .map((r) => JSON.parse(r.content) as Resource);
  const records = (type = 'Observation', username = 'alice'): Resource[] =>
    (db.prepare('SELECT content FROM phr_resources WHERE owner = ? AND resource_type = ? AND deleted = 0 ORDER BY id').all('urn:test:' + username, type) as { content: string }[])
      .map((r) => JSON.parse(r.content) as Resource);
  const coded = (code: string, username = 'alice') => records('Observation', username).find((r) => r.code?.coding?.some((c: Resource) => c.code === code));

  async function importFile(content: string | object, username = 'alice') {
    const read = await wearableShim().read!(fileItem('wearables.json', content), context);
    return receiver.receive(read.items[0], user(username), {
      runId: 'run-1', source: { name: 'wearables.json', sha256: 'synthetic' }, chain: ['phr.wearables']
    });
  }

  it('reads the companion format and leaves FHIR and other JSON to their own readers', () => {
    const shim = wearableShim();
    expect(shim.accepts.canRead!(fileItem('w.json', fixture))).toBe(true);
    expect(fhirShim().accepts.canRead!(fileItem('w.json', fixture))).toBe(false);
    expect(shim.accepts.canRead!(fileItem('f.json', { resourceType: 'Observation', samples: [] }))).toBe(false);
    expect(shim.accepts.canRead!(fileItem('o.json', { something: [] }))).toBe(false);
    expect(shim.receivers).toEqual(['phr.health-records']);
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { ngdpbase: { shims: string[] } };
    expect(pkg.ngdpbase.shims).toContain(shim.name);
  });

  it('maps vendor readings to FHIR, keeps offsets and attributes the source', async () => {
    const out = await importFile(fixture);
    expect(out.status).toBe('stored');
    expect(rows()).toHaveLength(6);
    const hr = coded('8867-4')!;
    expect(hr.valueQuantity).toMatchObject({ value: 70, code: '/min' });
    expect(hr.effectivePeriod).toEqual({ start: '2026-03-05T00:00:00-05:00', end: '2026-03-06T00:00:00-05:00' });
    expect(hr.meta.tag).toContainEqual(expect.objectContaining({ code: 'pghd' }));
    expect(coded('29463-7')).toMatchObject({
      valueQuantity: { value: 68.039, code: 'kg' },
      effectiveDateTime: '2026-03-06T08:00:00+05:30',
      device: { display: 'Synthetic Scale' }
    });
    expect(coded('55423-8')!.valueQuantity.value).toBe(1200);
    expect(coded('93831-6')!.valueQuantity).toMatchObject({ value: 2, code: 'h' });
    expect(coded('85354-9')!.component.map((c: Resource) => c.valueQuantity.value).sort()).toEqual([120, 80]);
    expect(JSON.stringify(records('Provenance'))).toContain('urn:yourphr:source:wearables');
    expect(audit.length).toBe(1);
    expect(JSON.stringify(audit)).not.toContain('Synthetic Scale');
  });

  it('treats a file import and a direct upload of the same readings as one set', async () => {
    await importFile(fixture);
    const before = records();
    const again = await phr.importWearables(caller('alice'), JSON.parse(fixture));
    expect(again.samples).toEqual({ created: 0, updated: 0, unchanged: 6, skipped: 0 });
    expect(again.created + again.updated).toBe(0);
    expect(records()).toEqual(before);
    expect((await importFile(fixture)).status).toBe('duplicate');
  });

  it('writes only for the caller and ignores owners named in the body', async () => {
    await phr.importWearables(caller('alice'), { owner: 'urn:test:bob', userId: 'bob', samples: [{ ...heart('same', 60), subject: { reference: 'Patient/bob' } }] });
    expect(records('Observation', 'bob')).toEqual([]);
    expect(rows('bob')).toEqual([]);
    await importFile({ samples: [heart('same', 90)] }, 'bob');
    expect(coded('8867-4', 'alice')!.valueQuantity.value).toBe(60);
    expect(coded('8867-4', 'bob')!.valueQuantity.value).toBe(90);
  });

  it('applies corrections, moves a reading to another day and withdraws deleted readings', async () => {
    await phr.importWearables(caller('alice'), { samples: [heart('a', 60), heart('b', 80)] });
    await phr.importWearables(caller('alice'), { samples: [heart('b', 100)] });
    expect(coded('8867-4')!.valueQuantity.value).toBe(80);

    await phr.importWearables(caller('alice'), { samples: [heart('b', 100, '2026-03-07T10:00:00Z')] });
    expect(records().map((r) => r.valueQuantity.value).sort()).toEqual([100, 60]);

    await phr.importWearables(caller('alice'), { samples: [{ uuid: 'moved-none', metadata: { deleted: true } }, heart('c', 50, '2026-03-09T10:00:00Z')] });
    await phr.importWearables(caller('alice'), { samples: [heart('c', 50, '2026-03-10T10:00:00Z')] });
    expect(records().find((r) => r.effectivePeriod?.start === '2026-03-09T00:00:00Z')).toBeUndefined();

    await phr.importWearables(caller('alice'), { samples: [{ uuid: 'a', metadata: { deleted: true } }] });
    const first = records().find((r) => r.effectivePeriod?.start === '2026-03-05T00:00:00-05:00');
    expect(first).toBeUndefined();
    expect(records().find((r) => r.status === 'entered-in-error')).toBeDefined();
    expect(rows().find((r) => r.externalUuid === 'a')!.deleted).toBe(true);

    const missing = await phr.importWearables(caller('alice'), { samples: [{ uuid: 'never', metadata: { deleted: true } }] });
    expect(missing.samples.skipped).toBe(1);
  });

  it('pairs blood pressure readings sent in separate uploads', async () => {
    const half = (uuid: string, type: string, value: number) => ({
      uuid, type, correlation_uuid: 'bp-1', start: '2026-03-05T09:00:00-04:00', value, unit: 'mm[Hg]'
    });
    await phr.importWearables(caller('alice'), { samples: [half('s', 'HKQuantityTypeIdentifierBloodPressureSystolic', 121)] });
    await phr.importWearables(caller('alice'), { samples: [half('d', 'HKQuantityTypeIdentifierBloodPressureDiastolic', 79)] });
    const bp = records();
    expect(bp).toHaveLength(1);
    expect(bp[0].component.map((c: Resource) => c.valueQuantity.value).sort((a: number, b: number) => a - b)).toEqual([79, 121]);
    expect(bp[0].effectiveDateTime).toBe('2026-03-05T09:00:00-04:00');
  });

  it('accepts a direct FHIR Bundle of Observations and keeps a reading of a new metric', async () => {
    const result = await phr.importWearables(caller('alice'), {
      resourceType: 'Bundle', type: 'collection',
      entry: [
        { resource: { resourceType: 'Observation', identifier: [{ system: 'urn:uuid', value: 'f1' }], code: { coding: [{ system: 'http://loinc.org', code: '8867-4' }] }, effectiveDateTime: '2026-03-05T10:00:00Z', valueQuantity: { value: 66, code: '/min' } } },
        { resource: { resourceType: 'Observation', identifier: [{ value: 'f2' }], code: { text: 'future metric' }, type: 'HKFutureMetric', start: '2026-03-05T10:00:00Z', value: 3, unit: 'x' } }
      ]
    });
    expect(result.errors).toEqual([]);
    expect(result.samples.created).toBe(2);
    expect(records()).toHaveLength(2);
  });

  it('reports invalid readings without quoting them and refuses unreadable files', async () => {
    const bad = heart('bad', 98765);
    const read = await wearableShim().read!(fileItem('w.json', { samples: [heart('ok', 72), bad, heart('zone', 70, '2026-03-05T10:00:00')] }), context);
    expect(read.partial).toContain('2 wearable reading(s) rejected');
    const out = await receiver.receive(read.items[0], user('alice'), { runId: 'r', source: { name: 'w.json', sha256: 's' }, chain: [] });
    expect(out.status).toBe('stored');
    expect(out.message).toContain('2 skipped');
    expect(JSON.stringify([read.partial, out])).not.toContain('98765');
    expect(rows()).toHaveLength(1);

    await expect(wearableShim().read!(fileItem('w.json', '{"samples": [ private-marker'), context)).rejects.toThrow('not valid JSON');
    await expect(wearableShim().read!(fileItem('w.json', { samples: [bad] }), context)).rejects.toThrow(/no wearable reading could be read/);
    await expect(phr.importWearables(caller('alice'), { samples: 'nope' })).rejects.toMatchObject({ status: 400 });
    await expect(phr.importWearables(caller('alice'), { samples: [], device: 'nope' })).rejects.toMatchObject({ status: 400 });
    await expect(phr.importWearables(caller('alice'), { samples: Array.from({ length: 5001 }, () => heart('x', 70)) })).rejects.toMatchObject({ status: 400 });
    expect(rows()).toHaveLength(1);
  });

  it('refuses through the receiver and audits a denied direct upload', async () => {
    const read = await wearableShim().read!(fileItem('w.json', fixture), context);
    const info = { runId: 'r', source: { name: 'w.json', sha256: 's' }, chain: [] };
    enabled = false;
    expect((await receiver.receive(read.items[0], user('alice'), info)).status).toBe('refused');
    enabled = true;
    consent = ['terms'];
    expect((await receiver.receive(read.items[0], user('alice'), info)).status).toBe('refused');
    consent = [];
    available = false;
    expect((await receiver.receive(read.items[0], user('alice'), info)).status).toBe('refused');
    available = true;
    permit = false;
    expect((await receiver.receive(read.items[0], user('alice'), info)).status).toBe('refused');
    await expect(phr.importWearables(caller('alice'), JSON.parse(fixture))).rejects.toThrow('test-deny');
    expect(audit).toContainEqual(expect.objectContaining({ result: 'deny' }));
    expect(rows()).toEqual([]);
  });

  it('rolls back a failed upload and stores it when the same upload is retried', async () => {
    db.prepare("CREATE TRIGGER fail_phr_test BEFORE INSERT ON phr_resources WHEN NEW.resource_type = 'Provenance' BEGIN SELECT RAISE(ABORT, 'test failure'); END").run();
    const read = await wearableShim().read!(fileItem('w.json', fixture), context);
    const info = { runId: 'r', source: { name: 'w.json', sha256: 's' }, chain: [] };
    await expect(receiver.receive(read.items[0], user('alice'), info)).rejects.toThrow();
    expect(rows()).toEqual([]);
    expect(records()).toEqual([]);
    db.prepare('DROP TRIGGER fail_phr_test').run();
    expect((await receiver.receive(read.items[0], user('alice'), info)).status).toBe('stored');
    expect(rows()).toHaveLength(6);
  });

  it('answers a storage outage with 503 so the upload can be retried', async () => {
    const original = db.prepare.bind(db);
    db.prepare = (sql: string) => {
      if (sql.startsWith('INSERT INTO phr_wearable_samples')) {
        throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
      }
      return original(sql);
    };
    await expect(phr.importWearables(caller('alice'), JSON.parse(fixture))).rejects.toMatchObject({ status: 503 });
    db.prepare = original;
    expect(rows()).toEqual([]);
  });
});
