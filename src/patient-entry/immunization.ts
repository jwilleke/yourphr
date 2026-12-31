/**
 * An immunization the PATIENT reports, as an Immunization (yourphr#1263).
 *
 * primarySource is false and reportOrigin says the person reported it. No vaccine coding, performer
 * or dose is inferred. FHIR R4 has no unknown immunization status, and the date the record was
 * written is not the date the vaccine was given: what the person did not say is marked unknown and
 * waits for review.
 */
import type { Element, Immunization } from '@medplum/fhirtypes';
import { type BuiltRecord, type PatientEntryContext, type PatientEntryRequest, PGHD_TAG, PatientEntryError, effectiveDateTime, stamp, statedName } from './shared.js';

const STATED_STATUS = new Map<string, 'completed' | 'not-done'>([
  ['completed', 'completed'],
  ['not-done', 'not-done'],
]);

const unknown = (): Element => ({
  extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: 'unknown' }],
});

export function buildPatientImmunization(req: PatientEntryRequest, now = new Date(), context: PatientEntryContext = { subject: '' }): BuiltRecord {
  const name = statedName(req);
  if (name === '') throw new PatientEntryError('there is nothing to record: name the vaccine');

  const review: string[] = [
    '"' + name + '" is stored exactly as you wrote it — nothing has matched it to a known vaccine yet',
  ];

  const immunization = {
    resourceType: 'Immunization',
    vaccineCode: { text: name },
    primarySource: false,
    reportOrigin: { coding: [{ ...PGHD_TAG }], text: 'Reported by the patient' },
    recorded: effectiveDateTime(undefined, now, review),
  } as Immunization & { _status?: Element; _occurrenceDateTime?: Element };

  if (context.subject !== '') immunization.patient = { reference: context.subject };

  const status = STATED_STATUS.get((req.status ?? '').trim().toLowerCase());
  if (status) immunization.status = status;
  else {
    immunization._status = unknown();
    review.push('you did not say whether this vaccine was given or not given');
  }

  const given = (req.effective_date_time ?? '').trim();
  if (given === '') {
    immunization._occurrenceDateTime = unknown();
    review.push('this record has no date; enter the date the vaccine was given or was to be given');
  } else {
    const occurrence = effectiveDateTime(given, now, review);
    if (occurrence !== '') immunization.occurrenceDateTime = occurrence;
    else immunization.occurrenceString = given;
  }

  stamp(immunization, review);
  return { resource: immunization, sortTitle: name, review };
}
