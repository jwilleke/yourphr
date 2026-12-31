/**
 * A condition or problem the PATIENT states, as a Condition (yourphr#1262).
 *
 * `subject` and `asserter` are both the person. The condition is a problem-list item, which is how
 * the condition classifier recognizes a patient-asserted, uncoded condition as self-reported.
 * FHIR R4 has no `unknown` clinical status, so a status the person did not state is left out.
 * No severity, verification or coding is inferred.
 */
import type { Condition } from '@medplum/fhirtypes';
import { type BuiltRecord, type PatientEntryContext, type PatientEntryRequest, PatientEntryError, effectiveDateTime, stamp, statedName } from './shared.js';

/** FHIR R4 condition-clinical values. */
const STATED_STATUS = new Map([
  ['active', 'Active'],
  ['recurrence', 'Recurrence'],
  ['relapse', 'Relapse'],
  ['inactive', 'Inactive'],
  ['remission', 'Remission'],
  ['resolved', 'Resolved'],
]);

export function buildPatientCondition(req: PatientEntryRequest, now = new Date(), context: PatientEntryContext = { subject: '' }): BuiltRecord {
  const name = statedName(req);
  if (name === '') throw new PatientEntryError('there is nothing to record: name the condition or problem');

  const review: string[] = [
    `"${name}" is stored exactly as you wrote it — nothing has matched it to a known condition yet`,
  ];

  const condition: Condition = {
    resourceType: 'Condition',
    category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-category', code: 'problem-list-item', display: 'Problem List Item' }] }],
    code: { text: name },
  } as Condition;
  if (context.subject !== '') {
    condition.subject = { reference: context.subject };
    condition.asserter = { reference: context.subject };
  }

  const status = (req.status ?? '').trim().toLowerCase();
  const display = STATED_STATUS.get(status);
  if (display) {
    condition.clinicalStatus = { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-clinical', code: status, display }] };
  } else {
    review.push('you did not say whether this condition is active, inactive, in remission or resolved');
  }

  const recorded = effectiveDateTime(req.effective_date_time, now, review);
  if (recorded !== '') condition.recordedDate = recorded;

  stamp(condition, review);
  return { resource: condition, sortTitle: name, review };
}
