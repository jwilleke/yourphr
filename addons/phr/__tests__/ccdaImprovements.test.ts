/**
 * yourphr#1170: C-CDA importer improvements.
 *
 * Audits and verifies @medplum/ccda edge cases with synthetic, PHI-free XML fixtures:
 *  1. Vitals normalization, LOINC aliases & multi-date organizers
 *  2. Non-destructive re-import & cross-patient isolation
 *  3. Non-UCUM units with nullFlavor="OTH" + <translation>
 *  4. negationInd="true", nullFlavor + narrative text, and multi-templateId
 *  5. Structured, PHI-free import diagnostics
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { buildAddonHost, openAddonTestDatabase } from '@jwilleke/ngdpbase-types/testing';
import type { ActorContext, Decision } from '@jwilleke/ngdpbase-types';
import { PHR_MIGRATIONS, PHR_LEDGER_TABLE } from '../managers/migrations.js';
import { PhrRecordStore, type Db } from '../managers/PhrRecordStore.js';
import { PhrManager } from '../managers/PhrManager.js';
import { readCcda, VITAL_LOINC_ALIASES } from '../importers/ccda.js';

const defaults = JSON.parse(readFileSync(new URL('../config/default-config.json', import.meta.url), 'utf8')) as Record<string, unknown>;
const user = (username: string): ActorContext => ({ username, roles: ['reader'], isAuthenticated: true } as unknown as ActorContext);

function wrapDoc(sectionsXml: string, opts?: { patExt?: string; docDate?: string | null }): string {
  const patExt = opts?.patExt ?? 'pat-synth-1';
  const eff = opts?.docDate === null ? '' : '<effectiveTime value="' + (opts?.docDate ?? '20260115') + '"/>';
  return '<?xml version="1.0" encoding="UTF-8"?>' +
    '<ClinicalDocument xmlns="urn:hl7-org:v3" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
    '<typeId root="2.16.840.1.113883.1.3" extension="POCD_HD000040"/>' +
    '<templateId root="2.16.840.1.113883.10.20.22.1.1" extension="2015-08-01"/>' +
    '<id root="2.16.840.1.113883.19.5" extension="doc-synth"/>' +
    '<code code="34133-9" codeSystem="2.16.840.1.113883.6.1"/>' +
    '<title>Synthetic CCD</title>' + eff +
    '<recordTarget><patientRole><id root="2.16.840.1.113883.19.5" extension="' + patExt + '"/><patient><name><given>Test</given><family>Patient</family></name></patient></patientRole></recordTarget>' +
    '<component><structuredBody>' + sectionsXml + '</structuredBody></component></ClinicalDocument>';
}

describe('C-CDA vitals normalization, LOINC aliases & multi-date organizers (yourphr#1170)', () => {
  it('adds canonical LOINC aliases while preserving raw provider codings and distinct dates', () => {
    const xml = wrapDoc(
      '<component><section><templateId root="2.16.840.1.113883.10.20.22.2.4.1" extension="2015-08-01"/><code code="8716-3" codeSystem="2.16.840.1.113883.6.1"/><title>Vital Signs</title>' +
      '<entry><organizer classCode="CLUSTER" moodCode="EVN"><templateId root="2.16.840.1.113883.10.20.22.4.26" extension="2015-08-01"/><id root="org-1"/><code code="46680005" codeSystem="2.16.840.1.113883.6.96"/><statusCode code="completed"/><effectiveTime value="20260110"/>' +
      '<component><observation classCode="OBS" moodCode="EVN"><templateId root="2.16.840.1.113883.10.20.22.4.27" extension="2014-06-09"/><id root="obs-wt"/><code code="3141-9" codeSystem="2.16.840.1.113883.6.1" displayName="Body weight Measured"/><statusCode code="completed"/><effectiveTime value="20260110"/><value xsi:type="PQ" value="72.5" unit="kg"/></observation></component>' +
      '<component><observation classCode="OBS" moodCode="EVN"><templateId root="2.16.840.1.113883.10.20.22.4.27" extension="2014-06-09"/><id root="obs-spo2"/><code code="2710-2" codeSystem="2.16.840.1.113883.6.1" displayName="Oxygen saturation"/><statusCode code="completed"/><effectiveTime value="20260112"/><value xsi:type="PQ" value="98" unit="%"/></observation></component>' +
      '<component><observation classCode="OBS" moodCode="EVN"><templateId root="2.16.840.1.113883.10.20.22.4.27" extension="2014-06-09"/><id root="obs-hc"/><code code="8287-5" codeSystem="2.16.840.1.113883.6.1" displayName="Head circumference"/><statusCode code="completed"/><effectiveTime value="20260112"/><value xsi:type="PQ" value="56" unit="cm"/></observation></component>' +
      '</organizer></entry></section></component>'
    );
    const res = readCcda(xml);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const obs = res.resources.filter((r) => r.resourceType === 'Observation' && r.valueQuantity);
    expect(obs).toHaveLength(3);
    const codesOf = (o: Record<string, unknown>) => ((o.code as { coding: Array<{ code: string }> }).coding).map((c) => c.code);
    const wt = obs.find((o) => codesOf(o).includes('3141-9'))!;
    const spo2 = obs.find((o) => codesOf(o).includes('2710-2'))!;
    const hc = obs.find((o) => codesOf(o).includes('8287-5'))!;
    // Raw provider codes kept AND canonical aliases appended.
    expect(codesOf(wt)).toEqual(['3141-9', VITAL_LOINC_ALIASES['3141-9']!.code]);
    expect(codesOf(spo2)).toEqual(['2710-2', VITAL_LOINC_ALIASES['2710-2']!.code]);
    expect(codesOf(hc)).toEqual(['8287-5', VITAL_LOINC_ALIASES['8287-5']!.code]);
    // Multi-date organizer keeps distinct observation dates.
    expect(wt.effectiveDateTime).toBe('2026-01-10');
    expect(spo2.effectiveDateTime).toBe('2026-01-12');
    expect(hc.effectiveDateTime).toBe('2026-01-12');
  });
});

describe('C-CDA non-UCUM quantities with nullFlavor="OTH" (yourphr#1170)', () => {
  it('preserves stated value and unit from <translation> without falsely claiming UCUM', () => {
    const xml = wrapDoc(
      '<component><section><templateId root="2.16.840.1.113883.10.20.22.2.4.1"/><code code="8716-3" codeSystem="2.16.840.1.113883.6.1"/><title>Vital Signs</title>' +
      '<entry><organizer classCode="CLUSTER" moodCode="EVN"><templateId root="2.16.840.1.113883.10.20.22.4.26"/><statusCode code="completed"/><effectiveTime value="20260110"/>' +
      '<component><observation classCode="OBS" moodCode="EVN"><templateId root="2.16.840.1.113883.10.20.22.4.27"/><id root="obs-oth"/><code code="29463-7" codeSystem="2.16.840.1.113883.6.1" displayName="Body weight"/><statusCode code="completed"/><effectiveTime value="20260110"/>' +
      '<value xsi:type="PQ" nullFlavor="OTH"><translation value="160" code="lbs" displayName="pounds"/></value></observation></component>' +
      '</organizer></entry></section></component>'
    );
    const res = readCcda(xml);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const obs = res.resources.find((r) => r.resourceType === 'Observation' && r.valueQuantity);
    expect(obs?.valueQuantity).toEqual({ value: 160, unit: 'lbs' });
    expect(res.diagnostics).toContainEqual({ kind: 'oth-quantity-recovered', count: 1 });
  });
});

describe('C-CDA negationInd="true", nullFlavor, and multi-templateId (yourphr#1170)', () => {
  it('keeps negated immunizations, allergies, medications, and procedures negative (never given/confirmed)', () => {
    const xml = wrapDoc(
      '<component><section><templateId root="2.16.840.1.113883.10.20.22.2.2.1" extension="2015-08-01"/><code code="11369-6" codeSystem="2.16.840.1.113883.6.1"/><title>Immunizations</title>' +
      '<entry><substanceAdministration classCode="SBADM" moodCode="EVN" negationInd="true"><templateId root="2.16.840.1.113883.10.20.22.4.52"/><templateId root="2.16.840.1.113883.10.20.22.4.52" extension="2015-08-01"/><id root="imm-neg"/><statusCode code="completed"/><effectiveTime value="20260105"/>' +
      '<consumable><manufacturedProduct classCode="MANU"><templateId root="2.16.840.1.113883.10.20.22.4.54"/><manufacturedMaterial><code code="141" codeSystem="2.16.840.1.113883.12.292" displayName="Influenza vaccine"/></manufacturedMaterial></manufacturedProduct></consumable></substanceAdministration></entry></section></component>' +
      '<component><section><templateId root="2.16.840.1.113883.10.20.22.2.6.1" extension="2015-08-01"/><code code="48765-2" codeSystem="2.16.840.1.113883.6.1"/><title>Allergies</title>' +
      '<entry><act classCode="ACT" moodCode="EVN"><templateId root="2.16.840.1.113883.10.20.22.4.30" extension="2015-08-01"/><statusCode code="active"/><entryRelationship typeCode="SUBJ"><observation classCode="OBS" moodCode="EVN" negationInd="true">' +
      '<templateId root="2.16.840.1.113883.10.20.22.4.7"/><templateId root="2.16.840.1.113883.10.20.22.4.7" extension="2014-06-09"/><id root="alg-neg"/><code code="ASSERTION" codeSystem="2.16.840.1.113883.5.4"/><statusCode code="completed"/><value xsi:type="CD" code="419199007" codeSystem="2.16.840.1.113883.6.96" displayName="Allergy to substance"/>' +
      '<participant typeCode="CSM"><participantRole classCode="MANU"><playingEntity classCode="MMAT"><code code="7980" codeSystem="2.16.840.1.113883.6.88" displayName="Penicillin"/></playingEntity></participantRole></participant></observation></entryRelationship></act></entry></section></component>' +
      '<component><section><templateId root="2.16.840.1.113883.10.20.22.2.1.1" extension="2014-06-09"/><code code="10160-0" codeSystem="2.16.840.1.113883.6.1"/><title>Medications</title>' +
      '<entry><substanceAdministration classCode="SBADM" moodCode="EVN" negationInd="true"><templateId root="2.16.840.1.113883.10.20.22.4.16"/><templateId root="2.16.840.1.113883.10.20.22.4.16" extension="2014-06-09"/><id root="med-neg"/><statusCode code="completed"/><effectiveTime value="20260105"/>' +
      '<consumable><manufacturedProduct classCode="MANU"><templateId root="2.16.840.1.113883.10.20.22.4.23"/><manufacturedMaterial><code code="197361" codeSystem="2.16.840.1.113883.6.88" displayName="Amlodipine 5 MG"/></manufacturedMaterial></manufacturedProduct></consumable></substanceAdministration></entry></section></component>' +
      '<component><section><templateId root="2.16.840.1.113883.10.20.22.2.7.1" extension="2014-06-09"/><code code="47519-4" codeSystem="2.16.840.1.113883.6.1"/><title>Procedures</title>' +
      '<entry><procedure classCode="PROC" moodCode="EVN" negationInd="true"><templateId root="2.16.840.1.113883.10.20.22.4.14"/><templateId root="2.16.840.1.113883.10.20.22.4.14" extension="2014-06-09"/><id root="proc-neg"/><code code="80146002" codeSystem="2.16.840.1.113883.6.96" displayName="Appendectomy"/><statusCode code="completed"/><effectiveTime value="20260105"/></procedure></entry></section></component>'
    );
    const res = readCcda(xml);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const imm = res.resources.find((r) => r.resourceType === 'Immunization')!;
    const alg = res.resources.find((r) => r.resourceType === 'AllergyIntolerance')!;
    const med = res.resources.find((r) => r.resourceType === 'MedicationRequest')!;
    const proc = res.resources.find((r) => r.resourceType === 'Procedure')!;
    expect(imm.status).toBe('not-done');
    expect(imm.statusReason).toBeUndefined();
    // FHIR R4 ait-1: clinicalStatus stays (the converter's "active") on a refuted allergy; it is not deleted.
    expect(((alg.clinicalStatus as { coding: Array<{ code: string }> }).coding)[0]!.code).toBe('active');
    expect(((alg.verificationStatus as { coding: Array<{ code: string }> }).coding)[0]!.code).toBe('refuted');
    expect(med.doNotPerform).toBe(true);
    expect(med.status).toBe('cancelled');
    expect(proc.status).toBe('not-done');
    expect(proc.statusReason).toBeUndefined();
    expect(res.diagnostics).toContainEqual({ kind: 'negation-preserved', resourceType: 'Immunization', count: 1 });
    expect(res.diagnostics).toContainEqual({ kind: 'negation-preserved', resourceType: 'AllergyIntolerance', count: 1 });
    expect(res.diagnostics).toContainEqual({ kind: 'negation-preserved', resourceType: 'MedicationRequest', count: 1 });
    expect(res.diagnostics).toContainEqual({ kind: 'negation-preserved', resourceType: 'Procedure', count: 1 });
  });

  it('resolves nullFlavor code with narrative reference cleanly and emits PHI-free diagnostics', () => {
    const xml = wrapDoc(
      '<component><section><templateId root="2.16.840.1.113883.10.20.22.2.1.1" extension="2014-06-09"/><code code="10160-0" codeSystem="2.16.840.1.113883.6.1"/><title>Medications</title>' +
      '<text><list><item ID="med-nf">Synthetic Vitamin D 1000 IU</item></list></text>' +
      '<entry><substanceAdministration classCode="SBADM" moodCode="EVN"><templateId root="2.16.840.1.113883.10.20.22.4.16"/><id root="med-1"/><statusCode code="active"/><effectiveTime value="20260105120000"/>' +
      '<consumable><manufacturedProduct classCode="MANU"><templateId root="2.16.840.1.113883.10.20.22.4.23"/><manufacturedMaterial><code nullFlavor="OTH"><originalText><reference value="#med-nf"/></originalText></code></manufacturedMaterial></manufacturedProduct></consumable></substanceAdministration></entry></section></component>',
      { docDate: null }
    );
    const res = readCcda(xml);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const med = res.resources.find((r) => r.resourceType === 'MedicationRequest')!;
    expect((med.medicationCodeableConcept as { text?: string })?.text).toBe('Synthetic Vitamin D 1000 IU');
    expect(res.diagnostics).toContainEqual({ kind: 'unzoned-times-truncated', count: 1 });
    expect(res.diagnostics).toContainEqual({ kind: 'undated-composition', count: 1 });
    // Diagnostics never leak clinical text or patient names.
    expect(JSON.stringify(res.diagnostics)).not.toContain('Vitamin');
    expect(JSON.stringify(res.diagnostics)).not.toContain('Patient');
  });
});

describe('C-CDA non-destructive re-import & cross-patient isolation (yourphr#1170)', () => {
  let db: Db & { close(): void };
  let phr: PhrManager;

  beforeEach(() => {
    db = openAddonTestDatabase<Db & { close(): void }>('phr', { migrations: PHR_MIGRATIONS, ledgerTable: PHR_LEDGER_TABLE }, { slug: 'phr', defaults });
    const host = buildAddonHost('phr', defaults);
    const sink = { logAuditEvent: async () => 'id', flushAuditQueue: async () => {} };
    const decide = async (): Promise<Decision> => ({ permit: true, applicable: true, reason: 'test-allow', policyIds: [] });
    phr = new PhrManager({
      store: new PhrRecordStore(db),
      decide,
      recordAudit: (e) => host.recordAuditEvent(sink, e),
      host,
      optedIn: async () => null,
      identityOf: async (c) => 'urn:test:' + c.username,
      usernameOf: async (id) => id.replace('urn:test:', '')
    });
  });

  afterEach(() => db.close());

  it('preserves earlier observations when a newer C-CDA omits them, and isolates patients', async () => {
    const obsXml = (id: string, val: string, date: string) =>
      '<component><observation classCode="OBS" moodCode="EVN"><templateId root="2.16.840.1.113883.10.20.22.4.27"/><id root="' + id + '"/><code code="29463-7" codeSystem="2.16.840.1.113883.6.1" displayName="Body weight"/><statusCode code="completed"/><effectiveTime value="' + date + '"/><value xsi:type="PQ" value="' + val + '" unit="kg"/></observation></component>';
    const vitalsDoc = (patExt: string, entries: string) => wrapDoc(
      '<component><section><templateId root="2.16.840.1.113883.10.20.22.2.4.1"/><code code="8716-3" codeSystem="2.16.840.1.113883.6.1"/><title>Vital Signs</title>' +
      '<entry><organizer classCode="CLUSTER" moodCode="EVN"><templateId root="2.16.840.1.113883.10.20.22.4.26"/><statusCode code="completed"/><effectiveTime value="20260110"/>' + entries + '</organizer></entry></section></component>',
      { patExt }
    );

    const callerA = { subject: user('alice'), ipAddress: undefined, enforceDeny: async () => { throw new Error('refused'); } };
    const callerB = { subject: user('bob'), ipAddress: undefined, enforceDeny: async () => { throw new Error('refused'); } };

    const doc1 = readCcda(vitalsDoc('pat-alice', obsXml('w-1', '70', '20260101') + obsXml('w-2', '71', '20260105')));
    const doc2 = readCcda(vitalsDoc('pat-alice', obsXml('w-2', '71', '20260105') + obsXml('w-3', '72', '20260110')));
    const docBob = readCcda(vitalsDoc('pat-bob', obsXml('w-1', '90', '20260101')));
    expect(doc1.ok && doc2.ok && docBob.ok).toBe(true);
    if (!doc1.ok || !doc2.ok || !docBob.ok) return;

    await phr.importFile(callerA, { resources: doc1.resources, skippedEntries: 0 }, 'folder');
    await phr.importFile(callerA, { resources: doc2.resources, skippedEntries: 0 }, 'folder');
    await phr.importFile(callerB, { resources: docBob.resources, skippedEntries: 0 }, 'folder');

    const aliceObs = (await phr.list(callerA, 'Observation')).filter((r) => Boolean(r.resource.valueQuantity));
    const bobObs = (await phr.list(callerB, 'Observation')).filter((r) => Boolean(r.resource.valueQuantity));
    // Alice keeps all 3 weights (w-1 was NOT wiped when doc2 omitted it).
    expect(aliceObs.map((r) => (r.resource.valueQuantity as { value: number }).value).sort((a, b) => a - b)).toEqual([70, 71, 72]);
    // Bob's record is isolated and never cross-matches Alice's.
    expect(bobObs.map((r) => (r.resource.valueQuantity as { value: number }).value)).toEqual([90]);
  });
});

describe('C-CDA negation matching: id priority and unmatched refs (yourphr#1170, review of #1201)', () => {
  const immEntry = (id: string, negated: boolean, date: string, code = '141') =>
    '<entry><substanceAdministration classCode="SBADM" moodCode="EVN"' + (negated ? ' negationInd="true"' : '') + '><templateId root="2.16.840.1.113883.10.20.22.4.52"/><templateId root="2.16.840.1.113883.10.20.22.4.52" extension="2015-08-01"/><id root="2.16.840.1.113883.19" extension="' + id + '"/><statusCode code="completed"/><effectiveTime value="' + date + '"/>' +
    '<consumable><manufacturedProduct classCode="MANU"><templateId root="2.16.840.1.113883.10.20.22.4.54"/><manufacturedMaterial><code code="' + code + '" codeSystem="2.16.840.1.113883.12.292" displayName="Influenza vaccine"/></manufacturedMaterial></manufacturedProduct></consumable></substanceAdministration></entry>';
  const procEntry = (id: string, negated: boolean, code = '80146002') =>
    '<entry><procedure classCode="PROC" moodCode="EVN"' + (negated ? ' negationInd="true"' : '') + '><templateId root="2.16.840.1.113883.10.20.22.4.14"/><templateId root="2.16.840.1.113883.10.20.22.4.14" extension="2014-06-09"/><id root="2.16.840.1.113883.19" extension="' + id + '"/><code code="' + code + '" codeSystem="2.16.840.1.113883.6.96" displayName="Appendectomy"/><statusCode code="completed"/><effectiveTime value="20260105"/></procedure></entry>';
  const medEntry = (id: string, negated: boolean, code = '197361') =>
    '<entry><substanceAdministration classCode="SBADM" moodCode="EVN"' + (negated ? ' negationInd="true"' : '') + '><templateId root="2.16.840.1.113883.10.20.22.4.16"/><templateId root="2.16.840.1.113883.10.20.22.4.16" extension="2014-06-09"/><id root="2.16.840.1.113883.19" extension="' + id + '"/><statusCode code="completed"/><effectiveTime value="20260105"/>' +
    '<consumable><manufacturedProduct classCode="MANU"><templateId root="2.16.840.1.113883.10.20.22.4.23"/><manufacturedMaterial><code code="' + code + '" codeSystem="2.16.840.1.113883.6.88" displayName="Amlodipine 5 MG"/></manufacturedMaterial></manufacturedProduct></consumable></substanceAdministration></entry>';
  const algEntry = (id: string, negated: boolean, code = '7980') =>
    '<entry><act classCode="ACT" moodCode="EVN"><templateId root="2.16.840.1.113883.10.20.22.4.30" extension="2015-08-01"/><id root="' + id + '-act"/><statusCode code="active"/><entryRelationship typeCode="SUBJ"><observation classCode="OBS" moodCode="EVN"' + (negated ? ' negationInd="true"' : '') + '>' +
    '<templateId root="2.16.840.1.113883.10.20.22.4.7"/><templateId root="2.16.840.1.113883.10.20.22.4.7" extension="2014-06-09"/><id root="' + id + '"/><code code="ASSERTION" codeSystem="2.16.840.1.113883.5.4"/><statusCode code="completed"/><value xsi:type="CD" code="419199007" codeSystem="2.16.840.1.113883.6.96" displayName="Allergy to substance"/>' +
    '<participant typeCode="CSM"><participantRole classCode="MANU"><playingEntity classCode="MMAT"><code code="' + code + '" codeSystem="2.16.840.1.113883.6.88" displayName="Penicillin"/></playingEntity></participantRole></participant></observation></entryRelationship></act></entry>';
  const section = (templateId: string, loinc: string, title: string, entries: string) =>
    '<component><section><templateId root="' + templateId + '" extension="2015-08-01"/><code code="' + loinc + '" codeSystem="2.16.840.1.113883.6.1"/><title>' + title + '</title>' + entries + '</section></component>';
  const idOf = (r: Record<string, unknown>) => ((r.identifier as Array<{ value: string }> | undefined) ?? [])[0]?.value;
  const codeOf = (r: Record<string, unknown>) => (((r.code ?? r.vaccineCode ?? r.medicationCodeableConcept) as { coding: Array<{ code: string }> }).coding)[0]!.code;
  const verifOf = (r: Record<string, unknown>) => ((r.verificationStatus as { coding: Array<{ code: string }> } | undefined)?.coding ?? [])[0]?.code;

  it('keeps a given immunization and procedure listed before a refused one of the same code, and negates the refused one', () => {
    const xml = wrapDoc(
      section('2.16.840.1.113883.10.20.22.2.2.1', '11369-6', 'Immunizations', immEntry('imm-given', false, '20250110') + immEntry('imm-refused', true, '20260105')) +
      section('2.16.840.1.113883.10.20.22.2.7.1', '47519-4', 'Procedures', procEntry('proc-given', false) + procEntry('proc-refused', true))
    );
    const res = readCcda(xml);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const imms = res.resources.filter((r) => r.resourceType === 'Immunization');
    expect(imms).toHaveLength(2);
    expect(imms.find((r) => idOf(r) === 'imm-given')?.status).toBe('completed');
    expect(imms.find((r) => idOf(r) === 'imm-refused')?.status).toBe('not-done');
    const procs = res.resources.filter((r) => r.resourceType === 'Procedure');
    expect(procs).toHaveLength(2);
    expect(procs.find((r) => idOf(r) === 'proc-given')?.status).toBe('completed');
    expect(procs.find((r) => idOf(r) === 'proc-refused')?.status).toBe('not-done');
    expect(res.diagnostics).toContainEqual({ kind: 'negation-preserved', resourceType: 'Immunization', count: 1 });
    expect(res.diagnostics).toContainEqual({ kind: 'negation-preserved', resourceType: 'Procedure', count: 1 });
    expect(((res.diagnostics ?? []) as Array<{ kind: string }>).some((d) => d.kind === 'negation-unmatched')).toBe(false);
  });

  it('keeps a given medication and allergy listed before a negated one of the same code (converter keeps no ids on these)', () => {
    const xml = wrapDoc(
      section('2.16.840.1.113883.10.20.22.2.1.1', '10160-0', 'Medications', medEntry('med-given', false) + medEntry('med-refused', true)) +
      section('2.16.840.1.113883.10.20.22.2.6.1', '48765-2', 'Allergies', algEntry('alg-given', false) + algEntry('alg-negated', true))
    );
    const res = readCcda(xml);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const meds = res.resources.filter((r) => r.resourceType === 'MedicationRequest');
    expect(meds).toHaveLength(2);
    // Document order is preserved by the converter, so the given medication comes first.
    expect(meds[0]!.doNotPerform).toBeUndefined();
    expect(meds[0]!.status).toBe('completed');
    expect(meds[1]!.doNotPerform).toBe(true);
    const algs = res.resources.filter((r) => r.resourceType === 'AllergyIntolerance');
    expect(algs).toHaveLength(2);
    expect(verifOf(algs[0]!)).toBe('confirmed');
    expect(verifOf(algs[1]!)).toBe('refuted');
    // ait-1: the given allergy keeps active + confirmed; the refuted one keeps its clinicalStatus too.
    expect(algs[0]!.clinicalStatus).toBeDefined();
    expect(algs[1]!.clinicalStatus).toBeDefined();
  });

  it('records a refuted allergy that has no clinicalStatus as inactive, satisfying FHIR R4 ait-1', async () => {
    const { applyNegations } = await import('../importers/ccdaNormalize.js');
    const allergy: Record<string, unknown> = { resourceType: 'AllergyIntolerance', code: { coding: [{ code: '7980' }] } };
    const result = applyNegations([allergy], [{ resourceType: 'AllergyIntolerance', ids: [], code: '7980' }]);
    expect(result.preserved.get('AllergyIntolerance')).toBe(1);
    expect(((allergy.clinicalStatus as { coding: Array<{ code: string }> }).coding)[0]!.code).toBe('inactive');
    expect(verifOf(allergy)).toBe('refuted');
  });

  it('never falls back to code when a negated entry has ids that match no record', async () => {
    const { applyNegations } = await import('../importers/ccdaNormalize.js');
    const given: Record<string, unknown> = { resourceType: 'Immunization', status: 'completed', identifier: [{ system: 'urn:oid:1.2.3', value: 'given' }], vaccineCode: { coding: [{ code: '141' }] } };
    const result = applyNegations([given], [{ resourceType: 'Immunization', ids: ['urn:oid:1.2.3|refused', 'refused'], code: '141' }]);
    expect(given.status).toBe('completed');
    expect(result.preserved.size).toBe(0);
    expect(result.unmatched.get('Immunization')).toBe(1);
  });

  it('reports a negated entry that matches no record as a PHI-free negation-unmatched diagnostic', () => {
    // A negated immunization nested in an organizer is collected, but the converter does not turn it into an Immunization.
    const xml = wrapDoc(
      section('2.16.840.1.113883.10.20.22.2.2.1', '11369-6', 'Immunizations',
        '<entry><organizer classCode="CLUSTER" moodCode="EVN"><templateId root="2.16.840.1.113883.10.20.22.4.52"/><statusCode code="completed"/>' +
        immEntry('imm-nested-refused', true, '20250110', '333').replace('<entry>', '<component>').replace('</entry>', '</component>') +
        '</organizer></entry>' + immEntry('imm-given', false, '20240110', '111'))
    );
    const res = readCcda(xml);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.resources.find((r) => r.resourceType === 'Immunization' && codeOf(r) === '111')?.status).toBe('completed');
    const diags = (res.diagnostics ?? []) as Array<{ kind: string; resourceType?: string; count: number }>;
    expect(diags).toContainEqual({ kind: 'negation-unmatched', resourceType: 'Immunization', count: 1 });
    expect(diags.some((d) => d.kind === 'negation-preserved' && d.resourceType === 'Immunization')).toBe(false);
    expect(JSON.stringify(res.diagnostics)).not.toContain('Synthetic');
    expect(JSON.stringify(res.diagnostics)).not.toContain('222');
  });
});
