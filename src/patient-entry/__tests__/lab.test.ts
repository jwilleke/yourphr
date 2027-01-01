import type { Observation } from '@medplum/fhirtypes';
import { describe, expect, it } from 'vitest';
import { titleFor } from '../../server.js';
import { PATIENT_ENTRY_SOURCE, PatientEntryError, PGHD_TAG, RECORD_ORIGIN, buildPatientRecord } from '../index.js';
import { LAB_ENTRY_TAG } from '../lab.js';

const NOW = new Date('2026-09-23T10:30:00.000Z');
const context = { subject: 'Patient/self-1' };

describe('lab results the patient reports (yourphr#1266)', () => {
  it.each(['lab', 'labs', ' Laboratory '])('stores kind %s as a laboratory Observation reported by the person', (kind) => {
    const { resource, review, sortTitle } = buildPatientRecord(
      { kind, name: '  Synthetic cholesterol  ', value: 180, unit: ' mg/dL ', effective_date_time: '2026-09-20' },
      NOW,
      context,
    );
    expect(resource).toMatchObject({
      resourceType: 'Observation',
      status: 'final',
      category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'laboratory', display: 'Laboratory' }] }],
      code: { text: 'Synthetic cholesterol' },
      subject: { reference: 'Patient/self-1' },
      performer: [{ reference: 'Patient/self-1' }],
      effectiveDateTime: '2026-09-20',
      valueQuantity: { value: 180, unit: 'mg/dL' },
    });
    expect((resource as Observation).code.coding).toBeUndefined();
    expect((resource as Observation).valueQuantity).toEqual({ value: 180, unit: 'mg/dL' });
    expect(resource.meta).toEqual({
      source: PATIENT_ENTRY_SOURCE,
      tag: [PGHD_TAG, { system: RECORD_ORIGIN, code: 'needs-review', display: 'Needs review' }, LAB_ENTRY_TAG],
    });
    expect(review).toHaveLength(1);
    expect(sortTitle).toBe('Synthetic cholesterol 180 mg/dL');
    expect(titleFor(resource)).toBe(sortTitle);
  });

  it('keeps a result written in words, and a zero reading', () => {
    const words = buildPatientRecord({ kind: 'lab', vital: 'Synthetic culture', value_text: '  Negative  ', effective_date_time: '2026-09-20' }, NOW, context);
    expect(words.resource).toMatchObject({ code: { text: 'Synthetic culture' }, valueString: 'Negative' });
    expect(words.resource).not.toHaveProperty('valueQuantity');
    expect(titleFor(words.resource)).toBe('Synthetic culture Negative');

    const zero = buildPatientRecord({ kind: 'lab', name: 'Synthetic ratio', value: 0, effective_date_time: '2026-09-20' }, NOW, context);
    expect((zero.resource as Observation).valueQuantity).toEqual({ value: 0 });
    expect(zero.review).toHaveLength(1);
  });

  it('invents neither a result, a unit, a code nor a date', () => {
    const { resource, review } = buildPatientRecord({ kind: 'lab', name: 'glucose' }, NOW, context);
    expect(resource).not.toHaveProperty('valueQuantity');
    expect(resource).not.toHaveProperty('valueString');
    expect(resource).not.toHaveProperty('effectiveDateTime');
    expect((resource as Observation).code).toEqual({ text: 'glucose' });
    expect(review).toHaveLength(3);
    expect((resource as Observation).note).toEqual(review.map((text) => ({ text })));

    const unreadable = buildPatientRecord({ kind: 'lab', name: 'Synthetic test', value: 2, effective_date_time: 'last spring' }, NOW, context);
    expect(unreadable.resource).not.toHaveProperty('effectiveDateTime');
    expect(unreadable.review.some((r) => r.includes('last spring'))).toBe(true);
  });

  it('refuses an empty test and conflicting or malformed results', () => {
    const bad = [
      { name: '  ', value: 3 },
      { name: 3, value: 3 },
      { name: 'Synthetic test', value: '3' },
      { name: 'Synthetic test', value: Number.POSITIVE_INFINITY },
      { name: 'Synthetic test', value_text: 3 },
      { name: 'Synthetic test', value: 3, value_text: 'Negative' },
      { name: 'Synthetic test', value: 3, unit: 3 },
      { name: 'Synthetic test', value: 3, effective_date_time: 3 },
    ];
    for (const entry of bad) {
      expect(() => buildPatientRecord({ kind: 'lab', ...entry } as never, NOW, context)).toThrow(PatientEntryError);
    }
  });

  it('keeps a device the person named', () => {
    const { resource } = buildPatientRecord({ kind: 'lab', name: 'Synthetic test', value: 1, effective_date_time: '2026-09-20' }, NOW, { ...context, device: 'Device/d-1' });
    expect((resource as Observation).device).toEqual({ reference: 'Device/d-1' });
  });
});
