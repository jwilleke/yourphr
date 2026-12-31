import type { Immunization } from '@medplum/fhirtypes';
import { describe, expect, it } from 'vitest';
import { classifyImmunizations } from '../../immunizations/index.js';
import { buildPatientImmunization } from '../immunization.js';
import { PATIENT_ENTRY_SOURCE, PatientEntryError, PGHD_TAG, RECORD_ORIGIN, buildPatientRecord } from '../index.js';

const NOW = new Date('2026-09-23T10:30:00.000Z');
const context = { subject: 'Patient/self-1' };
const classify = (resource: Immunization) =>
  classifyImmunizations([{ sourceResourceType: 'Immunization', sourceResourceId: resource.id!, sourceId: 'manual', raw: resource }])[0];

describe('an immunization the patient reports (yourphr#1263)', () => {
  it('is an Immunization about the person, reported by the person', () => {
    const { resource, review, sortTitle } = buildPatientRecord(
      { kind: 'immunization', name: '  Synthetic vaccine  ', status: 'completed', effective_date_time: '2026-09-20' }, NOW, context);
    expect(resource).toMatchObject({
      resourceType: 'Immunization',
      status: 'completed',
      vaccineCode: { text: 'Synthetic vaccine' },
      patient: { reference: 'Patient/self-1' },
      occurrenceDateTime: '2026-09-20',
      recorded: '2026-09-23T10:30:00Z',
      primarySource: false,
      reportOrigin: { coding: [PGHD_TAG], text: 'Reported by the patient' },
    });
    expect((resource as Immunization).vaccineCode).toEqual({ text: 'Synthetic vaccine' });
    expect(resource.meta).toEqual({
      source: PATIENT_ENTRY_SOURCE,
      tag: [PGHD_TAG, { system: RECORD_ORIGIN, code: 'needs-review', display: 'Needs review' }],
    });
    expect(review).toHaveLength(1);
    expect(sortTitle).toBe('Synthetic vaccine');
    expect(classify(resource as Immunization)).toMatchObject({
      title: 'Synthetic vaccine', state: 'Completed', source: 'Reported', reportOrigin: 'Reported by the patient',
    });
  });

  it.each(['immunization', 'immunizations', ' Immunization '])('accepts the kind %s', (kind) => {
    expect(buildPatientRecord({ kind, vital: 'Synthetic vaccine' }, NOW, context).resource).toMatchObject({
      resourceType: 'Immunization', vaccineCode: { text: 'Synthetic vaccine' },
    });
  });

  it('keeps a vaccine the person says was not given', () => {
    const resource = buildPatientImmunization(
      { name: 'Synthetic vaccine', status: 'not-done', effective_date_time: '2026-09-20' }, NOW, context).resource as Immunization;
    expect(resource.status).toBe('not-done');
    expect(classify(resource)).toMatchObject({ state: 'NotDone' });
  });

  it.each([undefined, 'constructor', 'entered-in-error'])('invents neither a status (%s) nor a date', (status) => {
    const { resource, review } = buildPatientImmunization({ name: 'Synthetic vaccine', status }, NOW, context);
    expect(resource).not.toHaveProperty('status');
    expect(resource).not.toHaveProperty('occurrenceDateTime');
    expect(resource).toMatchObject({
      _status: { extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: 'unknown' }] },
      _occurrenceDateTime: { extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: 'unknown' }] },
    });
    for (const field of ['performer', 'doseQuantity', 'lotNumber', 'manufacturer', 'route']) expect(resource).not.toHaveProperty(field);
    expect(review).toHaveLength(3);
    expect((resource as Immunization).note).toEqual(review.map((text) => ({ text })));
    expect(classify(resource as Immunization)).toMatchObject({ state: 'Unknown' });
  });

  it('keeps a date it cannot read in the persons own words', () => {
    const { resource, review } = buildPatientImmunization(
      { name: 'Synthetic vaccine', status: 'completed', effective_date_time: 'as a child' }, NOW, context);
    expect(resource).not.toHaveProperty('occurrenceDateTime');
    expect(resource).toMatchObject({ occurrenceString: 'as a child' });
    expect(review.some((r) => r.includes('could not be read'))).toBe(true);
  });

  it('refuses an empty immunization', () => {
    expect(() => buildPatientRecord({ kind: 'immunization', name: '  ' }, NOW, context)).toThrow(PatientEntryError);
  });
});
