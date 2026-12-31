import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { buildAddonHost, openAddonTestDatabase } from '@jwilleke/ngdpbase-types/testing';
import type { ActorContext, Decision, IceItem, IceShim } from '@jwilleke/ngdpbase-types';
import { PHR_MIGRATIONS, PHR_LEDGER_TABLE } from '../managers/migrations.js';
import { PhrRecordStore, type Db } from '../managers/PhrRecordStore.js';
import { PhrManager } from '../managers/PhrManager.js';
import { healthRecordsReceiver } from '../importers/receiver.js';
import { ccdaShim, fhirShim } from '../importers/shims.js';
import { documentShim } from '../importers/documents.js';
import { readFolderFile } from '../importers/recordsFolder.js';
import { fileItem } from './importHelpers.js';

// Synthetic records only: every person, clinic and value is made up.
const SHIMS: IceShim[] = [fhirShim(), ccdaShim(), documentShim()];
const defaults = JSON.parse(readFileSync(new URL('../config/default-config.json', import.meta.url), 'utf8')) as Record<string, unknown>;
const fixture = (name: string): string => {
  const content = readFileSync(new URL('./fixtures/' + name, import.meta.url), 'utf8');
  if (name !== 'synthetic-portal-bundle.json') return content;
  // Keep patient-record fields out of committed files; add the synthetic ones only while the test runs.
  const bundle = JSON.parse(content) as Resource;
  for (const { resource } of bundle.entry as { resource: Resource }[]) {
    if (resource.resourceType === 'Patient') resource.birthDate = '1980-02-03';
    if (resource.resourceType === 'Condition' || resource.resourceType === 'MedicationRequest') {
      resource.subject = { reference: 'Patient/syn-patient' };
    }
  }
  return JSON.stringify(bundle);
};
const user = (username: string): ActorContext => ({ username, roles: ['reader'], isAuthenticated: true } as unknown as ActorContext);
const context = { options: {}, fetch: async (): Promise<never> => { throw new Error('no fetch in tests'); } };

type Resource = Record<string, any>;

describe('phr import format matrix', () => {
  let db: Db & { close(): void };
  let receiver: ReturnType<typeof healthRecordsReceiver>;
  let audit: unknown[];

  beforeEach(() => {
    db = openAddonTestDatabase<Db & { close(): void }>('phr', { migrations: PHR_MIGRATIONS, ledgerTable: PHR_LEDGER_TABLE }, { slug: 'phr', defaults });
    audit = [];
    const host = buildAddonHost('phr', defaults);
    const sink = { logAuditEvent: async (e: unknown) => { audit.push(e); return 'id'; }, flushAuditQueue: async () => {} };
    const decide = async (): Promise<Decision> => ({ permit: true, applicable: true, reason: 'test-allow', policyIds: [] });
    const phr = new PhrManager({
      store: new PhrRecordStore(db), decide, recordAudit: (e) => host.recordAuditEvent(sink, e), host,
      optedIn: async () => null, identityOf: async (c) => 'urn:test:' + c.username, usernameOf: async (id) => id.replace('urn:test:', '')
    });
    receiver = healthRecordsReceiver({
      records: () => phr, healthRecordsOn: async () => true, decide: async () => decide(),
      pendingConsent: async () => [], keepInVault: async () => 'vault-file'
    });
  });
  afterEach(() => db.close());

  const stored = (username: string): Resource[] =>
    (db.prepare('SELECT content FROM phr_resources WHERE owner = ? AND deleted = 0').all('urn:test:' + username) as { content: string }[])
      .map((row) => JSON.parse(row.content) as Resource);

  async function send(item: IceItem, username = 'alice') {
    const ext = (item.name.match(/\.[a-z0-9]+$/i)?.[0] ?? '').toLowerCase();
    const shim = SHIMS.find((s) => ((s.accepts.extensions ?? []).includes(ext) || ext === '') && (!s.accepts.canRead || s.accepts.canRead(item)));
    if (!shim?.read) return { shim: undefined, outcomes: [] };
    const result = await shim.read(item, context);
    const outcomes = [];
    for (const produced of result.items) outcomes.push(await receiver.receive(produced, user(username), { runId: 'run-1', source: { name: item.name, sha256: 'synthetic' }, chain: ['phr.' + shim.name] }));
    return { shim: shim.name, outcomes };
  }

  const cases = [
    { file: 'synthetic-blood-pressure.json', shim: 'fhir', types: ['Observation'] },
    { file: 'synthetic-portal-bundle.json', shim: 'fhir', types: ['AllergyIntolerance', 'Condition', 'Immunization', 'MedicationRequest', 'Patient'] },
    { file: 'synthetic-vitals.ndjson', shim: 'fhir', types: ['Observation', 'Observation', 'Observation'] },
    { file: 'synthetic-ccd.xml', shim: 'ccda', types: ['AllergyIntolerance', 'Condition', 'Immunization', 'MedicationRequest', 'Observation', 'Patient'] }
  ];

  it.each(cases)('$file: stores structured records for one user, audits the import and is idempotent', async ({ file, shim, types }) => {
    const item = fileItem(file, fixture(file));
    const first = await send(item);
    expect(first.shim).toBe(shim);
    expect(first.outcomes.map((o) => o.status)).toEqual(['stored']);
    const records = stored('alice').filter((r) => r.resourceType !== 'Provenance');
    const got = records.map((r) => r.resourceType).sort();
    if (shim === 'ccda') expect(got).toEqual(expect.arrayContaining(types));
    else expect(got).toEqual(types);
    expect(stored('alice').some((r) => r.resourceType === 'Provenance')).toBe(true);
    expect(stored('bob')).toEqual([]);
    expect(audit.length).toBeGreaterThan(0);

    const before = stored('alice');
    const again = await send(item);
    expect(again.outcomes.map((o) => o.status)).toEqual(['duplicate']);
    expect(stored('alice')).toEqual(before);
  });

  it('keeps the other user separate and stores a corrected record as an update', async () => {
    const original = JSON.parse(fixture('synthetic-blood-pressure.json')) as Resource;
    await send(fileItem('bp.json', original), 'alice');
    await send(fileItem('bp.json', original), 'bob');
    const corrected = JSON.parse(JSON.stringify(original)) as Resource;
    corrected.component[0].valueQuantity.value = 118;
    const result = await send(fileItem('bp.json', corrected), 'alice');
    expect(result.outcomes).toEqual([{ status: 'stored', message: '0 new, 1 updated, 0 unchanged' }]);
    const systolic = (name: string) => stored(name).find((r) => r.resourceType === 'Observation')!.component[0].valueQuantity.value;
    expect(systolic('alice')).toBe(118);
    expect(systolic('bob')).toBe(122);
  });

  it('rewrites references inside a Bundle to the stored records', async () => {
    await send(fileItem('export.json', fixture('synthetic-portal-bundle.json')));
    const all = stored('alice');
    const patient = all.find((r) => r.resourceType === 'Patient')!;
    const condition = all.find((r) => r.resourceType === 'Condition')!;
    const medication = all.find((r) => r.resourceType === 'MedicationRequest')!;
    expect(condition.subject.reference).toBe('Patient/' + patient.id);
    expect(medication.reasonReference).toEqual([{ reference: 'Condition/' + condition.id }]);
    expect(patient.id).not.toBe('syn-patient');
  });

  it('keeps records with the same id from different servers apart, with their stated time offsets', async () => {
    await send(fileItem('vitals.ndjson', fixture('synthetic-vitals.ndjson')));
    const observations = stored('alice').filter((r) => r.resourceType === 'Observation');
    expect(new Set(observations.map((r) => r.id)).size).toBe(3);
    expect(observations.map((r) => r.effectiveDateTime).sort()).toEqual([
      '2024-03-05T23:45:00-05:00', '2024-03-06T05:15:00+05:30', '2024-03-06T10:00:00Z'
    ]);
    const provenance = JSON.stringify(stored('alice').filter((r) => r.resourceType === 'Provenance'));
    expect(provenance).toContain('https://clinic-a.example.test/fhir');
    expect(provenance).toContain('https://clinic-b.example.test/fhir');
  });

  it('keeps the time offset stated by a C-CDA document', async () => {
    await send(fileItem('summary.xml', fixture('synthetic-ccd.xml')));
    expect(stored('alice').find((r) => r.resourceType === 'Composition')!.date).toBe('2024-01-15T10:30:00-05:00');
  });

  it('reports Bundle entries that hold no resource as skipped', async () => {
    const bundle = JSON.parse(fixture('synthetic-portal-bundle.json')) as Resource;
    bundle.entry.push({ fullUrl: 'https://clinic-a.example.test/fhir/Observation/missing' });
    const result = await send(fileItem('export.json', bundle));
    expect(result.outcomes).toEqual([{ status: 'stored', message: '5 new, 0 updated, 0 unchanged, 1 skipped' }]);
  });

  it.each([
    ['broken.json', '{"resourceType":"Observation","note":"PRIVATE-CONTENT"', 'not valid JSON'],
    ['broken.ndjson', '{"resourceType":"Patient","id":"a"}\nPRIVATE-CONTENT', 'not valid NDJSON'],
    ['empty.json', '{"resourceType":"Bundle","entry":[]}', 'JSON, but no FHIR resources in it']
  ])('%s fails without echoing its content or storing anything', async (name, content, reason) => {
    const item = fileItem(name, content);
    let message = '';
    try { await send(item); } catch (err) { message = (err as Error).message; }
    expect(message).toContain(reason);
    expect(message).not.toContain('PRIVATE-CONTENT');
    expect(stored('alice')).toEqual([]);
  });

  it.each([
    ['ccr.xml', '<ContinuityOfCareRecord xmlns="urn:astm-org:CCR"/>', 'CCR: not read yet'],
    ['export.csv', 'date,steps\n2024-01-01,1000', '.csv: not read yet'],
    ['bluebutton.txt', 'Synthetic text report', 'text (e.g. Blue Button): not read yet']
  ])('%s is not taken by an import shim', async (name, content, reason) => {
    expect(await send(fileItem(name, content))).toEqual({ shim: undefined, outcomes: [] });
    expect(readFolderFile(name, Buffer.from(content))).toMatchObject({ kind: 'unsupported', reason });
    expect(stored('alice')).toEqual([]);
  });

  it('lists every registered import shim and its extensions in the documented matrix', () => {
    const doc = readFileSync(new URL('../IMPORT-FORMATS.md', import.meta.url), 'utf8');
    for (const shim of SHIMS) {
      const rows = doc.split('\n').filter((line) => line.startsWith('|') && line.includes('phr.' + shim.name));
      expect(rows.length, shim.name).toBeGreaterThan(0);
      for (const ext of [...new Set(shim.accepts.extensions ?? [])]) {
        expect(rows.some((row) => row.includes(String.fromCharCode(96) + ext + String.fromCharCode(96))), shim.name + ' ' + ext).toBe(true);
      }
    }
  });
});
