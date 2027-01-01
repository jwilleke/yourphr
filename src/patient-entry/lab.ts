/**
 * A lab result the PATIENT reports, as an Observation (yourphr#1266).
 *
 * subject and performer are the person. The test, the result and the unit are kept as written;
 * no coding, unit or date is inferred.
 */
import type { Observation, Quantity, Resource } from '@medplum/fhirtypes';
import { type BuiltRecord, type PatientEntryContext, type PatientEntryRequest, PatientEntryError, effectiveDateTime, stamp, statedName } from './shared.js';

export const LAB_KINDS = ['lab', 'labs', 'laboratory'];

/**
 * Home glucose readings are vital entries that also carry the laboratory category. This tag tells
 * a correction which builder wrote the record, so an edit keeps the kind the person entered.
 */
export const LAB_ENTRY_TAG = {
  system: 'https://yourphr.org/fhir/CodeSystem/patient-entry-kind',
  code: 'lab',
  display: 'Lab result',
} as const;

export function isLabEntry(resource: Resource | { meta?: Resource['meta'] }): boolean {
  return (resource.meta?.tag ?? []).some((t) => t.system === LAB_ENTRY_TAG.system && t.code === LAB_ENTRY_TAG.code);
}

export function buildPatientLab(req: PatientEntryRequest, now = new Date(), context: PatientEntryContext = { subject: '' }): BuiltRecord {
  const named: unknown = req.name ?? req.vital;
  if (named !== undefined && named !== null && typeof named !== 'string') {
    throw new PatientEntryError('Enter the name of the lab test as text.');
  }
  const name = named == null ? '' : statedName({ name: named as string });
  if (name === '') throw new PatientEntryError('Enter the name of the lab test to save this record.');

  const value: unknown = req.value;
  if (value !== undefined && value !== null && (typeof value !== 'number' || !Number.isFinite(value))) {
    throw new PatientEntryError('Enter a numeric lab result as a number, or enter the result in words.');
  }
  const text: unknown = req.value_text;
  if (text !== undefined && text !== null && typeof text !== 'string') {
    throw new PatientEntryError('Enter the lab result as text.');
  }
  const words = typeof text === 'string' ? text.trim() : '';
  if (typeof value === 'number' && words !== '') {
    throw new PatientEntryError('Enter one lab result, either as a number or in words.');
  }
  const givenUnit: unknown = req.unit;
  if (givenUnit !== undefined && givenUnit !== null && typeof givenUnit !== 'string') {
    throw new PatientEntryError('Enter the unit of the lab result as text.');
  }
  const unit = typeof givenUnit === 'string' ? givenUnit.trim() : '';
  const givenDate: unknown = req.effective_date_time;
  if (givenDate !== undefined && givenDate !== null && typeof givenDate !== 'string') {
    throw new PatientEntryError('Enter the date of the lab test as text.');
  }

  const review: string[] = ['"' + name + '" is stored exactly as you wrote it — nothing has matched it to a known lab test yet'];
  const observation: Observation = {
    resourceType: 'Observation',
    status: 'final',
    category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'laboratory', display: 'Laboratory' }] }],
    code: { text: name },
  };
  if (context.subject !== '') {
    observation.subject = { reference: context.subject };
    observation.performer = [{ reference: context.subject }];
  }
  if ((context.device ?? '') !== '') observation.device = { reference: context.device as string };

  let title = name;
  if (typeof value === 'number') {
    // The unit is what the person wrote; it is not claimed to be a coded unit.
    const result: Quantity = { value };
    if (unit !== '') result.unit = unit;
    observation.valueQuantity = result;
    title = name + ' ' + String(value) + (unit !== '' ? ' ' + unit : '');
  } else if (words !== '') {
    observation.valueString = words;
    title = name + ' ' + words;
    if (unit !== '') review.push('Enter which lab result the unit "' + unit + '" belongs to.');
  } else {
    review.push('Enter the result of the lab test "' + name + '".');
    if (unit !== '') review.push('Enter which lab result the unit "' + unit + '" belongs to.');
  }
  if (unit !== '' && typeof value !== 'number') {
    // Keep what the person said even when it does not fit the result they gave.
    observation.note = [...(observation.note ?? []), { text: 'Unit entered: ' + unit }];
  }

  const date = typeof givenDate === 'string' ? givenDate.trim() : '';
  if (date === '') {
    review.push('This record has no date. Enter the date of the lab test.');
  } else {
    const effective = effectiveDateTime(date, now, review);
    if (effective !== '') observation.effectiveDateTime = effective;
  }

  stamp(observation, review);
  observation.meta = { ...observation.meta, tag: [...(observation.meta?.tag ?? []), { ...LAB_ENTRY_TAG }] };
  return { resource: observation, sortTitle: title, review };
}
