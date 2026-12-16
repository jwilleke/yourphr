/**
 * yourphr#1187: a placeholder date some systems write when no date was
 * recorded (0001-01-01, .NET's DateTime.MinValue) is never shown or used as a
 * real date; the raw record keeps it exactly. Every record here is made up.
 */
import { describe, it, expect } from 'vitest';
import { PLACEHOLDER_DATE_WORDS, isPlaceholderDate, recordDate } from '../display.js';
import { conditionState, detailFields, rowWords } from '../sections.js';

const allergy = (onsetDateTime: string): Record<string, unknown> => ({
  resourceType: 'AllergyIntolerance', id: 'allergy-1',
  clinicalStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical', code: 'active' }] },
  code: { coding: [{ system: 'http://snomed.info/sct', code: '256259004', display: 'Pollen' }], text: 'Pollen' },
  onsetDateTime,
  note: [{ text: 'Seasonal allergies' }]
});

describe('placeholder dates (yourphr#1187)', () => {
  it('knows year 0001 (and 0000, after a zone shift) as a placeholder, and nothing else', () => {
    expect(isPlaceholderDate('0001-01-01T06:00:00+00:00')).toBe(true);
    expect(isPlaceholderDate('0001-01-01')).toBe(true);
    expect(isPlaceholderDate('0000-12-31T18:00:00-06:00')).toBe(true);
    expect(isPlaceholderDate('1900-01-01')).toBe(false);
    expect(isPlaceholderDate('2024-05-01')).toBe(false);
    expect(isPlaceholderDate(undefined)).toBe(false);
    // Only a whole date: a lot number or code that starts with 0001- is not one.
    expect(isPlaceholderDate('0001-ABC-77')).toBe(false);
    expect(isPlaceholderDate('0001-01-01-LOT')).toBe(false);
  });

  it('says "not stated" for a placeholder onset, and the raw record keeps it', () => {
    const r = allergy('0001-01-01T06:00:00+00:00');
    const started = detailFields(r).find((f) => f.label === 'Started');
    expect(started?.value).toBe(PLACEHOLDER_DATE_WORDS);
    expect(JSON.stringify(detailFields(r))).not.toContain('0001');
    expect(recordDate(r)).toBeUndefined();
    expect(rowWords(r).detail ?? '').not.toContain('0001');
    expect(r.onsetDateTime).toBe('0001-01-01T06:00:00+00:00');
  });

  it('leaves a non-date value that starts with 0001- as it is', () => {
    const shot = { resourceType: 'Immunization', status: 'completed', vaccineCode: { text: 'Made-up vaccine' }, occurrenceDateTime: '2020-10-01', lotNumber: '0001-ABC-77' };
    expect(detailFields(shot).find((f) => f.label === 'Lot number')?.value).toBe('0001-ABC-77');
  });

  it('keeps a real onset date as stated', () => {
    const r = allergy('2019-04-02');
    expect(detailFields(r).find((f) => f.label === 'Started')?.value).toBe('2019-04-02');
    expect(recordDate(r)).toBe('2019-04-02');
  });

  it('falls through a placeholder to the next date the record states', () => {
    expect(recordDate({ resourceType: 'Condition', onsetDateTime: '0001-01-01T00:00:00Z', recordedDate: '2021-08-09' })).toBe('2021-08-09');
  });

  it('never calls a condition resolved because of a placeholder end date', () => {
    const c = { resourceType: 'Condition', code: { text: 'Made-up condition' }, abatementDateTime: '0001-01-01T00:00:00Z' };
    expect(conditionState(c as never)).toBe('Unknown');
    expect(conditionState({ ...c, abatementDateTime: '2022-02-02' } as never)).toBe('Resolved');
  });
});
