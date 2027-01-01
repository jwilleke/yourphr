/**
 * A visit the PATIENT reports, as an Encounter.
 *
 * FHIR R4 Encounter has no field for who reported it, so the shared patient-reported tag and source
 * carry that. The class is required: when the person did not state one it is explicitly unknown.
 * Encounter has no note field; review reasons are kept as extensions on the record.
 */
import type { Coding, Encounter, Extension } from '@medplum/fhirtypes';
import { type BuiltRecord, type PatientEntryContext, type PatientEntryRequest, PatientEntryError, stamp } from './shared.js';

export const VISIT_REVIEW_REASON = 'https://yourphr.org/fhir/StructureDefinition/patient-entry-review-reason';
export const VISIT_ORIGINAL_DATE = 'https://yourphr.org/fhir/StructureDefinition/patient-entry-original-date';

const STATUS = new Map<string, Encounter['status']>([
  ['planned', 'planned'],
  ['arrived', 'arrived'],
  ['triaged', 'triaged'],
  ['in-progress', 'in-progress'],
  ['onleave', 'onleave'],
  ['finished', 'finished'],
  ['completed', 'finished'],
  ['cancelled', 'cancelled'],
]);

const FHIR_DATE = /^\d{4}(?:-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01])(?:T(?:[01]\d|2[0-3]):[0-5]\d:(?:[0-5]\d|60)(?:\.\d+)?(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00)))?)?)?$/;

function isFhirDate(value: string): boolean {
  if (!FHIR_DATE.test(value) || value.startsWith('0000')) return false;
  if (value.length >= 10) {
    const day = value.slice(0, 10);
    const parsed = new Date(day + 'T00:00:00Z');
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== day) return false;
  }
  return true;
}

function text(value: unknown, message: string): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new PatientEntryError(message);
  return value.trim();
}

export function buildPatientVisit(req: PatientEntryRequest, _now = new Date(), context: PatientEntryContext = { subject: '' }): BuiltRecord {
  const name = text(req.name ?? req.vital, 'Enter a description of the visit as text.');
  if (name === '') throw new PatientEntryError('Enter a description of the visit to save this record.');
  const status = text(req.status, 'Enter the status of the visit as text.');
  const visitClass = text(req.encounter_class, 'Enter the kind of visit as text.');
  const performer = text(req.performer, 'Enter the name of the person you saw as text.');
  const date = text(req.effective_date_time, 'Enter the date of the visit as text.');

  const review: string[] = [
    '"' + name + '" is stored exactly as you wrote it — nothing has matched it to a known kind of visit yet',
  ];

  const cls: Coding = visitClass !== ''
    ? { display: visitClass }
    : { extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: 'unknown' }] };
  if (visitClass === '') review.push('This visit does not say what kind of visit it was, for example ambulatory, inpatient or virtual.');

  const encounter: Encounter = {
    resourceType: 'Encounter',
    status: 'unknown',
    class: cls,
    type: [{ text: name }],
  };
  if (context.subject !== '') encounter.subject = { reference: context.subject };
  if (performer !== '') encounter.participant = [{ individual: { display: performer } }];

  const stated = STATUS.get(status.toLowerCase());
  if (stated) encounter.status = stated;
  else if (status !== '') review.push('The status "' + status + '" was kept as written. Enter whether this visit was planned, is in progress, finished, or was cancelled.');
  else review.push('Enter whether this visit was planned, is in progress, finished, or was cancelled.');

  const extensions: Extension[] = [];
  if (date === '') {
    review.push('This record has no date. Enter the date of the visit.');
  } else if (isFhirDate(date)) {
    encounter.period = { start: date };
  } else {
    review.push('the date "' + date + '" could not be read, so this record has no date yet');
    extensions.push({ url: VISIT_ORIGINAL_DATE, valueString: date });
  }

  stamp(encounter, review);
  if (review.length) {
    delete (encounter as Encounter & { note?: unknown }).note;
    encounter.extension = [
      ...review.map((reason) => ({ url: VISIT_REVIEW_REASON, valueString: reason })),
      ...extensions,
    ];
  }
  return { resource: encounter, sortTitle: name, review };
}
