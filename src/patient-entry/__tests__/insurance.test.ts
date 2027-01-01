import type { Coverage } from '@medplum/fhirtypes';
import { describe, expect, it } from 'vitest';
import { NEEDS_REVIEW, PATIENT_ENTRY_SOURCE, PatientEntryError, PGHD_TAG, RECORD_ORIGIN, buildPatientRecord } from '../index.js';
import { VISIT_ORIGINAL_DATE, VISIT_REVIEW_REASON } from '../visit.js';

const NOW = new Date('2026-09-23T10:30:00.000Z');
const context = { subject: 'Patient/self-1' };
const reasons = (resource: Coverage): string[] =>
  (resource.extension ?? []).filter((e) => e.url === VISIT_REVIEW_REASON).map((e) => e.valueString ?? '');

describe('insurance the patient reports (yourphr#1270)', () => {
  it.each(['insurance', 'coverage', ' Insurance '])('is a Coverage whose beneficiary is the person (%s)', (kind) => {
    const { resource, review, sortTitle } = buildPatientRecord({
      kind, name: '  Synthetic Health Plan  ', status: 'Active', member_id: ' SYN-0001 ', policy_holder: 'Synthetic Spouse',
      effective_date_time: '2026-01-01',
    }, NOW, context);
    expect(resource).toMatchObject({
      resourceType: 'Coverage',
      status: 'active',
      beneficiary: { reference: 'Patient/self-1' },
      payor: [{ display: 'Synthetic Health Plan' }],
      subscriberId: 'SYN-0001',
      subscriber: { display: 'Synthetic Spouse' },
      period: { start: '2026-01-01' },
    });
    expect(sortTitle).toBe('Synthetic Health Plan');
    expect(review).toHaveLength(1);
    expect(resource.meta).toEqual({
      source: PATIENT_ENTRY_SOURCE,
      tag: [{ ...PGHD_TAG }, { system: RECORD_ORIGIN, code: NEEDS_REVIEW, display: 'Needs review' }],
    });
    expect(resource).not.toHaveProperty('note');
    expect(reasons(resource as Coverage)).toEqual(review);
  });

  it('never takes the policy holder as the person who reported it', () => {
    const { resource } = buildPatientRecord({ kind: 'insurance', name: 'Synthetic Plan', status: 'active', policy_holder: 'Synthetic Parent' }, NOW, context);
    expect((resource as Coverage).beneficiary).toEqual({ reference: 'Patient/self-1' });
    expect((resource as Coverage).subscriber).toEqual({ display: 'Synthetic Parent' });
  });

  it.each([undefined, 'expired', 'entered-in-error'])('invents neither a status (%s) nor a member ID or date', (status) => {
    const { resource, review } = buildPatientRecord({ kind: 'insurance', vital: 'Synthetic Plan', status }, NOW, context);
    expect(resource).not.toHaveProperty('status');
    expect(resource).toMatchObject({
      _status: { extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: 'unknown' }] },
    });
    expect(resource).not.toHaveProperty('subscriberId');
    expect(resource).not.toHaveProperty('subscriber');
    expect(resource).not.toHaveProperty('period');
    expect(review).toHaveLength(2);
    if (status) expect(review.join(' ')).toContain(status);
    expect(reasons(resource as Coverage)).toEqual(review);
  });

  it.each(['cancelled', 'Canceled'])('reads the stated status %s', (status) => {
    const { resource } = buildPatientRecord({ kind: 'insurance', name: 'Synthetic Plan', status }, NOW, context);
    expect((resource as Coverage).status).toBe('cancelled');
  });

  it.each(['last spring', '2026-02-30'])('keeps a start that is not a date as written: %s', (date) => {
    const { resource, review } = buildPatientRecord({ kind: 'insurance', name: 'Synthetic Plan', status: 'active', effective_date_time: date }, NOW, context);
    expect(resource).not.toHaveProperty('period');
    expect((resource as Coverage).extension).toContainEqual({ url: VISIT_ORIGINAL_DATE, valueString: date });
    expect(review).toHaveLength(2);
  });

  it.each([
    { name: ' ' },
    { name: 3 },
    { name: 'Synthetic Plan', status: 3 },
    { name: 'Synthetic Plan', member_id: 3 },
    { name: 'Synthetic Plan', policy_holder: 3 },
    { name: 'Synthetic Plan', effective_date_time: 3 },
  ])('refuses empty insurance or a field that is not text: %j', (fields) => {
    expect(() => buildPatientRecord({ kind: 'insurance', ...fields } as never, NOW, context)).toThrow(PatientEntryError);
  });
});

