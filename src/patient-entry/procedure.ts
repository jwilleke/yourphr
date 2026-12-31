/**
 * A procedure the PATIENT reports, as a Procedure (yourphr#1264).
 *
 * subject and asserter are the person, who also recorded it. A performer is stored only when the
 * person names one. No coding, outcome or date is inferred: what the person did not say waits for
 * review.
 */
import type { Procedure } from '@medplum/fhirtypes';
import { type BuiltRecord, type PatientEntryContext, type PatientEntryRequest, PatientEntryError, effectiveDateTime, stamp, statedName } from './shared.js';

const STATED_STATUS = new Set<Procedure['status']>([
  'preparation', 'in-progress', 'not-done', 'on-hold', 'stopped', 'completed',
]);

export function buildPatientProcedure(req: PatientEntryRequest, now = new Date(), context: PatientEntryContext = { subject: '' }): BuiltRecord {
  const name = statedName(req);
  if (name === '') throw new PatientEntryError('Enter the name of the procedure to save this record.');

  const review: string[] = [
    '"' + name + '" is stored exactly as you wrote it — nothing has matched it to a known procedure yet',
  ];

  const procedure: Procedure = {
    resourceType: 'Procedure',
    status: 'unknown',
    code: { text: name },
  } as Procedure;
  if (context.subject !== '') {
    procedure.subject = { reference: context.subject };
    procedure.asserter = { reference: context.subject };
    procedure.recorder = { reference: context.subject };
  }

  const stated = (req.status ?? '').trim().toLowerCase() as Procedure['status'];
  if (STATED_STATUS.has(stated)) procedure.status = stated;
  else review.push('Enter whether this procedure was completed, is in progress, or was not done.');

  const performer: unknown = req.performer;
  if (performer !== undefined && performer !== null) {
    if (typeof performer !== 'string') throw new PatientEntryError('Enter the name of the person who performed the procedure as text.');
    const who = performer.trim();
    if (who !== '') procedure.performer = [{ actor: { display: who } }];
  }

  const given = (req.effective_date_time ?? '').trim();
  if (given === '') {
    review.push('This record has no date. Enter the date of the procedure.');
  } else {
    const performed = effectiveDateTime(given, now, review);
    if (performed !== '') procedure.performedDateTime = performed;
    else procedure.performedString = given;
  }

  stamp(procedure, review);
  return { resource: procedure, sortTitle: name, review };
}
