/**
 * A condition in the family that the PATIENT reports, as a FamilyMemberHistory (yourphr#1265).
 *
 * patient is the person. The condition and the relationship stay in the person's own words;
 * nothing is coded or inferred, and what the person did not say waits for review.
 */
import type { FamilyMemberHistory, FamilyMemberHistoryCondition } from '@medplum/fhirtypes';
import { type BuiltRecord, type PatientEntryContext, type PatientEntryRequest, PatientEntryError, effectiveDateTime, stamp, statedName } from './shared.js';

const absent = () => ({
  extension: [
    {
      url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason',
      valueCode: 'unknown',
    },
  ],
});

export function buildPatientFamilyHistory(req: PatientEntryRequest, now = new Date(), context: PatientEntryContext = { subject: '' }): BuiltRecord {
  const name = statedName(req);
  if (name === '') throw new PatientEntryError('Enter the name of the condition to save this family history.');

  const review: string[] = ['"' + name + '" is stored exactly as you wrote it — nothing has matched it to a known condition yet'];

  const stated: unknown = req.relationship;
  if (stated !== undefined && stated !== null && typeof stated !== 'string') {
    throw new PatientEntryError('Enter how the family member is related to you as text, for example mother or brother.');
  }
  const relationship = typeof stated === 'string' ? stated.trim() : '';
  if (relationship === '') review.push('Enter how the family member is related to you, for example mother or brother.');

  const condition: FamilyMemberHistoryCondition = { code: { text: name } };
  const given = (req.effective_date_time ?? '').trim();
  if (given !== '') {
    const onset = effectiveDateTime(given, now, review);
    if (onset !== '') condition.onsetPeriod = { start: onset };
    else condition.onsetString = given;
  }

  const history: FamilyMemberHistory = {
    resourceType: 'FamilyMemberHistory',
    status: relationship === '' ? 'partial' : 'completed',
    patient: context.subject !== '' ? { reference: context.subject } : absent(),
    relationship: relationship !== '' ? { text: relationship } : absent(),
    condition: [condition],
  };

  stamp(history, review);
  return {
    resource: history,
    sortTitle: relationship !== '' ? name + ' (' + relationship + ')' : name,
    review,
  };
}
