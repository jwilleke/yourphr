import type { Condition } from '@medplum/fhirtypes';
import { describe, expect, it } from 'vitest';
import { classifyConditions } from '../../conditions/index.js';
import { buildPatientCondition } from '../condition.js';
import { PATIENT_ENTRY_SOURCE, PatientEntryError, PGHD_TAG, RECORD_ORIGIN, buildPatientRecord } from '../index.js';

const NOW = new Date('2026-09-23T10:30:00.000Z');
const context = { subject: 'Patient/self-1' };

describe('a condition the patient states (yourphr#1262)', () => {
  it('is a Condition about the person, asserted by the person', () => {
    const { resource, sortTitle } = buildPatientRecord(
      { kind: 'condition', name: '  Synthetic asthma  ', status: 'active', effective_date_time: '2026-09-20' }, NOW, context);
    expect(resource).toMatchObject({
      resourceType: 'Condition',
      code: { text: 'Synthetic asthma' },
      subject: { reference: 'Patient/self-1' },
      asserter: { reference: 'Patient/self-1' },
      clinicalStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-clinical', code: 'active' }] },
      recordedDate: '2026-09-20',
    });
    expect(resource.meta?.source).toBe(PATIENT_ENTRY_SOURCE);
    expect(resource.meta?.tag).toContainEqual(PGHD_TAG);
    expect(sortTitle).toBe('Synthetic asthma');
    const classified = classifyConditions([{ sourceResourceType: 'Condition', sourceResourceId: resource.id!, sourceId: 'manual', raw: resource }]);
    expect(classified[0]).toMatchObject({ selfReported: true, state: 'Active' });
  });

  it.each(['condition', 'conditions', 'problem', 'problems', ' Condition '])('accepts the kind %s', (kind) => {
    expect(buildPatientRecord({ kind, vital: 'Synthetic migraine' }, NOW, context).resource).toMatchObject({
      resourceType: 'Condition', code: { text: 'Synthetic migraine' },
    });
  });

  it.each(['active', 'recurrence', 'relapse', 'inactive', 'remission', 'resolved'])('keeps the stated status %s', (status) => {
    const condition = buildPatientCondition({ name: 'Synthetic condition', status }, NOW, context).resource as Condition;
    expect(condition.clinicalStatus?.coding?.[0]?.code).toBe(status);
  });

  it('keeps an uncoded condition for review and invents nothing', () => {
    const { resource, review } = buildPatientCondition({ name: 'Synthetic condition' }, NOW, context);
    const condition = resource as Condition;
    expect(condition.code).toEqual({ text: 'Synthetic condition' });
    expect(condition.recordedDate).toBe('2026-09-23T10:30:00Z');
    for (const field of ['clinicalStatus', 'verificationStatus', 'severity', 'onsetDateTime', 'abatementDateTime']) {
      expect(condition).not.toHaveProperty(field);
    }
    expect(condition.meta?.tag).toContainEqual({ system: RECORD_ORIGIN, code: 'needs-review', display: 'Needs review' });
    expect(review).toHaveLength(2);
    expect(condition.note).toEqual(review.map((text) => ({ text })));
    const classified = classifyConditions([{ sourceResourceType: 'Condition', sourceResourceId: resource.id!, sourceId: 'manual', raw: resource }]);
    expect(classified[0]).toMatchObject({ selfReported: true, state: 'Unknown' });
  });

  it('does not guess a status or a date that it cannot read', () => {
    const { resource, review } = buildPatientCondition(
      { name: 'Synthetic condition', status: 'constructor', effective_date_time: 'last spring' }, NOW, context);
    expect(resource).not.toHaveProperty('recordedDate');
    expect(resource).not.toHaveProperty('clinicalStatus');
    expect(review.some((r) => r.includes('could not be read'))).toBe(true);
  });

  it('refuses an empty condition', () => {
    expect(() => buildPatientRecord({ kind: 'condition', name: '  ' }, NOW, context)).toThrow(PatientEntryError);
  });
});
