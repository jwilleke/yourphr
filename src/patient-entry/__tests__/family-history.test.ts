import type { FamilyMemberHistory } from '@medplum/fhirtypes';
import { describe, expect, it } from 'vitest';
import { classify } from '../../classify/index.js';
import { dateFor, titleFor } from '../../server.js';
import { PATIENT_ENTRY_SOURCE, PatientEntryError, PGHD_TAG, RECORD_ORIGIN, buildPatientRecord } from '../index.js';

const NOW = new Date('2026-09-23T10:30:00.000Z');
const context = { subject: 'Patient/self-1' };

describe('family history the patient reports (yourphr#1265)', () => {
  it.each(['family-history', 'family_history', 'FamilyMemberHistory', ' Family-History '])(
    'stores kind %s as a FamilyMemberHistory about the person',
    (kind) => {
      const { resource, review, sortTitle } = buildPatientRecord(
        {
          kind,
          name: '  Synthetic diabetes  ',
          relationship: '  My mother  ',
          effective_date_time: '2020-02-03',
        },
        NOW,
        context,
      );
      expect(resource).toMatchObject({
        resourceType: 'FamilyMemberHistory',
        status: 'completed',
        patient: { reference: 'Patient/self-1' },
        relationship: { text: 'My mother' },
        condition: [
          {
            code: { text: 'Synthetic diabetes' },
            onsetPeriod: { start: '2020-02-03' },
          },
        ],
      });
      expect(resource.meta).toEqual({
        source: PATIENT_ENTRY_SOURCE,
        tag: [
          PGHD_TAG,
          {
            system: RECORD_ORIGIN,
            code: 'needs-review',
            display: 'Needs review',
          },
        ],
      });
      expect(review).toHaveLength(1);
      expect(sortTitle).toBe('Synthetic diabetes (My mother)');
      expect(classify(resource)).toMatchObject({
        title: 'Synthetic diabetes (My mother)',
        date: '2020-02-03',
      });
      expect(titleFor(resource)).toBe('Synthetic diabetes (My mother)');
      expect(dateFor(resource)).toBe('2020-02-03');
    },
  );

  it('invents neither a relationship nor a date', () => {
    const { resource, review } = buildPatientRecord({ kind: 'family-history', vital: 'Synthetic asthma' }, NOW, context);
    const history = resource as FamilyMemberHistory;
    expect(history.status).toBe('partial');
    expect(history.relationship).toEqual({
      extension: [
        {
          url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason',
          valueCode: 'unknown',
        },
      ],
    });
    expect(history.condition).toEqual([{ code: { text: 'Synthetic asthma' } }]);
    expect(history).not.toHaveProperty('date');
    expect(review).toHaveLength(2);
    expect(history.note).toEqual(review.map((text) => ({ text })));
  });

  it('refuses an empty condition and a relationship that is not text', () => {
    expect(() => buildPatientRecord({ kind: 'family-history', name: '  ', relationship: 'mother' }, NOW, context)).toThrow(PatientEntryError);
    expect(() =>
      buildPatientRecord(
        {
          kind: 'family-history',
          name: 'Synthetic asthma',
          relationship: { text: 'mother' } as never,
        },
        NOW,
        context,
      ),
    ).toThrow(PatientEntryError);
  });
});
