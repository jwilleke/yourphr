import type { Observation } from '@medplum/fhirtypes';
import { describe, expect, it } from 'vitest';
import { PATIENT_ENTRY_SOURCE, PatientEntryError, PGHD_TAG, RECORD_ORIGIN, buildPatientRecord } from '../index.js';
import { LAB_ENTRY_TAG } from '../lab.js';
import { symptomEntryKind } from '../symptoms.js';

const NOW = new Date('2026-09-23T10:30:00.000Z');
const context = { subject: 'Patient/self-1' };

describe('symptoms and lifestyle facts the patient reports (yourphr#1268)', () => {
  it.each([
    ['symptom', 'symptom', 'survey', 'Survey', 'Symptom'],
    ['symptoms', 'symptom', 'survey', 'Survey', 'Symptom'],
    [' Lifestyle ', 'lifestyle', 'social-history', 'Social History', 'Lifestyle fact'],
  ])('stores kind %s as a patient-reported Observation', (input, kind, category, categoryDisplay, display) => {
    const { resource, review, sortTitle } = buildPatientRecord(
      { kind: input, name: '  Synthetic entry  ', value_text: '  Sometimes, in the evening  ', effective_date_time: '2026-09-20' },
      NOW,
      context,
    );
    expect(resource).toMatchObject({
      resourceType: 'Observation',
      status: 'final',
      category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: category, display: categoryDisplay }] }],
      code: { text: 'Synthetic entry' },
      subject: { reference: 'Patient/self-1' },
      performer: [{ reference: 'Patient/self-1' }],
      effectiveDateTime: '2026-09-20',
      valueString: 'Sometimes, in the evening',
    });
    expect((resource as Observation).code).toEqual({ text: 'Synthetic entry' });
    expect(resource.meta).toEqual({
      source: PATIENT_ENTRY_SOURCE,
      tag: [
        PGHD_TAG,
        { system: RECORD_ORIGIN, code: 'needs-review', display: 'Needs review' },
        { system: LAB_ENTRY_TAG.system, code: kind, display },
      ],
    });
    expect(symptomEntryKind(resource)).toBe(kind);
    expect(review).toHaveLength(1);
    expect((resource as Observation).note).toEqual(review.map((text) => ({ text })));
    expect(sortTitle).toBe('Synthetic entry Sometimes, in the evening');
  });

  it.each(['symptom', 'lifestyle'])('keeps numeric %s values and their written units', (kind) => {
    const numeric = buildPatientRecord({ kind, vital: '  Synthetic amount ', value: 0, unit: ' glasses ', effective_date_time: '2025' }, NOW, { ...context, device: 'Device/d-1' });
    expect(numeric.resource).toMatchObject({
      code: { text: 'Synthetic amount' },
      valueQuantity: { value: 0, unit: 'glasses' },
      effectiveDateTime: '2025',
      device: { reference: 'Device/d-1' },
    });
    expect((numeric.resource as Observation).valueQuantity).toEqual({ value: 0, unit: 'glasses' });
    expect(numeric.sortTitle).toBe('Synthetic amount 0 glasses');

    const unmatched = buildPatientRecord({ kind, name: 'Synthetic amount', value_text: 'None', unit: 'glasses', effective_date_time: '2025-02' }, NOW, context);
    expect(unmatched.resource).not.toHaveProperty('valueQuantity');
    expect((unmatched.resource as Observation).note).toContainEqual({ text: 'Unit entered: glasses' });
    expect(unmatched.review.some((r) => r.includes('glasses'))).toBe(true);
  });

  it.each(['symptom', 'lifestyle'])('invents no value, unit, code or date for a %s', (kind) => {
    const { resource, review } = buildPatientRecord({ kind, name: 'glucose' }, NOW, context);
    expect((resource as Observation).code).toEqual({ text: 'glucose' });
    expect(resource).not.toHaveProperty('valueQuantity');
    expect(resource).not.toHaveProperty('valueString');
    expect(resource).not.toHaveProperty('effectiveDateTime');
    expect(review).toHaveLength(2);

    for (const date of ['last spring', '2026-02-30', '2026-13']) {
      const unreadable = buildPatientRecord({ kind, name: 'Synthetic entry', effective_date_time: date }, NOW, context);
      expect(unreadable.resource).not.toHaveProperty('effectiveDateTime');
      expect(unreadable.review.some((r) => r.includes(date))).toBe(true);
    }
  });

  it.each(['symptom', 'lifestyle'])('refuses an empty %s and conflicting or malformed values', (kind) => {
    const bad = [
      { name: '  ' },
      { name: 3 },
      { name: 'Synthetic entry', value: '3' },
      { name: 'Synthetic entry', value: Number.POSITIVE_INFINITY },
      { name: 'Synthetic entry', value_text: 3 },
      { name: 'Synthetic entry', value: 3, value_text: 'Some' },
      { name: 'Synthetic entry', value: 3, unit: 3 },
      { name: 'Synthetic entry', effective_date_time: 3 },
    ];
    for (const entry of bad) {
      expect(() => buildPatientRecord({ kind, ...entry } as never, NOW, context)).toThrow(PatientEntryError);
    }
  });
});
