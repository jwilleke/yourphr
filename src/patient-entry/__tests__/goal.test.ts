import type { Goal } from '@medplum/fhirtypes';
import { describe, expect, it } from 'vitest';
import { NEEDS_REVIEW, PATIENT_ENTRY_SOURCE, PatientEntryError, PGHD_TAG, RECORD_ORIGIN, buildPatientRecord } from '../index.js';

const NOW = new Date('2026-09-23T10:30:00.000Z');
const context = { subject: 'Patient/self-1' };

describe('a goal the patient reports (yourphr#1269)', () => {
  it.each(['goal', 'goals', ' Goal '])('is a Goal about the person and expressed by the person (%s)', (kind) => {
    const { resource, review, sortTitle } = buildPatientRecord(
      { kind, name: '  Walk every morning  ', status: 'Active', effective_date_time: '2026-09-20' }, NOW, context);
    expect(resource).toMatchObject({
      resourceType: 'Goal',
      lifecycleStatus: 'active',
      description: { text: 'Walk every morning' },
      subject: { reference: 'Patient/self-1' },
      expressedBy: { reference: 'Patient/self-1' },
    });
    expect(sortTitle).toBe('Walk every morning');
    expect(review).toHaveLength(1);
    expect(resource.meta).toEqual({
      source: PATIENT_ENTRY_SOURCE,
      tag: [{ ...PGHD_TAG }, { system: RECORD_ORIGIN, code: NEEDS_REVIEW, display: 'Needs review' }],
    });
    expect((resource as Goal).description.coding).toBeUndefined();
  });

  it.each([undefined, 'constructor', 'entered-in-error'])('invents neither a status (%s) nor a date', (status) => {
    const { resource, review } = buildPatientRecord({ kind: 'goal', vital: 'Sleep better', status }, NOW, context);
    expect(resource).not.toHaveProperty('lifecycleStatus');
    expect(resource).toMatchObject({
      _lifecycleStatus: { extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: 'unknown' }] },
    });
    expect(resource).not.toHaveProperty('startDate');
    expect(review).toHaveLength(2);
    if (status) expect(review.join(' ')).toContain(status);
    expect((resource as Goal).note).toEqual(review.map((text) => ({ text })));
  });

  it.each(['2026', '2026-09', '2024-02-29'])('keeps the stated start date %s', (date) => {
    const { resource, review } = buildPatientRecord({ kind: 'goal', name: 'Sleep better', status: 'planned', effective_date_time: date }, NOW, context);
    expect(resource).toMatchObject({ startDate: date });
    expect(review).toHaveLength(1);
  });

  it.each(['next spring', '2026-02-29', '2026-13', '2026-09-20T10:00:00Z'])('keeps a start that is not a date as written: %s', (date) => {
    const { resource, review } = buildPatientRecord({ kind: 'goal', name: 'Sleep better', status: 'planned', effective_date_time: date }, NOW, context);
    expect(resource).not.toHaveProperty('startDate');
    expect(resource).toMatchObject({ startCodeableConcept: { text: date } });
    expect(review).toHaveLength(2);
  });

  it.each([
    { name: ' ' },
    { name: 3 },
    { name: 'Sleep better', status: 3 },
    { name: 'Sleep better', effective_date_time: 3 },
  ])('refuses an empty goal or a field that is not text: %j', (fields) => {
    expect(() => buildPatientRecord({ kind: 'goal', ...fields } as never, NOW, context)).toThrow(PatientEntryError);
  });
});
