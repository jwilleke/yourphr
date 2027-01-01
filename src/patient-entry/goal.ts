/**
 * A goal the PATIENT reports, as a Goal (yourphr#1269).
 *
 * subject and expressedBy are the person. The goal stays in the person's own words. FHIR R4 has no
 * unknown goal status, so a status the person did not state is marked unknown and waits for review.
 * Start dates are optional; a start the person wrote that is not a date is kept as their words.
 */
import type { Element, Goal, Reference } from '@medplum/fhirtypes';
import { type BuiltRecord, type PatientEntryContext, type PatientEntryRequest, PatientEntryError, stamp } from './shared.js';

const STATUS = new Set<string>(['proposed', 'planned', 'accepted', 'active', 'on-hold', 'completed', 'cancelled', 'rejected']);
const DATE = /^\d{4}(?:-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?)?$/;

function isDate(value: string): boolean {
  if (!DATE.test(value) || value.startsWith('0000')) return false;
  if (value.length === 10) {
    const parsed = new Date(value + 'T00:00:00Z');
    return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  }
  return true;
}

function text(value: unknown, message: string): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new PatientEntryError(message);
  return value.trim();
}

const unknown = (): Element => ({
  extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: 'unknown' }],
});

export function buildPatientGoal(req: PatientEntryRequest, _now = new Date(), context: PatientEntryContext = { subject: '' }): BuiltRecord {
  const name = text(req.name ?? req.vital, 'Enter a description of the goal as text.');
  if (name === '') throw new PatientEntryError('Enter a description of the goal to save this record.');
  const status = text(req.status, 'Enter the status of the goal as text.');
  const date = text(req.effective_date_time, 'Enter the start date of the goal as text.');

  const review: string[] = [
    '"' + name + '" is stored exactly as you wrote it — nothing has matched it to a known goal yet',
  ];

  const goal = {
    resourceType: 'Goal',
    description: { text: name },
    subject: context.subject !== '' ? { reference: context.subject } : unknown() as Reference,
  } as Goal & { _lifecycleStatus?: Element };

  if (context.subject !== '') goal.expressedBy = { reference: context.subject };

  const stated = status.toLowerCase() === 'canceled' ? 'cancelled' : status.toLowerCase();
  if (STATUS.has(stated)) {
    goal.lifecycleStatus = stated as Goal['lifecycleStatus'];
  } else {
    goal._lifecycleStatus = unknown();
    const choices = 'Enter whether this goal is proposed, planned, accepted, active, on hold, completed, cancelled or rejected.';
    review.push(status !== '' ? 'The status "' + status + '" was kept as written. ' + choices : choices);
  }

  if (date !== '') {
    if (isDate(date)) goal.startDate = date;
    else {
      goal.startCodeableConcept = { text: date };
      review.push('the date "' + date + '" could not be read, so this record has no date yet');
    }
  }

  stamp(goal, review);
  return { resource: goal, sortTitle: name, review };
}
