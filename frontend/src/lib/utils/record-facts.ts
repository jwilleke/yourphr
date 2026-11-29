import * as _ from 'lodash';
import {identifierAssigners} from './identifier-assigners';

/**
 * Facts about a record that every resource type can carry and every card shows the same way, in
 * the shared table (fhir-ui-table): who issued its identifiers, when the source first recorded it,
 * when it was last updated, its notes, and a vendor's own status. Each is read only from the field
 * that states it; absent facts are absent (never guessed). Built once per model — by
 * fhirModelFactory for every type, or by a model's own constructor.
 */
export interface RecordFacts {
  assigners?: string[]       // identifier[].assigner.display, distinct — e.g. ["FollowMyHealth"]
  first_recorded?: string    // FollowMyHealth meta.extension FirstCreatedExtension valueInstant
  last_updated?: string      // meta.lastUpdated (US Core MS, #281)
  notes?: string[]           // note[].text (Annotation), wording and line breaks preserved
  source_status?: string     // a vendor's own status, e.g. FollowMyHealth "Resolved" — never the FHIR status
}

/** FollowMyHealth's FirstCreatedExtension instant: when it first created the record. */
export function firstRecorded(fhirResource: any): string | undefined {
  const ext = (_.get(fhirResource, 'meta.extension') || [])
    .find((e: any) => /\/FirstCreatedExtension(\?|$)/.test(e?.url || '') && e?.valueInstant);
  return ext?.valueInstant;
}

/** note[].text — trimmed, empties dropped; undefined when there are none. */
export function noteTexts(fhirResource: any): string[] | undefined {
  const notes = (_.get(fhirResource, 'note') || [])
    .map((n: any) => (typeof n?.text === 'string' ? n.text.trim() : ''))
    .filter(Boolean) as string[];
  return notes.length ? notes : undefined;
}

/**
 * Veradigm/FollowMyHealth states its OWN status for a record in an extension whose valueCoding is
 * from one of its *StatusType code systems (e.g. ProcedureStatusType → "Resolved"), next to a FHIR
 * status it often sends as "unknown". A separate fact, so it is returned separately — callers show
 * it beside the FHIR status, never instead of it.
 */
export function sourceStatus(fhirResource: any): string | undefined {
  const ext = (_.get(fhirResource, 'extension') || []).find((e: any) => {
    const system = (e?.valueCoding?.system || '').toString();
    const url = (e?.url || '').toString();
    return /StatusType\//.test(system) || /\/ProcedureExtension(\?|$)/.test(url);
  });
  const value = (ext?.valueCoding?.display || ext?.valueCoding?.code || '').toString().trim();
  return value || undefined;
}

export function recordFacts(fhirResource: any): RecordFacts | undefined {
  if (!fhirResource || typeof fhirResource !== 'object') { return undefined; }
  const facts: RecordFacts = {
    assigners: identifierAssigners(fhirResource),
    first_recorded: firstRecorded(fhirResource),
    last_updated: _.get(fhirResource, 'meta.lastUpdated') || undefined,
    notes: noteTexts(fhirResource),
    source_status: sourceStatus(fhirResource),
  };
  return Object.values(facts).some((v) => v !== undefined) ? facts : undefined;
}
