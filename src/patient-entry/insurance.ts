/**
 * Insurance the PATIENT reports, as a Coverage (yourphr#1270).
 *
 * beneficiary is the person. subscriber is the policy holder, who may be someone else, so it is only
 * the name the person gave and never the reporter. FHIR R4 Coverage has no field for who reported
 * it, so the shared patient-reported tag and source carry that. The insurer stays in the person's
 * own words as the payor. Coverage has no note field; review reasons are kept as extensions on the
 * record, as for a visit.
 */
import type { Coverage, Element, Extension, Reference } from '@medplum/fhirtypes';
import { type BuiltRecord, type PatientEntryContext, type PatientEntryRequest, PatientEntryError, isFhirDate, stamp } from './shared.js';
import { VISIT_ORIGINAL_DATE, VISIT_REVIEW_REASON } from './visit.js';

const STATUS = new Map<string, Coverage['status']>([
  ['active', 'active'],
  ['cancelled', 'cancelled'],
  ['canceled', 'cancelled'],
]);

function text(value: unknown, message: string): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new PatientEntryError(message);
  return value.trim();
}

const unknown = (): Element => ({
  extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: 'unknown' }],
});

export function buildPatientInsurance(req: PatientEntryRequest, _now = new Date(), context: PatientEntryContext = { subject: '' }): BuiltRecord {
  const name = text(req.name ?? req.vital, 'Enter the name of the insurance company or plan as text.');
  if (name === '') throw new PatientEntryError('Enter the name of the insurance company or plan to save this record.');
  const status = text(req.status, 'Enter the status of the insurance as text.');
  const memberId = text(req.member_id, 'Enter the member ID as text.');
  const holder = text(req.policy_holder, 'Enter the name of the policy holder as text.');
  const date = text(req.effective_date_time, 'Enter the date the insurance started as text.');

  const review: string[] = [
    '"' + name + '" is stored exactly as you wrote it — nothing has matched it to a known insurance company yet',
  ];

  const coverage = {
    resourceType: 'Coverage',
    beneficiary: context.subject !== '' ? { reference: context.subject } : unknown() as Reference,
    payor: [{ display: name }],
  } as Coverage & { _status?: Element };
  if (memberId !== '') coverage.subscriberId = memberId;
  if (holder !== '') coverage.subscriber = { display: holder };

  const stated = STATUS.get(status.toLowerCase());
  if (stated) {
    coverage.status = stated;
  } else {
    coverage._status = unknown();
    const choices = 'Enter whether this insurance is active or cancelled.';
    review.push(status !== '' ? 'The status "' + status + '" was kept as written. ' + choices : choices);
  }

  const extensions: Extension[] = [];
  if (date !== '') {
    if (isFhirDate(date)) coverage.period = { start: date };
    else {
      review.push('the date "' + date + '" could not be read, so this record has no date yet');
      extensions.push({ url: VISIT_ORIGINAL_DATE, valueString: date });
    }
  }

  stamp(coverage, review);
  delete (coverage as Coverage & { note?: unknown }).note;
  if (review.length || extensions.length) {
    coverage.extension = [
      ...review.map((reason) => ({ url: VISIT_REVIEW_REASON, valueString: reason })),
      ...extensions,
    ];
  }
  return { resource: coverage, sortTitle: name, review };
}

