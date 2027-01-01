import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { buildAddonHost, openAddonTestDatabase } from '@jwilleke/ngdpbase-types/testing';
import type { Decision, PermissionSubject } from '@jwilleke/ngdpbase-types';
import { PHR_MIGRATIONS, PHR_LEDGER_TABLE } from '../managers/migrations.js';
import { PhrRecordStore, type Db } from '../managers/PhrRecordStore.js';
import { PhrManager, type PhrCaller } from '../managers/PhrManager.js';
import { readCcr } from '../importers/ccr.js';
import { readFolderFile } from '../importers/recordsFolder.js';
import { fileItem, importFiles, shimFor } from './importHelpers.js';

const ORIGINAL = readFileSync(new URL('./fixtures/synthetic-ccr.xml', import.meta.url));
const CCR = ORIGINAL.toString('utf8');
type Json = Record<string, unknown>;
const ok = (xml = CCR) => {
  const got = readCcr(xml);
  if (!got.ok) throw new Error(got.reason);
  return got;
};
const byType = (resources: Json[], type: string) => resources.filter((r) => r.resourceType === type);
const record = (resources: Json[], value: string): Json => {
  const found = resources.find((r) => Array.isArray(r.identifier) && (r.identifier as Json[]).some((i) => i.value === value));
  if (!found) throw new Error('missing record ' + value);
  return found;
};
const wrap = (body: string) => '<ContinuityOfCareRecord xmlns="urn:astm-org:CCR"><Body>' + body + '</Body></ContinuityOfCareRecord>';

describe('reading a CCR document', () => {
  it('turns each section into the same FHIR records as a C-CDA document', () => {
    const { resources, partial } = ok();
    expect(partial).toBeUndefined();
    expect(resources.map((r) => r.resourceType)).toEqual([
      'Patient', 'Condition', 'Condition', 'MedicationRequest', 'AllergyIntolerance',
      'Observation', 'Observation', 'Observation', 'Immunization', 'Immunization', 'Procedure', 'DocumentReference'
    ]);
    expect(byType(resources, 'Patient')[0]).toMatchObject({
      name: [{ family: 'Synthetic', given: ['Alex'] }],
      birthDate: '1970-01-01',
      gender: 'female',
      identifier: [{ value: 'SYN-CCR-0001' }]
    });
    expect(record(resources, 'problem-1')).toMatchObject({
      code: { text: 'Essential hypertension', coding: [{ code: '59621000', system: 'http://snomed.info/sct' }] },
      clinicalStatus: { coding: [{ code: 'active' }] },
      onsetDateTime: '2015-06-10'
    });
    expect(record(resources, 'med-1')).toMatchObject({
      status: 'completed',
      medicationCodeableConcept: { coding: [{ code: '314076', system: 'http://www.nlm.nih.gov/research/umls/rxnorm' }] },
      dispenseRequest: { validityPeriod: { start: '2020-02-01', end: '2020-03-01' } },
      dosageInstruction: [{ text: 'Take one tablet daily', route: { text: 'Oral' }, doseAndRate: [{ doseQuantity: { value: 1 } }], patientInstruction: 'Take with water' }]
    });
    expect(record(resources, 'allergy-1')).toMatchObject({
      type: 'allergy',
      onsetDateTime: '2010-03-01',
      reaction: [{ manifestation: [{ text: 'Hives' }], severity: 'moderate' }]
    });
    expect(record(resources, 'result-1')).toMatchObject({
      status: 'final',
      code: { coding: [{ code: '4548-4', system: 'http://loinc.org' }] },
      valueQuantity: { value: 5.6, unit: '%' },
      effectiveDateTime: '2024-01-10T08:30:00-05:00',
      interpretation: [{ text: 'Normal' }],
      referenceRange: [{ text: '4.0-5.6 %' }]
    });
    expect(record(resources, 'panel-1').hasMember).toHaveLength(2);
    expect(record(resources, 'result-2').valueCodeableConcept).toEqual({ text: 'Negative' });
    expect(record(resources, 'imm-1')).toMatchObject({ status: 'completed', vaccineCode: { coding: [{ code: '150' }] } });
    expect(record(resources, 'procedure-1')).toMatchObject({ status: 'completed', performedDateTime: '2018-05-20', bodySite: [{ text: 'Left knee' }] });
  });

  it('keeps codes as stated and never adds a code or a coding system', () => {
    const { resources } = ok();
    expect(record(resources, 'problem-2').code).toEqual({ text: 'Synthetic childhood condition' });
    expect(record(resources, 'allergy-1').code).toEqual({ text: 'Penicillin', coding: [{ code: 'LOCAL-7' }] });
    expect((record(resources, 'procedure-1').code as Json).coding).toEqual([{ code: 'P-01', system: 'Synthetic local system' }]);
  });

  it('keeps free-text dates as text and never invents a date', () => {
    const { resources } = ok();
    const problem = record(resources, 'problem-2');
    expect(problem.onsetString).toBe('summer 2012');
    expect(problem.onsetDateTime).toBeUndefined();
    const result = record(resources, 'result-2');
    expect(result.effectiveDateTime).toBeUndefined();
    expect(result.note).toEqual([{ text: 'Date: January 2024' }]);
    expect(record(resources, 'imm-2')).toMatchObject({ occurrenceString: 'as a child' });
    expect(record(resources, 'imm-2').status).toBeUndefined();
    expect(record(resources, 'imm-1')).toMatchObject({
      occurrenceDateTime: '2023-10-01',
      note: [{ text: 'Date: 2023-10-01T09:15:00' }]
    });

    const undated = readCcr(wrap('<Procedures><Procedure><CCRDataObjectID>p</CCRDataObjectID><Description><Text>Synthetic procedure</Text></Description><DateTime><ExactDateTime>2024-02-30</ExactDateTime></DateTime></Procedure></Procedures>'));
    if (!undated.ok) throw new Error(undated.reason);
    expect(record(undated.resources, 'p')).toMatchObject({ performedString: '2024-02-30', status: 'unknown' });
    expect(byType(undated.resources, 'DocumentReference')[0]!.date).toBeUndefined();
  });

  it('keeps the original file byte for byte in a DocumentReference', () => {
    const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), ORIGINAL]);
    const file = readFolderFile('Export/summary.XML', bytes);
    expect(file.kind).toBe('fhir');
    if (file.kind !== 'fhir') return;
    const doc = byType(file.resources, 'DocumentReference')[0]!;
    const attachment = (doc.content as { attachment: Json }[])[0]!.attachment;
    expect(attachment).toMatchObject({ contentType: 'application/xml', size: bytes.length, title: 'summary.XML' });
    expect(Buffer.from(String(attachment.data), 'base64').equals(bytes)).toBe(true);
    expect(doc.date).toBe('2024-01-15T10:30:00-05:00');
    expect((doc.context as { related: Json[] }).related).toHaveLength(file.resources.length - 2);
  });

  it('gives the same records stable ids, and every reference resolves', () => {
    const first = ok().resources;
    expect(ok().resources).toEqual(first);
    const ids = new Set(first.map((r) => String(r.resourceType) + '/' + String(r.id)));
    expect(ids.size).toBe(first.length);
    for (const m of JSON.stringify(first).matchAll(/"reference":"([^"]+)"/g)) expect(ids.has(m[1]!)).toBe(true);
    const changed = ok(CCR.replace('<Value>5.6</Value>', '<Value>5.7</Value>')).resources;
    expect(record(changed, 'result-1').id).toBe(record(first, 'result-1').id);
  });

  it('reads prefixed CCR elements and character data', () => {
    const xml = '<c:ContinuityOfCareRecord xmlns:c="urn:astm-org:CCR"><c:Body><c:Problems><c:Problem><c:Description><c:Text><![CDATA[A & B]]> &#x26; C</c:Text></c:Description></c:Problem></c:Problems></c:Body></c:ContinuityOfCareRecord>';
    expect(byType(ok(xml).resources, 'Condition')[0]!.code).toEqual({ text: 'A & B & C' });
  });

  it('reports parts it does not convert without quoting the document', () => {
    const got = ok(CCR.replace('</Body>', '<SocialHistory><SocialHistoryElement><Description><Text>Synthetic private detail</Text></Description></SocialHistoryElement></SocialHistory><Problems><Problem/></Problems></Body>'));
    expect(got.partial).toBe('some parts were not converted (SocialHistory: 1; Problems: 1); the original document is kept');
    const alert = ok(wrap('<Alerts><Alert><Type><Text>Fall risk</Text></Type><Description><Text>Synthetic warning</Text></Description></Alert></Alerts>'));
    expect(byType(alert.resources, 'AllergyIntolerance')).toHaveLength(0);
    expect(alert.partial).toContain('Alerts other than allergies: 1');
  });

  it('skips an untyped alert that has no agent', () => {
    const got = ok(wrap('<Alerts><Alert><Description><Text>Fall risk</Text></Description></Alert></Alerts>'));
    expect(byType(got.resources, 'AllergyIntolerance')).toHaveLength(0);
    expect(got.partial).toContain('Alerts other than allergies: 1');
  });

  it('imports an untyped alert that has an agent as an allergy', () => {
    const got = ok(wrap('<Alerts><Alert><Description><Text>Penicillin</Text></Description><Agent><Product><ProductName><Text>Penicillin</Text></ProductName></Product></Agent></Alert></Alerts>'));
    expect(byType(got.resources, 'AllergyIntolerance')).toMatchObject([
      { resourceType: 'AllergyIntolerance', code: { text: 'Penicillin' } }
    ]);
    expect(got.partial).toBeUndefined();
  });

  it.each([
    '<ContinuityOfCareRecord xmlns="urn:astm-org:CCR"><Body>Alex Synthetic</Body>',
    '<ContinuityOfCareRecord><Body>Alex Synthetic</Problems></Body></ContinuityOfCareRecord>',
    '<!DOCTYPE ContinuityOfCareRecord SYSTEM "Alex Synthetic"><ContinuityOfCareRecord><Body/></ContinuityOfCareRecord>',
    '<ContinuityOfCareRecord><Body>&unknown;</Body></ContinuityOfCareRecord>'
  ])('refuses malformed XML without echoing it (%#)', (xml) => {
    const got = readFolderFile('broken.xml', Buffer.from(xml));
    expect(got.kind).toBe('unreadable');
    expect(JSON.stringify(got)).not.toContain('Alex Synthetic');
  });
});

describe('a CCR document through the import engine', () => {
  const defaults = JSON.parse(readFileSync(new URL('../config/default-config.json', import.meta.url), 'utf8')) as Record<string, unknown>;
  const allowAll = async (): Promise<Decision> => ({ permit: true, applicable: true, reason: 'test-allow', policyIds: [] });
  const alice: PhrCaller = {
    subject: { username: 'alice', roles: ['reader'], isAuthenticated: true } as unknown as PermissionSubject,
    ipAddress: '127.0.0.1',
    enforceDeny: async (permission: string) => { throw new Error(`refused ${permission}`); }
  };
  let db: Db & { close(): void };
  let phr: PhrManager;
  beforeEach(() => {
    db = openAddonTestDatabase<Db & { close(): void }>('phr', { migrations: PHR_MIGRATIONS, ledgerTable: PHR_LEDGER_TABLE }, { slug: 'phr', defaults });
    const host = buildAddonHost('phr', defaults);
    const sink = { logAuditEvent: async () => 'id', flushAuditQueue: async () => {} };
    phr = new PhrManager({ store: new PhrRecordStore(db), decide: allowAll, recordAudit: (e) => host.recordAuditEvent(sink, e), host, optedIn: async () => null, identityOf: async (c) => `urn:test:${c.username}`, usernameOf: async (id) => id.replace('urn:test:', '') });
  });
  afterEach(() => db.close());

  it('the XML reader accepts CCR and C-CDA, and stores a CCR once', async () => {
    expect(shimFor(fileItem('summary.xml', CCR))?.name).toBe('ccda');
    const count = ok().resources.length;
    expect(await importFiles(phr, alice, { 'summary.xml': CCR })).toMatchObject({ created: count, updated: 0, unchanged: 0 });
    expect(await importFiles(phr, alice, { 'summary.xml': CCR })).toMatchObject({ created: 0, updated: 0, unchanged: count });
    const docs = await phr.list(alice, 'DocumentReference');
    expect(docs).toHaveLength(1);
    expect(await phr.list(alice, 'Condition')).toHaveLength(2);
  });
});
