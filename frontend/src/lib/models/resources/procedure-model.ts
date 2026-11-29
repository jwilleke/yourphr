import {fhirVersions, ResourceType} from '../constants';
import * as _ from "lodash";
import {CodableConceptModel, hasValue} from '../datatypes/codable-concept-model';
import {ReferenceModel} from '../datatypes/reference-model';
import {CodingModel} from '../datatypes/coding-model';
import {FastenDisplayModel} from '../fasten/fasten-display-model';
import {FastenOptions} from '../fasten/fasten-options';
import {identifierAssigners} from '../../utils/identifier-assigners';

// Procedure.status in plain words (R4 + STU3/DSTU2 codes). Wording only; never a different meaning.
const PROCEDURE_STATUS_LABELS: Record<string, string> = {
  'preparation': 'Preparing',
  'in-progress': 'In progress',
  'not-done': 'Not done',
  'on-hold': 'On hold',
  'stopped': 'Stopped',
  'completed': 'Completed',
  'entered-in-error': 'Entered in error',
  'unknown': 'Unknown',
  'aborted': 'Stopped',          // DSTU2/STU3
  'suspended': 'On hold',        // STU3
};

// Veradigm/FollowMyHealth states its OWN status for a procedure ("Resolved", …) in an extension whose
// valueCoding is from its ProcedureStatusType code system, alongside a FHIR status it sends as
// "unknown". It is a separate fact from the FHIR status, so it is kept separate — never substituted.
function isSourceProcedureStatus(ext: any): boolean {
  const system = (ext?.valueCoding?.system || '').toString();
  const url = (ext?.url || '').toString();
  return /\/ProcedureStatusType\//.test(system) || /\/ProcedureExtension(\?|$)/.test(url);
}

export class ProcedureModel extends FastenDisplayModel {
  code: CodableConceptModel| undefined
  display: string|undefined;
  status: string|undefined;
  subject: ReferenceModel|undefined;  // US Core MS: subject (Patient)
  has_performed_datetime: boolean|undefined;
  performed_datetime: string|undefined;
  performed_period_start: string|undefined;
  performed_period_end: string|undefined;
  has_performed_period: boolean|undefined;
  has_coding: boolean|undefined;
  coding: CodingModel[]|undefined;
  category: string|undefined;
  location_reference: string|undefined;
  has_performer_data: boolean|undefined;
  performer: string|any[]|undefined;
  has_reason_code: boolean|undefined;
  reason_code: CodableConceptModel[]|undefined;  // reasonCode is an array of CodeableConcept
  has_note: boolean|undefined;
  note: string|any[]|undefined;
  outcome: string|undefined;
  focal_device: ReferenceModel|undefined;
  status_label: string|undefined;              // status in plain words ("unknown" → "Unknown")
  source_status: string|undefined;             // the source's own status, e.g. FollowMyHealth "Resolved"
  identifier_assigners: string[]|undefined;    // identifier[].assigner.display, e.g. ["FollowMyHealth"]
  encounter: ReferenceModel|undefined;         // the visit this was part of (Procedure.encounter / context)
  note_texts: string[]|undefined;
  recorder: ReferenceModel|undefined;          // who entered it into the record (R4 recorder)
  asserter: ReferenceModel|undefined;          // who reported it (R4 asserter)              // note[].text, wording preserved
  performers: {role?: string, reference?: string, display?: string}[]|undefined; // performer[] → who + function

  constructor(fhirResource: any, fhirVersion?: fhirVersions, fastenOptions?: FastenOptions) {
    super(fastenOptions)
    this.source_resource_type = ResourceType.Procedure

    this.display =
      _.get(fhirResource, 'code.coding[0].display') ||
      _.get(fhirResource, 'code.text');
    this.status = _.get(fhirResource, 'status', '');
    this.subject = _.get(fhirResource, 'subject');
    this.has_performed_datetime = _.has(fhirResource, 'performedDateTime');
    this.performed_datetime = _.get(fhirResource, 'performedDateTime');
    this.performed_period_start = _.get(fhirResource, 'performedPeriod.start');
    this.performed_period_end = _.get(fhirResource, 'performedPeriod.end');
    this.has_performed_period = !!(this.performed_period_start || this.performed_period_end);
    this.has_coding = _.has(fhirResource, 'code.coding');
    this.coding = _.get(fhirResource, 'code.coding', []);
    this.code = _.get(fhirResource, 'code');
    this.category = _.get(fhirResource, 'category.coding[0]');
    this.location_reference = _.get(fhirResource, 'location');
    this.has_performer_data = _.has(fhirResource, 'performer.0.actor.display');
    this.performer = _.get(fhirResource, 'performer', []);
    this.has_reason_code = _.has(fhirResource, 'reasonCode');
    this.reason_code = _.get(fhirResource, 'reasonCode', []);
    this.has_note = _.has(fhirResource, 'note');
    this.note = _.get(fhirResource, 'note', []);
    this.outcome = _.get(fhirResource, 'outcome');
    this.focal_device = _.get(fhirResource, 'focalDevice.0.manipulated');

    this.status_label = this.status ? (PROCEDURE_STATUS_LABELS[this.status] || this.status) : undefined;
    const sourceStatus = (_.get(fhirResource, 'extension') || []).find(isSourceProcedureStatus);
    this.source_status = (sourceStatus?.valueCoding?.display || sourceStatus?.valueCoding?.code || '').toString().trim() || undefined;
    this.identifier_assigners = identifierAssigners(fhirResource);
    // R4 `encounter`; STU3 `context` (an Encounter or EpisodeOfCare); DSTU2 `encounter`.
    this.encounter = _.get(fhirResource, 'encounter') || _.get(fhirResource, 'context');
    // FollowMyHealth's provenance chain runs through recorder/asserter → a named Practitioner (or the
    // Patient, i.e. self-reported) — docs/EHR-vendors/veradigm/followmyhealth-ehi-mapping.md.
    this.recorder = _.get(fhirResource, 'recorder');
    this.asserter = _.get(fhirResource, 'asserter');
    const notes = (_.get(fhirResource, 'note') || [])
      .map((n: any) => (typeof n?.text === 'string' ? n.text.trim() : ''))
      .filter(Boolean) as string[];
    this.note_texts = notes.length ? notes : undefined;
    // performer[].actor (R4/STU3) is who; performer[].function (R4) / role (STU3/DSTU2) is in what
    // capacity. DSTU2 calls the actor `actor` too. A performer with no actor at all is skipped.
    const performers = (_.get(fhirResource, 'performer') || [])
      .map((p: any) => {
        const actor = p?.actor || {};
        const fn = p?.function || p?.role;
        return {
          role: _.get(fn, 'text') || _.get(fn, 'coding.0.display') || undefined,
          reference: actor.reference || undefined,
          display: actor.display || undefined,
        };
      })
      .filter((p: any) => p.reference || p.display);
    this.performers = performers.length ? performers : undefined;

  }

}
