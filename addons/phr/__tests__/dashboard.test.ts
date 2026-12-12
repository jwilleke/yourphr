/**
 * The health dashboard, slice 1 (yourphr#1095; design docs/design/phr-health-dashboard.md,
 * Jim's answers of 2026-12-11 on yourphr#1093). Every record here is made up.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { buildAddonHost, openAddonTestDatabase, formatters } from '@jwilleke/ngdpbase-types/testing';
import type { Decision, PermissionSubject } from '@jwilleke/ngdpbase-types';
import { PHR_MIGRATIONS, PHR_LEDGER_TABLE } from '../managers/migrations.js';
import { PhrRecordStore, type Db } from '../managers/PhrRecordStore.js';
import { PhrManager, type PhrCaller } from '../managers/PhrManager.js';
import { createPhrRecordsPlugin } from '../plugins/PhrRecordsPlugin.js';
import { healthRecordsOnFor } from '../preferences.js';
import { documentReference } from '../importers/documents.js';
import {
  BUILT_SECTIONS, PHR_SECTION_VERSION, SECTIONS, detailFields, conditionTier, placement, rowWords, sectionOf, sourceWords, uploadedFileUrl
} from '../sections.js';

const defaults = JSON.parse(readFileSync(new URL('../config/default-config.json', import.meta.url), 'utf8')) as Record<string, unknown>;
const allowAll = async (): Promise<Decision> => ({ permit: true, applicable: true, reason: 'test-allow', policyIds: [] });

class Refused extends Error {}
const caller = (username: string): PhrCaller => ({
  subject: { username, roles: ['reader'], isAuthenticated: true } as unknown as PermissionSubject,
  ipAddress: '127.0.0.1',
  enforceDeny: async () => { throw new Refused(); }
});

/** What a person reads: tags and attribute values (links) left out. */
const visibleText = (html: string): string => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
/** Undo the page's escaping of a `<pre>` body. */
const unescape = (s: string): string => s
  .replace(/&#91;/g, '[').replace(/&#93;/g, ']').replace(/&#123;/g, '{').replace(/&#125;/g, '}')
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#x27;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const rawBlocks = (html: string): unknown[] => [...html.matchAll(/<pre class="phr-raw-json"><code>([\s\S]*?)<\/code><\/pre>/g)].map((m) => JSON.parse(unescape(m[1]!)));
/** The HTML of one section on the dashboard. */
const sectionHtml = (html: string, id: string): string => html.match(new RegExp(`<section class="phr-section" id="phr-section-${id}">([\\s\\S]*?)</section>`))?.[1] ?? '';

const SNOMED = 'http://snomed.info/sct';
const ICD10 = 'http://hl7.org/fhir/sid/icd-10-cm';
const FMH = 'https://fhir.followmyhealth.example/id/translation';

// A FollowMyHealth-shaped Condition set: its two lists ("Health Conditions",
// "Personal Health Conditions") carried in the identifier, no category.
const fmhHealth = { resourceType: 'Condition', id: 'fmh-health-1', identifier: [{ value: 'urn:example:HealthCondition,0001' }], clinicalStatus: { coding: [{ code: 'active' }] }, code: { coding: [{ system: ICD10, code: 'E11.9', display: 'Type 2 diabetes' }] }, onsetDateTime: '2015-03-01' };
const fmhHealthNoCode = { resourceType: 'Condition', id: 'fmh-health-2', identifier: [{ value: 'urn:example:HealthCondition,0002' }], clinicalStatus: { coding: [{ code: 'active' }] }, code: { text: 'Knee pain' }, recordedDate: '2022-02-02' };
const fmhPersonal = { resourceType: 'Condition', id: 'fmh-personal-1', identifier: [{ value: 'urn:example:PersonalHealthConsideration,0003' }], clinicalStatus: { coding: [{ code: 'active' }] }, code: { text: 'Retired teacher' }, recordedDate: '2020-01-01' };
// Conflicting signals: the personal list, but a standard code. The safety bias makes it a health problem.
const fmhConflict = { resourceType: 'Condition', id: 'fmh-personal-2', identifier: [{ value: 'urn:example:PersonalHealthConsideration,0004' }], clinicalStatus: { coding: [{ code: 'active' }] }, code: { coding: [{ system: SNOMED, code: '38341003', display: 'High blood pressure' }] } };
const selfReported = { resourceType: 'Condition', id: 'self-1', asserter: { reference: 'Patient/p1' }, code: { coding: [{ system: FMH, code: '6b1e-uuid', display: 'Seasonal sniffles' }] }, clinicalStatus: { coding: [{ code: 'active' }] }, onsetDateTime: '2023-04-01' };
const sdohStated = { resourceType: 'Condition', id: 'sdoh-1', category: [{ coding: [{ code: 'sdoh' }] }, { coding: [{ code: 'problem-list-item' }] }], code: { text: 'Lives alone' } };
const ruledOut = { resourceType: 'Condition', id: 'ruled-out-1', verificationStatus: { coding: [{ code: 'refuted' }] }, code: { text: 'Asthma' }, recordedDate: '2019-05-05' };
const withdrawnCondition = { resourceType: 'Condition', id: 'eie-1', verificationStatus: { coding: [{ code: 'entered-in-error' }] }, code: { text: 'Gout' }, recordedDate: '2024-01-01' };
const resolvedCondition = { resourceType: 'Condition', id: 'resolved-1', clinicalStatus: { coding: [{ code: 'resolved' }] }, code: { text: 'Broken wrist' }, onsetDateTime: '2010-06-01', abatementDateTime: '2010-09-01' };

const medRequest = { resourceType: 'MedicationRequest', id: 'med-req-1', status: 'active', intent: 'order', medicationCodeableConcept: { coding: [{ system: 'http://www.nlm.nih.gov/research/umls/rxnorm', code: '314076', display: 'Lisinopril 10 mg tablet' }] }, authoredOn: '2024-01-15', dosageInstruction: [{ text: 'Take one tablet by mouth daily' }], reasonCode: [{ text: 'High blood pressure' }] };
const medStatement = { resourceType: 'MedicationStatement', id: 'med-stmt-1', status: 'stopped', medicationReference: { reference: 'Medication/m1', display: 'Example statin 20 mg' }, effectivePeriod: { start: '2018-01-01', end: '2020-01-01' } };
const medDispense = { resourceType: 'MedicationDispense', id: 'med-disp-1', status: 'completed', medicationCodeableConcept: { text: 'Amoxicillin 500 mg capsule' }, whenHandedOver: '2023-03-03' };
const allergy = { resourceType: 'AllergyIntolerance', id: 'allergy-1', verificationStatus: { coding: [{ code: 'confirmed' }] }, clinicalStatus: { coding: [{ code: 'active' }] }, code: { coding: [{ system: SNOMED, code: '91936005', display: 'Penicillin' }] }, reaction: [{ manifestation: [{ text: 'Hives' }], severity: 'moderate' }], recordedDate: '2001-07-01' };
const noKnown = { resourceType: 'AllergyIntolerance', id: 'allergy-nka', code: { coding: [{ system: SNOMED, code: '716186003', display: 'No known allergy' }] }, recordedDate: '2023-02-10' };
const flu = { resourceType: 'Immunization', id: 'imm-1', status: 'completed', vaccineCode: { coding: [{ system: 'http://hl7.org/fhir/sid/cvx', code: '141', display: 'Influenza vaccine' }] }, occurrenceDateTime: '2023-10-05', primarySource: true, lotNumber: 'LOT-EXAMPLE-1' };
const notGiven = { resourceType: 'Immunization', id: 'imm-2', status: 'not-done', vaccineCode: { text: 'Shingles vaccine' }, occurrenceDateTime: '2022-11-01', statusReason: { text: 'Patient declined' } };
const lab = { resourceType: 'Observation', id: 'obs-1', status: 'final', code: { text: 'Glucose' }, valueQuantity: { value: 98, unit: 'mg/dL' }, effectiveDateTime: '2024-03-02' };
const coverage = { resourceType: 'Coverage', id: 'cov-1', status: 'active', type: { text: 'Example Health Plan' }, period: { start: '2024-01-01' } };
// Only a bare code: no name the patient could read.
const codeOnly = { resourceType: 'Procedure', id: 'proc-1', status: 'completed', code: { coding: [{ system: SNOMED, code: '73761001' }] }, text: { status: 'generated', div: '<div xmlns="http://www.w3.org/1999/xhtml"><p>Screening colonoscopy, no findings</p></div>' } };
const nothing = { resourceType: 'Observation', id: 'obs-blank', status: 'final', code: { coding: [{ system: 'http://loinc.org', code: '0000-0' }] } };
const uploadedPdf = documentReference({ contentType: 'application/pdf', label: 'PDF document', size: 2048, sha1: 'c2hhMQ==' }, { ref: 'att-0123abcd', sha256: 'ab'.repeat(32) } as never, 'example-upload/sample-report.pdf');

const ALL = [fmhHealth, fmhHealthNoCode, fmhPersonal, fmhConflict, selfReported, sdohStated, ruledOut, withdrawnCondition, resolvedCondition,
  medRequest, medStatement, medDispense, allergy, noKnown, flu, notGiven, lab, coverage, codeOnly, nothing, uploadedPdf] as Record<string, unknown>[];

describe('sections: where each record goes (pure)', () => {
  it('lists the sections in the live order, Vitals as its own section (Q2), Everything else last', () => {
    expect(SECTIONS.map((s) => s.label)).toEqual(['Medical Concerns', 'Patient Profile', 'Medications', 'Allergies', 'Vitals', 'Lab Results', 'Immunizations', 'Visits & Notes', 'Procedures', 'Documents', 'Practitioners', 'Everything else']);
    expect(BUILT_SECTIONS.map((s) => s.id)).toEqual(['concerns', 'medications', 'allergies', 'immunizations', 'other']);
  });

  it('places the four slice-1 kinds and sends every other record to Everything else', () => {
    expect(sectionOf(medRequest)).toBe('medications');
    expect(sectionOf(medStatement)).toBe('medications');
    expect(sectionOf(medDispense)).toBe('medications');
    expect(sectionOf({ resourceType: 'MedicationAdministration', id: 'x' })).toBe('medications');
    expect(sectionOf({ resourceType: 'Medication', id: 'x' })).toBe('medications');
    expect(sectionOf(allergy)).toBe('allergies');
    expect(sectionOf(noKnown)).toBe('allergies');
    expect(sectionOf(flu)).toBe('immunizations');
    expect(sectionOf(fmhHealth)).toBe('concerns');
    for (const r of [lab, coverage, codeOnly, nothing, uploadedPdf]) expect(sectionOf(r)).toBe('other');
    expect(sectionOf({ resourceType: 'Communication', id: 'n' })).toBeNull();
    expect(sectionOf({ resourceType: 'Provenance', id: 'p' })).toBeNull();
  });

  it("never mixes FollowMyHealth's Health Conditions and Personal Health Conditions (requirement 5)", () => {
    expect(conditionTier(fmhHealth)).toBe('clinician');
    expect(conditionTier(fmhHealthNoCode)).toBe('clinician');
    expect(conditionTier(fmhPersonal)).toBe('profile');
    expect(conditionTier(sdohStated)).toBe('profile');
    expect(conditionTier(selfReported)).toBe('self-reported');
    // Conflicting signals count as a health problem, never a profile item (the safety bias).
    expect(conditionTier(fmhConflict)).toBe('clinician');
    expect(sectionOf(fmhHealth)).toBe('concerns');
    expect(sectionOf(fmhHealthNoCode)).toBe('concerns');
    expect(sectionOf(fmhConflict)).toBe('concerns');
    expect(sectionOf(selfReported)).toBe('concerns');
    // Personal items wait for Patient Profile (slice 3) under Everything else, never in Medical Concerns.
    expect(sectionOf(fmhPersonal)).toBe('other');
    expect(sectionOf(sdohStated)).toBe('other');
  });

  it('keeps ruled-out and withdrawn records, ranked after current ones (nothing provided is hidden)', () => {
    expect(placement(fmhHealth)).toEqual({ section: 'concerns', rank: 2, date: '2015-03-01' });
    expect(placement(ruledOut)).toEqual({ section: 'concerns', rank: 1, date: '2019-05-05' });
    expect(placement(withdrawnCondition)).toEqual({ section: 'concerns', rank: 0, date: '2024-01-01' });
    expect(placement({ resourceType: 'Immunization', id: 'x', status: 'entered-in-error', vaccineCode: { text: 'X' } })?.rank).toBe(0);
    expect(placement(fmhConflict)?.date).toBe('');
  });
});

describe('row words: plain language, no codes', () => {
  it('says what it is, its state and its date, in plain words', () => {
    expect(rowWords(fmhHealth)).toEqual({ title: 'Type 2 diabetes', titleFrom: 'stated', detail: 'active since 2015-03-01' });
    expect(rowWords(resolvedCondition).detail).toBe('started 2010-06-01, resolved 2010-09-01');
    expect(rowWords(ruledOut)).toMatchObject({ detail: 'ruled out, recorded 2019-05-05', group: 'ruled-out' });
    expect(rowWords(withdrawnCondition)).toMatchObject({ detail: 'withdrawn by your provider, recorded 2024-01-01', group: 'withdrawn' });
    expect(rowWords(medRequest)).toEqual({ title: 'Lisinopril 10 mg tablet', titleFrom: 'stated', detail: 'active, prescribed 2024-01-15' });
    expect(rowWords(medStatement)).toMatchObject({ title: 'Example statin 20 mg', detail: 'stopped, since 2018-01-01' });
    expect(rowWords(medDispense).detail).toBe('completed, dispensed 2023-03-03');
    expect(rowWords(allergy)).toEqual({ title: 'Penicillin', titleFrom: 'stated', detail: 'Hives (confirmed), recorded 2001-07-01' });
    expect(rowWords(noKnown)).toMatchObject({ title: 'No known allergy', detail: 'as recorded 2023-02-10' });
    expect(rowWords(flu).detail).toBe('given 2023-10-05');
    expect(rowWords(notGiven).detail).toBe('not given, date 2022-11-01');
    expect(rowWords(lab).detail).toBe('lab result or measurement, 98 mg/dL, 2024-03-02');
  });

  it('never shows a code: no name falls back to the narrative, labelled, then to a plain sentence', () => {
    const proc = rowWords(codeOnly);
    expect(proc).toMatchObject({ title: 'Screening colonoscopy, no findings', titleFrom: 'narrative' });
    expect(JSON.stringify(proc)).not.toContain('73761001');
    const blank = rowWords(nothing);
    expect(blank).toMatchObject({ title: 'Your provider sent a lab result or measurement without a name', titleFrom: 'unnamed' });
    expect(JSON.stringify(blank)).not.toContain('0000-0');
    for (const r of ALL) {
      const words = JSON.stringify(rowWords(r));
      for (const code of ['E11.9', '38341003', '6b1e-uuid', '314076', '91936005', '716186003', '141"', r.id as string]) expect(words).not.toContain(code);
    }
  });

  it('says who it came from: "Patient provided", or the import floor until sources name the provider (Q4)', () => {
    expect(sourceWords(selfReported)).toBe('Patient provided');
    expect(sourceWords(uploadedPdf)).toBe('Patient provided');
    expect(sourceWords(fmhHealth)).toBe('Source: your imported records');
  });

  it('links a kept file only at its vault address', () => {
    expect(uploadedFileUrl(uploadedPdf)).toBe('/attachments/att-0123abcd');
    expect(uploadedFileUrl({ resourceType: 'DocumentReference', id: 'd', content: [{ attachment: { url: 'javascript:alert(1)' } }] })).toBeUndefined();
    expect(uploadedFileUrl({ resourceType: 'DocumentReference', id: 'd', content: [{ attachment: { url: 'https://elsewhere.example/x.pdf' } }] })).toBeUndefined();
    expect(uploadedFileUrl(lab)).toBeUndefined();
  });
});

describe('the dashboard through the one door', () => {
  let db: Db & { close(): void };
  let phr: PhrManager;
  let audit: Record<string, unknown>[];
  let prepared: string[];
  const alice = { username: 'alice', isAuthenticated: true, roles: ['reader'] };
  const bob = { username: 'bob', isAuthenticated: true, roles: ['reader'] };
  const on = healthRecordsOnFor(() => ({ enabledAddonsFor: async () => ['phr'] }));
  const view = (who: unknown, query: Record<string, string> = {}) =>
    createPhrRecordsPlugin(() => phr, on).execute!({ pageName: 'My Health Records', linkGraph: {}, formatters, userContext: who, query } as never, {}) as Promise<string>;
  const writeAll = async (records: readonly Record<string, unknown>[], who = 'alice') => {
    for (const r of records) await phr.write(caller(who), r, r.resourceType === 'DocumentReference' ? 'folder' : 'synthetic');
  };

  beforeEach(() => {
    db = openAddonTestDatabase<Db & { close(): void }>('phr', { migrations: PHR_MIGRATIONS, ledgerTable: PHR_LEDGER_TABLE }, { slug: 'phr', defaults });
    audit = [];
    prepared = [];
    const host = buildAddonHost('phr', defaults);
    const sink = { logAuditEvent: async (e: Record<string, unknown>) => { audit.push(e); return 'id'; }, flushAuditQueue: async () => {} };
    // Every statement the store prepares is recorded, so its query plans can be checked.
    const watched: Db = { prepare: (sql) => { prepared.push(sql); return db.prepare(sql); }, transaction: (fn) => db.transaction(fn) };
    phr = new PhrManager({
      store: new PhrRecordStore(watched), decide: allowAll, recordAudit: (e) => host.recordAuditEvent(sink, e), host,
      optedIn: async () => null, identityOf: async (c) => `urn:test:${c.username}`, usernameOf: async (id) => id.replace('urn:test:', '')
    });
  });
  afterEach(() => db.close());

  it('puts every stored record in exactly one section, and the counts add up to what is stored', async () => {
    await writeAll(ALL);
    await phr.addNote(caller('alice'), { resourceType: 'Observation', id: 'obs-1' }, 'a note is not a record of its own');
    const d = await phr.dashboard(caller('alice'), { perSection: 50 });
    expect(d.recordTotal).toBe(ALL.length);
    expect(d.placedTotal).toBe(ALL.length);
    const counts = Object.fromEntries(d.sections.map((s) => [s.id, s.count]));
    expect(counts).toEqual({ concerns: 7, medications: 3, allergies: 2, immunizations: 2, other: 7 });
    const listed = d.sections.flatMap((s) => s.rows.map((r) => `${r.resourceType}/${r.id}`));
    expect(listed.length).toBe(ALL.length);
    expect(new Set(listed).size).toBe(ALL.length);
    for (const s of d.sections) expect(s.rows.length).toBe(s.count);
  });

  it('orders a section: current first by stated date (undated last), then ruled out, then withdrawn', async () => {
    await writeAll(ALL);
    const d = await phr.dashboard(caller('alice'), { perSection: 50 });
    const concerns = d.sections.find((s) => s.id === 'concerns')!.rows.map((r) => r.id);
    expect(concerns).toEqual(['self-1', 'fmh-health-2', 'fmh-health-1', 'resolved-1', 'fmh-personal-2', 'ruled-out-1', 'eie-1']);
  });

  it('pages a section to its end, listing exactly its count', async () => {
    const meds = Array.from({ length: 63 }, (_, i) => ({ resourceType: 'MedicationStatement', id: `m${i}`, status: 'active', medicationCodeableConcept: { text: `Example medicine ${i}` }, effectiveDateTime: `2020-01-${String((i % 28) + 1).padStart(2, '0')}` }));
    await writeAll(meds);
    const p1 = await phr.section(caller('alice'), 'medications', 1);
    const p2 = await phr.section(caller('alice'), 'medications', 2);
    const p3 = await phr.section(caller('alice'), 'medications', 3);
    expect(p1.count).toBe(63);
    expect(p1.rows.length).toBe(50);
    expect(p2.rows.length).toBe(13);
    expect(p3.rows.length).toBe(0);
    expect(new Set([...p1.rows, ...p2.rows].map((r) => r.id)).size).toBe(63);
    const html = await view(alice, { section: 'medications', page: '2' });
    expect(html).toContain('Page 2 of 2');
    expect(html).toContain('Previous');
    expect((html.match(/class="phr-row"/g) ?? []).length).toBe(13);
  });

  it('draws the four slice-1 sections with counts, Everything else, and the count line', async () => {
    await writeAll(ALL);
    const html = await view(alice);
    for (const label of ['Medical Concerns', 'Medications', 'Allergies', 'Immunizations', 'Everything else']) expect(html).toContain(label);
    expect(html).toContain('7 health problems');
    expect(html).toContain('3 medication records');
    expect(html).toContain('2 allergy records');
    expect(html).toContain('2 vaccinations');
    expect(html).toContain(`All ${ALL.length} of your records are in the sections above.`);
    // Sections not built yet draw nothing (their records are under Everything else).
    expect(html).not.toContain('Patient Profile');
    expect(html).not.toContain('Lab Results');
    // Five rows a section, then "See all".
    expect(sectionHtml(html, 'concerns')).toContain('See all 7');
    expect(sectionHtml(html, 'medications')).not.toContain('See all');
  });

  it("keeps FollowMyHealth's personal items out of Medical Concerns on the page", async () => {
    await writeAll(ALL);
    const html = await view(alice, { section: 'concerns' });
    expect(visibleText(html)).toContain('Type 2 diabetes');
    expect(visibleText(html)).toContain('Knee pain');
    expect(visibleText(html)).toContain('High blood pressure');
    expect(visibleText(html)).not.toContain('Retired teacher');
    expect(visibleText(html)).not.toContain('Lives alone');
    expect(html).toContain('Ruled out');
    expect(html).toContain('Withdrawn by your provider (entered in error)');
    const other = visibleText(await view(alice, { section: 'other' }));
    expect(other).toContain('Retired teacher');
    expect(other).toContain('Lives alone');
  });

  it('shows plain words on every row, never a code, a FHIR kind name or an id', async () => {
    await writeAll(ALL);
    for (const section of ['concerns', 'medications', 'allergies', 'immunizations', 'other']) {
      const shown = visibleText(await view(alice, { section }));
      for (const code of ['E11.9', '38341003', '6b1e-uuid', '314076', '91936005', '716186003', '73761001', '0000-0']) expect(shown).not.toContain(code);
      for (const kind of ['MedicationRequest', 'AllergyIntolerance', 'Immunization', 'Observation', 'Condition', 'DocumentReference']) expect(shown).not.toMatch(new RegExp(`\\b${kind}\\b`));
    }
    const shown = visibleText(await view(alice));
    expect(shown).toContain("In your provider's words: Screening colonoscopy, no findings");
    expect(shown).toContain('Your provider sent a lab result or measurement without a name');
    expect(shown).toContain('Patient provided');
  });

  it('says so when a section is empty, and guesses nothing', async () => {
    await writeAll([lab]);
    const html = await view(alice);
    expect(html).toContain('No health problems in your records.');
    expect(html).toContain('No medication records in your records.');
    expect(html).toContain('No allergy records in your records.');
    expect(html).toContain('No vaccinations in your records.');
    expect(sectionHtml(html, 'other')).toContain('Glucose');
    expect(await view(alice, { section: 'allergies' })).toContain('No allergy records in your records.');
  });

  it('says so when there are no records at all', async () => {
    const html = await view(alice);
    expect(html).toContain("don't have any health records here yet");
    expect(html).not.toContain('phr-section');
  });

  it('opens a row in plain words, with the provider note, your notes, and "Show raw data" exactly as stored', async () => {
    await writeAll([{ ...medRequest, note: [{ text: 'Recheck blood pressure in 3 months' }] }]);
    await phr.addNote(caller('alice'), { resourceType: 'MedicationRequest', id: 'med-req-1', }, 'Asked about <morning> doses');
    const html = await view(alice, { record: 'MedicationRequest/med-req-1' });
    const shown = visibleText(html);
    expect(shown).toContain('Lisinopril 10 mg tablet');
    expect(shown).toContain('Take one tablet by mouth daily');
    expect(shown).toContain('High blood pressure');
    expect(shown).toContain('Recheck blood pressure in 3 months');
    expect(html).toContain('Asked about &lt;morning&gt; doses');
    expect(html).toContain('<summary>Show raw data</summary>');
    const stored = (await phr.read(caller('alice'), 'MedicationRequest', 'med-req-1'))!.resource;
    expect(rawBlocks(html)[0]).toEqual(stored);
    // The code is in the raw data, and only there.
    const outsideRaw = html.replace(/<details class="phr-raw">[\s\S]*<\/details>/, '');
    expect(outsideRaw).not.toContain('314076');
    expect(html).toContain('314076');
  });

  it('draws the technical view as the stored record, byte for byte in meaning, with its Provenance', async () => {
    await phr.importFile(caller('alice'), { resources: [{ ...flu, id: 'orig-1' }], fullUrls: ['https://fhir.portal.example/r4/Immunization/orig-1'] } as never);
    const d = await phr.dashboard(caller('alice'));
    const row = d.sections.find((s) => s.id === 'immunizations')!.rows[0]!;
    const html = await view(alice, { record: `Immunization/${row.id}`, view: 'technical' });
    const [record, provenance] = rawBlocks(html) as Record<string, unknown>[];
    expect(record).toEqual(row.resource);
    expect(provenance).toMatchObject({ resourceType: 'Provenance', target: [{ reference: `Immunization/${row.id}` }] });
    const detail = visibleText(await view(alice, { record: `Immunization/${row.id}` }));
    expect(detail).toContain('Sent by fhir.portal.example');
  });

  it('offers "Open file" and "Show raw data" for a kept document, wherever it is listed', async () => {
    await writeAll([uploadedPdf, lab]);
    const ref = `DocumentReference/${String(uploadedPdf.id)}`;
    const dash = await view(alice);
    const other = sectionHtml(dash, 'other');
    expect(other).toContain('href="/attachments/att-0123abcd"');
    expect(other).toContain('>Open file</a>');
    expect(other).toContain(`href="?record=${encodeURIComponent(ref)}&amp;view=technical">Show raw data</a>`);
    // Newest records and search results offer the same.
    const newest = dash.split('<section')[0]!;
    expect(newest).toContain('>Open file</a>');
    const found = await view(alice, { q: 'sample' });
    expect(found).toContain('>Open file</a>');
    expect(found).toContain('Show raw data');
    // Only the kept file gets "Open file"; every row gets "Show raw data".
    expect((other.match(/>Open file</g) ?? []).length).toBe(1);
    expect((other.match(/>Show raw data</g) ?? []).length).toBe(2);
    const detail = await view(alice, { record: ref });
    expect(detail).toContain('>Open file</a>');
    expect(visibleText(detail)).toContain('PDF document: sample-report.pdf');
    expect(visibleText(detail)).toContain('Patient provided');
    expect(rawBlocks(detail)[0]).toEqual((await phr.read(caller('alice'), 'DocumentReference', String(uploadedPdf.id)))!.resource);
  });

  it('never links a record-supplied URL that is not a vault file', async () => {
    await writeAll([{ resourceType: 'DocumentReference', id: 'doc-bad', status: 'current', type: { text: 'Letter' }, content: [{ attachment: { url: 'javascript:alert(1)', title: 'letter.pdf' } }] }]);
    const html = await view(alice);
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('Open file');
  });

  it('keeps the search box and its results (requirement 11), escaped', async () => {
    await writeAll(ALL);
    const html = await view(alice, { q: 'diabetes' });
    expect(html).toContain('Find in your records');
    expect(html).toContain('Matching “diabetes”');
    expect(visibleText(html)).toContain('Type 2 diabetes');
    expect(html).toContain('Show raw data');
    const none = await view(alice, { q: '<img src=x>' });
    expect(none).not.toContain('<img src=x>');
    expect(none).toContain('&lt;img src=x&gt;');
  });

  it('draws the dashboard for anything that does not check out, and says so for a record that is not there', async () => {
    await writeAll([lab]);
    for (const query of [{ record: '../../etc/passwd' } as Record<string, string>, { record: 'Observation/obs-1 OR 1=1' }, { section: 'nope' }, { section: 'labs' }]) {
      expect(await view(alice, query)).toContain('phr-dashboard');
    }
    expect(await view(alice, { record: 'Observation/missing' })).toContain('That record was not found');
  });

  it("shows one user's dashboard to that user only", async () => {
    await writeAll(ALL, 'alice');
    await writeAll([lab], 'bob');
    const mine = await phr.dashboard(caller('bob'), { perSection: 50 });
    expect(mine.recordTotal).toBe(1);
    expect(mine.sections.flatMap((s) => s.rows).map((r) => r.id)).toEqual(['obs-1']);
    // Bob's view of Alice's record id is his own namespace: he has no such record.
    expect(await view(bob, { record: 'MedicationRequest/med-req-1' })).toContain('That record was not found');
    // Asking the door for Alice's records by owner is refused, by every dashboard method.
    await expect(phr.dashboard(caller('bob'), {}, 'urn:test:alice')).rejects.toBeInstanceOf(Refused);
    await expect(phr.section(caller('bob'), 'medications', 1, 'urn:test:alice')).rejects.toBeInstanceOf(Refused);
    await expect(phr.recordView(caller('bob'), 'MedicationRequest', 'med-req-1', 'urn:test:alice')).rejects.toBeInstanceOf(Refused);
  });

  it('is refused until the user has opted in, and the page says so without content', async () => {
    const host = buildAddonHost('phr', defaults);
    const sink = { logAuditEvent: async () => 'id', flushAuditQueue: async () => {} };
    phr = new PhrManager({ store: new PhrRecordStore(db), decide: allowAll, recordAudit: (e) => host.recordAuditEvent(sink, e), host, optedIn: async () => 'health records are off', identityOf: async (c) => `urn:test:${c.username}`, usernameOf: async (id) => id });
    await expect(phr.dashboard(caller('alice'))).rejects.toBeInstanceOf(Refused);
    expect(await view(alice)).toContain("You can't see these health records.");
  });

  it('audits one event per page view, naming the view, never the content or the search words', async () => {
    await writeAll(ALL);
    audit.length = 0;
    await view(alice, { q: 'diabetes' });
    await view(alice, { section: 'allergies' });
    await view(alice, { record: 'AllergyIntolerance/allergy-1' });
    expect(audit.map((e) => e.resource)).toEqual(['dashboard', 'dashboard:allergies', 'AllergyIntolerance/allergy-1']);
    expect(audit.every((e) => e.result === 'allow')).toBe(true);
    const text = JSON.stringify(audit);
    for (const word of ['diabetes', 'Penicillin', 'Hives']) expect(text).not.toContain(word);
  });

  it('reads sections through an owner-first index, never a scan of every record', async () => {
    await writeAll(ALL);
    prepared.length = 0;
    await phr.dashboard(caller('alice'));
    await phr.section(caller('alice'), 'concerns', 2);
    const sectionSql = [...new Set(prepared.filter((s) => /\bsection\b/.test(s) && /FROM phr_resources/.test(s)))];
    expect(sectionSql.length).toBe(2);
    for (const sql of sectionSql) {
      const params = sql.includes('LIMIT') ? ['urn:test:alice', 'concerns', 5, 0] : ['urn:test:alice'];
      const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]).map((r) => r.detail).join('\n');
      expect(plan).toContain('phr_resources_owner_section');
      expect(plan).toMatch(/^SEARCH phr_resources /);
      expect(plan).not.toMatch(/\bSCAN\b|TEMP B-TREE/);
    }
  });
});

describe('placing records already stored (migration and refill)', () => {
  it('fills the section of rows stored before the column existed', () => {
    const before = PHR_MIGRATIONS.slice(0, -1);
    const last = PHR_MIGRATIONS[PHR_MIGRATIONS.length - 1]!;
    expect(last.id).toBe('20261211000000');
    const db = openAddonTestDatabase<Db & { close(): void; exec(sql: string): void }>('phr', { migrations: before, ledgerTable: PHR_LEDGER_TABLE }, { slug: 'phr', defaults });
    try {
      const insert = db.prepare("INSERT INTO phr_resources (owner, resource_type, id, source_id, version_id, last_updated, deleted, content) VALUES ('urn:test:alice', ?, ?, 'synthetic', '1', '2026-01-01T00:00:00Z', 0, ?)");
      for (const r of [allergy, fmhPersonal, lab, { resourceType: 'Provenance', id: 'prov-1' }]) insert.run(r.resourceType, r.id, JSON.stringify(r));
      last.up(db as never);
      const rows = db.prepare('SELECT id, section, section_rank, section_date, section_version FROM phr_resources ORDER BY id').all() as Record<string, unknown>[];
      expect(rows).toEqual([
        { id: 'allergy-1', section: 'allergies', section_rank: 2, section_date: '2001-07-01', section_version: PHR_SECTION_VERSION },
        { id: 'fmh-personal-1', section: 'other', section_rank: 2, section_date: '2020-01-01', section_version: PHR_SECTION_VERSION },
        { id: 'obs-1', section: 'other', section_rank: 2, section_date: '2024-03-02', section_version: PHR_SECTION_VERSION },
        { id: 'prov-1', section: null, section_rank: 2, section_date: '', section_version: PHR_SECTION_VERSION }
      ]);
    } finally {
      db.close();
    }
  });

  it('places again, at start, rows placed by an older version', async () => {
    const db = openAddonTestDatabase<Db & { close(): void }>('phr', { migrations: PHR_MIGRATIONS, ledgerTable: PHR_LEDGER_TABLE }, { slug: 'phr', defaults });
    try {
      const store = new PhrRecordStore(db);
      store.forOwner('urn:test:alice').put(flu, 'synthetic');
      store.forOwner('urn:test:bob').put(allergy, 'synthetic');
      db.prepare("UPDATE phr_resources SET section = 'other', section_version = 0").run();
      expect(store.refillSections(1)).toBe(2);
      expect(store.refillSections()).toBe(0);
      expect(store.forOwner('urn:test:alice').countsBySection()).toEqual([{ section: 'immunizations', count: 1 }]);
      expect(store.forOwner('urn:test:bob').countsBySection()).toEqual([{ section: 'allergies', count: 1 }]);
    } finally {
      db.close();
    }
  });
});

/** The detail view's labelled lines, as "Label: value". */
const fieldText = (html: string): string[] =>
  [...html.matchAll(/<dt class="col-sm-3">([\s\S]*?)<\/dt><dd class="col-sm-9">([\s\S]*?)<\/dd>/g)].map((m) => `${unescape(m[1]!)}: ${unescape(m[2]!)}`);

describe('review of PR #1169: explicit negatives keep their meaning (row text and expanded details)', () => {
  let db: Db & { close(): void };
  let phr: PhrManager;
  const alice = { username: 'alice', isAuthenticated: true, roles: ['reader'] };
  const on = healthRecordsOnFor(() => ({ enabledAddonsFor: async () => ['phr'] }));
  const detail = (ref: string) =>
    createPhrRecordsPlugin(() => phr, on).execute!({ pageName: 'My Health Records', linkGraph: {}, formatters, userContext: alice, query: { record: ref } } as never, {}) as Promise<string>;

  beforeEach(async () => {
    db = openAddonTestDatabase<Db & { close(): void }>('phr', { migrations: PHR_MIGRATIONS, ledgerTable: PHR_LEDGER_TABLE }, { slug: 'phr', defaults });
    const host = buildAddonHost('phr', defaults);
    const sink = { logAuditEvent: async () => 'id', flushAuditQueue: async () => {} };
    phr = new PhrManager({
      store: new PhrRecordStore(db), decide: allowAll, recordAudit: (e) => host.recordAuditEvent(sink, e), host,
      optedIn: async () => null, identityOf: async (c) => `urn:test:${c.username}`, usernameOf: async (id) => id.replace('urn:test:', '')
    });
  });
  afterEach(() => db.close());

  const write = async (records: Record<string, unknown>[]) => {
    for (const r of records) await phr.write(caller('alice'), r, 'synthetic');
  };

  it('tells a MedicationRequest with doNotPerform: true apart from one with doNotPerform: false', async () => {
    const base = { resourceType: 'MedicationRequest', status: 'active', intent: 'order', medicationCodeableConcept: { text: 'Example sleeping tablet' }, authoredOn: '2025-01-02', requester: { display: 'Dr. Example' } };
    const negative = { ...base, id: 'mr-do-not', doNotPerform: true };
    const positive = { ...base, id: 'mr-do', doNotPerform: false };
    expect(rowWords(negative).detail).toBe('do not take (requested not to be given), active, requested 2025-01-02');
    expect(rowWords(positive).detail).toBe('active, prescribed 2025-01-02');
    expect(rowWords(negative).detail).not.toBe(rowWords(positive).detail);
    const negFields = detailFields(negative).map((f) => `${f.label}: ${f.value}`);
    expect(negFields).toContain('What it says: Do not take: the request asks for this medication not to be given');
    expect(negFields).toContain('Requested: 2025-01-02');
    expect(negFields).toContain('Requested by: Dr. Example');
    expect(negFields.join(' | ')).not.toMatch(/Prescribed/);
    const posFields = detailFields(positive).map((f) => `${f.label}: ${f.value}`);
    expect(posFields).toContain('Prescribed: 2025-01-02');
    expect(posFields.join(' | ')).not.toMatch(/Do not take/);

    // And on the rendered pages.
    await write([negative, positive]);
    const negPage = await detail('MedicationRequest/mr-do-not');
    expect(visibleText(negPage)).toContain('do not take (requested not to be given)');
    expect(fieldText(negPage)).toContain('Requested: 2025-01-02');
    expect(fieldText(negPage).join(' | ')).not.toMatch(/Prescribed/);
    const posPage = await detail('MedicationRequest/mr-do');
    expect(fieldText(posPage)).toContain('Prescribed: 2025-01-02');
    expect(visibleText(posPage)).not.toContain('do not take');
  });

  it('never says "given" or "Taken from" for a MedicationAdministration with status not-done', async () => {
    const notDone = { resourceType: 'MedicationAdministration', id: 'ma-not-done', status: 'not-done', statusReason: [{ text: 'Patient refused' }], medicationCodeableConcept: { text: 'Example injection' }, effectiveDateTime: '2024-05-06T09:00:00Z' };
    const done = { ...notDone, id: 'ma-done', status: 'completed', statusReason: undefined };
    expect(rowWords(notDone).detail).toBe('not done, date 2024-05-06');
    expect(rowWords(notDone).detail).not.toMatch(/given/);
    expect(rowWords(done).detail).toBe('completed, given 2024-05-06');
    const fields = detailFields(notDone).map((f) => `${f.label}: ${f.value}`);
    expect(fields).toContain('Status: not done');
    expect(fields).toContain('Date: 2024-05-06T09:00:00Z');
    expect(fields).toContain('Why not given: Patient refused');
    expect(fields.join(' | ')).not.toMatch(/Taken (from|until)/);
    expect(detailFields(done).map((f) => f.label)).toContain('Taken from');

    await write([notDone, done]);
    const page = fieldText(await detail('MedicationAdministration/ma-not-done'));
    expect(page).toContain('Date: 2024-05-06T09:00:00Z');
    expect(page.join(' | ')).not.toMatch(/Taken (from|until)/);
    expect(fieldText(await detail('MedicationAdministration/ma-done'))).toContain('Taken from: 2024-05-06T09:00:00Z');
  });

  it('never pairs "Not given" with "Given on" for an Immunization that is not-done or notGiven', async () => {
    const notDone = { resourceType: 'Immunization', id: 'imm-not-done', status: 'not-done', vaccineCode: { text: 'Example shingles vaccine' }, occurrenceDateTime: '2022-11-01', statusReason: { text: 'Patient declined' } };
    const notGivenFlag = { resourceType: 'Immunization', id: 'imm-not-given', status: 'completed', notGiven: true, vaccineCode: { text: 'Example flu vaccine' }, occurrenceDateTime: '2021-10-01' };
    for (const r of [notDone, notGivenFlag]) {
      const fields = detailFields(r).map((f) => `${f.label}: ${f.value}`);
      expect(fields).toContain('Status: Not given');
      expect(fields.some((f) => f.startsWith('Date: '))).toBe(true);
      expect(fields.join(' | ')).not.toContain('Given on');
      expect(rowWords(r).detail).toMatch(/^not given, date \d{4}-\d{2}-\d{2}$/);
    }
    expect(detailFields(flu).map((f) => f.label)).toContain('Given on');

    await write([notDone, notGivenFlag, flu]);
    for (const id of ['imm-not-done', 'imm-not-given']) {
      const page = fieldText(await detail(`Immunization/${id}`));
      expect(page).toContain('Status: Not given');
      expect(page.join(' | ')).not.toContain('Given on');
    }
    expect(fieldText(await detail('Immunization/imm-1'))).toContain('Given on: 2023-10-05');
  });

  it('keeps "No known food allergies" as the record words it, never broadened to "No known allergies"', async () => {
    const food = { resourceType: 'AllergyIntolerance', id: 'nka-food', code: { text: 'No known food allergies' }, category: ['food'], recordedDate: '2023-02-10' };
    const fields = detailFields(food).map((f) => `${f.label}: ${f.value}`);
    expect(fields).toContain('What it says: No known food allergies (a statement, not an allergy)');
    expect(fields).toContain('Category: food');
    expect(rowWords(food).title).toBe('No known food allergies');
    expect(detailFields(noKnown).map((f) => `${f.label}: ${f.value}`)).toContain('What it says: No known allergy (a statement, not an allergy)');

    await write([food]);
    const page = await detail('AllergyIntolerance/nka-food');
    expect(fieldText(page)).toContain('What it says: No known food allergies (a statement, not an allergy)');
    expect(fieldText(page)).not.toContain('What it says: No known allergies (a statement, not an allergy)');
  });

  it('never links an attachment id made only of dots', () => {
    const doc = (url: string) => ({ resourceType: 'DocumentReference', id: 'd', content: [{ attachment: { url } }] });
    for (const url of ['/attachments/.', '/attachments/..', '/attachments/...', '/attachments/%2e%2e', '/attachments/.%2E']) expect(uploadedFileUrl(doc(url))).toBeUndefined();
    for (const url of ['/attachments/att-0123abcd', '/attachments/a..b', '/attachments/.hidden']) expect(uploadedFileUrl(doc(url))).toBe(url);
  });
});

describe('review of PR #1169: refillSections and a corrupt row', () => {
  it('logs the bad row and places the rest, and does not pick the bad row again', () => {
    const db = openAddonTestDatabase<Db & { close(): void }>('phr', { migrations: PHR_MIGRATIONS, ledgerTable: PHR_LEDGER_TABLE }, { slug: 'phr', defaults });
    try {
      const store = new PhrRecordStore(db);
      const h = store.forOwner('urn:test:alice');
      h.put(flu, 'synthetic');
      h.put(allergy, 'synthetic');
      h.put(medRequest, 'synthetic');
      db.prepare("UPDATE phr_resources SET section = 'other', section_version = 0").run();
      db.prepare("UPDATE phr_resources SET content = '{not json' WHERE id = 'allergy-1'").run();
      const logged: string[] = [];
      expect(store.refillSections(1, (m) => logged.push(m))).toBe(3);
      expect(store.refillSections(1, (m) => logged.push(m))).toBe(0);
      expect(logged).toHaveLength(1);
      expect(logged[0]).toContain('AllergyIntolerance');
      expect(logged[0]).not.toContain('not json');
      const counts = Object.fromEntries(h.countsBySection().map((c) => [c.section, c.count]));
      expect(counts).toEqual({ immunizations: 1, medications: 1 });
      expect((db.prepare("SELECT section, section_version FROM phr_resources WHERE id = 'allergy-1'").get() as Record<string, unknown>)).toEqual({ section: null, section_version: PHR_SECTION_VERSION });
    } finally {
      db.close();
    }
  });
});
