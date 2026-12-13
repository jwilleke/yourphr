/**
 * How phr says what a record is, in plain words (yourphr#262: "would my mom
 * understand this"), using only what the record itself states. Nothing is
 * guessed: a record that doesn't say its name or date says "unknown"
 * (the no-guessing rule). Pure: no database, no HTML escaping (callers escape).
 */

/** FHIR's names for kinds of record, in words a patient uses. Kinds not listed fall back to FHIR's own name, split into words. */
const KIND_NAMES: Record<string, { one: string; many: string }> = {
  Observation: { one: 'lab result or measurement', many: 'lab results and measurements' },
  Condition: { one: 'condition', many: 'conditions' },
  MedicationStatement: { one: 'medication', many: 'medications' },
  MedicationRequest: { one: 'prescription', many: 'prescriptions' },
  AllergyIntolerance: { one: 'allergy', many: 'allergies' },
  Immunization: { one: 'vaccination', many: 'vaccinations' },
  Procedure: { one: 'procedure', many: 'procedures' },
  Encounter: { one: 'visit', many: 'visits' },
  DiagnosticReport: { one: 'report', many: 'reports' },
  DocumentReference: { one: 'document', many: 'documents' },
  CarePlan: { one: 'care plan', many: 'care plans' },
  Patient: { one: 'personal details record', many: 'personal details records' },
  Practitioner: { one: 'clinician', many: 'clinicians' },
  Organization: { one: 'organization', many: 'organizations' },
  Coverage: { one: 'insurance coverage', many: 'insurance coverages' },
  ExplanationOfBenefit: { one: 'insurance claim', many: 'insurance claims' }
};

export function kindName(resourceType: string, count: number): string {
  const k = KIND_NAMES[resourceType];
  if (k) return count === 1 ? k.one : k.many;
  return resourceType.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
}

type Json = Record<string, unknown>;
const asObj = (v: unknown): Json | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? v as Json : undefined);
const firstCodingDisplay = (cc: Json | undefined): string | undefined => {
  const coding = Array.isArray(cc?.coding) ? cc!.coding as Json[] : [];
  const d = coding.find((c) => typeof c.display === 'string')?.display;
  return typeof d === 'string' ? d : undefined;
};

/** The extension @medplum/ccda puts on a CodeableConcept whose C-CDA text was a pointer into the section narrative. */
export const NARRATIVE_REF_EXTENSION = 'https://medplum.com/fhir/StructureDefinition/ccda-narrative-reference';
/** A C-CDA narrative pointer such as "#med9": a '#' and an XML id, and nothing else. */
const NARRATIVE_REF = /^#[A-Za-z0-9._-]+$/;

/**
 * Is this text an unresolved C-CDA narrative pointer (a stub like "#med9"),
 * not words a person wrote? It is when the whole text is '#' and an id, or
 * when it is the value of the concept's own narrative-reference extension.
 * Text that merely contains a '#' ("Dose #2", "Batch #42") is not a stub.
 */
export function isNarrativeRefStub(text: unknown, cc?: Json): boolean {
  if (typeof text !== 'string') return false;
  const t = text.trim();
  if (t === '') return false;
  if (NARRATIVE_REF.test(t)) return true;
  const exts = Array.isArray(cc?.extension) ? cc!.extension as Json[] : [];
  return exts.some((e) => e?.url === NARRATIVE_REF_EXTENSION && typeof e.valueString === 'string' && e.valueString.trim() === t);
}

/** A CodeableConcept's words: its text unless that is a narrative pointer stub, else its first coding display. */
export function conceptWords(cc: Json | undefined): string | undefined {
  if (!cc) return undefined;
  if (typeof cc.text === 'string' && cc.text.trim() !== '' && !isNarrativeRefStub(cc.text, cc)) return cc.text.trim();
  return firstCodingDisplay(cc)?.trim() || undefined;
}

/** What the record calls itself: its code's text (never a C-CDA narrative pointer like #med9), else a coding's display, else a name or title it states. */
export function recordName(resource: Json): string | undefined {
  for (const key of ['code', 'medicationCodeableConcept', 'vaccineCode', 'type']) {
    const cc = asObj(resource[key]) ?? (Array.isArray(resource[key]) ? asObj((resource[key] as unknown[])[0]) : undefined);
    if (!cc) continue;
    const words = conceptWords(cc);
    if (words) return words;
  }
  for (const key of ['description', 'title']) {
    if (typeof resource[key] === 'string' && (resource[key] as string).trim()) return (resource[key] as string).trim();
  }
  return undefined;
}

const DATE_FIELDS = ['effectiveDateTime', 'onsetDateTime', 'occurrenceDateTime', 'performedDateTime', 'authoredOn', 'recordedDate', 'issued', 'date', 'dateAsserted'];

/** The date the record states it's about, as YYYY-MM-DD, or undefined. Never when phr stored it. */
export function recordDate(resource: Json): string | undefined {
  for (const key of DATE_FIELDS) {
    const v = resource[key];
    if (typeof v === 'string' && /^\d{4}(-\d{2}(-\d{2})?)?/.test(v)) return v.slice(0, 10);
  }
  for (const key of ['effectivePeriod', 'period', 'performedPeriod']) {
    const start = asObj(resource[key])?.start;
    if (typeof start === 'string') return start.slice(0, 10);
  }
  // A document's own stated dates, after its `date` (above): when its file was created, then the
  // period of the care it is about. Only what the record says; never when phr stored or kept it.
  if (resource.resourceType === 'DocumentReference') {
    const content = Array.isArray(resource.content) ? resource.content : [];
    for (const c of content) {
      const created = asObj(asObj(c)?.attachment)?.creation;
      if (typeof created === 'string' && /^\d{4}(-\d{2}(-\d{2})?)?/.test(created)) return created.slice(0, 10);
    }
    const started = asObj(asObj(resource.context)?.period)?.start;
    if (typeof started === 'string' && /^\d{4}(-\d{2}(-\d{2})?)?/.test(started)) return started.slice(0, 10);
  }
  return undefined;
}

/** A measured value the record states (number and unit, or text), or undefined. */
export function recordValue(resource: Json): string | undefined {
  const q = asObj(resource.valueQuantity);
  if (q && typeof q.value === 'number') return [String(q.value), typeof q.unit === 'string' ? q.unit : ''].join(' ').trim();
  if (typeof resource.valueString === 'string') return resource.valueString;
  const cc = asObj(resource.valueCodeableConcept);
  if (cc) return conceptWords(cc);
  return undefined;
}

/**
 * Kinds that aren't records in their own right, so lists and counts leave them
 * out: a user's notes (Communication), shown under the record they are about,
 * and Provenance, which says where a record came from (yourphr#784).
 */
export const NOT_RECORD_KINDS: readonly string[] = ['Communication', 'Provenance'];
export function shownAsRecord(resourceType: string): boolean {
  return !NOT_RECORD_KINDS.includes(resourceType);
}
