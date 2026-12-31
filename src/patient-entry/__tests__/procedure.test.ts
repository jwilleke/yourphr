import type { Procedure } from '@medplum/fhirtypes';
import { describe, expect, it } from 'vitest';
import { classify } from '../../classify/index.js';
import { buildPatientProcedure } from '../procedure.js';
import { PATIENT_ENTRY_SOURCE, PatientEntryError, PGHD_TAG, RECORD_ORIGIN, buildPatientRecord } from '../index.js';

const NOW = new Date('2026-09-23T10:30:00.000Z');
const context = { subject: 'Patient/self-1' };

describe('a procedure the patient reports (yourphr#1264)', () => {
  it('is a Procedure about the person, asserted by the person, with no performer inferred', () => {
    const { resource, review, sortTitle } = buildPatientRecord(
      { kind: 'procedure', name: '  Synthetic knee surgery  ', status: 'completed', effective_date_time: '2026-09-20' }, NOW, context);
    expect(resource).toMatchObject({
      resourceType: 'Procedure',
      status: 'completed',
      subject: { reference: 'Patient/self-1' },
      asserter: { reference: 'Patient/self-1' },
      recorder: { reference: 'Patient/self-1' },
      performedDateTime: '2026-09-20',
    });
    expect((resource as Procedure).code).toEqual({ text: 'Synthetic knee surgery' });
    expect(resource).not.toHaveProperty('performer');
    expect(resource).not.toHaveProperty('reporter');
    expect(resource.meta).toEqual({
      source: PATIENT_ENTRY_SOURCE,
      tag: [PGHD_TAG, { system: RECORD_ORIGIN, code: 'needs-review', display: 'Needs review' }],
    });
    expect(review).toHaveLength(1);
    expect(sortTitle).toBe('Synthetic knee surgery');
    expect(classify(resource)).toMatchObject({ title: 'Synthetic knee surgery', date: '2026-09-20' });
  });

  it.each(['procedure', 'procedures', ' Procedure '])('accepts the kind %s', (kind) => {
    expect(buildPatientRecord({ kind, vital: 'Synthetic surgery' }, NOW, context).resource).toMatchObject({
      resourceType: 'Procedure', code: { text: 'Synthetic surgery' },
    });
  });

  it('stores the performer the person names', () => {
    const resource = buildPatientProcedure(
      { name: 'Synthetic surgery', status: 'completed', performer: '  Dr. Synthetic  ', effective_date_time: '2026-09-20' }, NOW, context).resource as Procedure;
    expect(resource.performer).toEqual([{ actor: { display: 'Dr. Synthetic' } }]);
    expect(resource.asserter).toEqual({ reference: 'Patient/self-1' });
  });

  it('stores no performer for an empty name', () => {
    expect(buildPatientProcedure({ name: 'Synthetic surgery', performer: '  ' }, NOW, context).resource).not.toHaveProperty('performer');
  });

  it.each([undefined, 'constructor', 'entered-in-error'])('invents neither a status (%s) nor a date', (status) => {
    const { resource, review } = buildPatientProcedure({ name: 'Synthetic surgery', status }, NOW, context);
    expect(resource).toMatchObject({ status: 'unknown' });
    expect(resource).not.toHaveProperty('performedDateTime');
    expect(resource).not.toHaveProperty('performedString');
    expect(resource).not.toHaveProperty('performer');
    expect(review).toHaveLength(3);
    expect((resource as Procedure).note).toEqual(review.map((text) => ({ text })));
  });

  it('keeps a date it cannot read in the persons own words', () => {
    const { resource, review } = buildPatientProcedure(
      { name: 'Synthetic surgery', status: 'completed', effective_date_time: 'as a child' }, NOW, context);
    expect(resource).not.toHaveProperty('performedDateTime');
    expect(resource).toMatchObject({ performedString: 'as a child' });
    expect(review.some((r) => r.includes('could not be read'))).toBe(true);
  });

  it('refuses an empty procedure and a performer that is not a name', () => {
    expect(() => buildPatientRecord({ kind: 'procedure', name: '  ' }, NOW, context)).toThrow(PatientEntryError);
    expect(() => buildPatientRecord({ kind: 'procedure', name: 'Synthetic surgery', performer: 3 as never }, NOW, context)).toThrow(PatientEntryError);
  });
});
