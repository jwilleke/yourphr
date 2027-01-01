/**
 * The health dashboard's sections (yourphr#1095, slice 1 of the design in
 * docs/design/phr-health-dashboard.md): which section each record goes in,
 * and the plain words its row says. Pure: no database, no HTML escaping
 * (callers escape).
 *
 * - Sections follow the patient's questions ("what am I taking?"), in the
 *   live dashboard's order. Vital signs get their own section (Jim,
 *   2026-12-11, yourphr#1093 Q2); it is built in a later slice.
 * - Slice 1 builds Medical Concerns, Medications, Allergies and
 *   Immunizations. Every other record goes to "Everything else", so nothing
 *   provided is hidden (requirement 9).
 * - FollowMyHealth's "Health Conditions" and "Personal Health Conditions"
 *   are never mixed (requirement 5): the condition rules below are ported
 *   from src/conditions (ported, not imported: the add-on is its own
 *   package, as fhirIndex.ts was). A personal item never lands in Medical
 *   Concerns; when the signals conflict, the record counts as a health
 *   problem (the safety bias).
 * - A row never shows a code, a FHIR kind name or an id: the record's own
 *   name, phr's own words for its state, and its stated date.
 */
import { PLACEHOLDER_DATE_WORDS, conceptWords, isPlaceholderDate, kindName, recordDate, recordName, recordValue } from './display.js';

export type SectionId =
  | 'concerns' | 'profile' | 'medications' | 'allergies' | 'vitals' | 'labs'
  | 'immunizations' | 'visits' | 'procedures' | 'documents' | 'practitioners' | 'other';

export interface SectionInfo {
  id: SectionId;
  label: string;
  /** The patient's question this section answers. */
  question: string;
  one: string;
  many: string;
  /** Built in this slice. A section not built yet draws nothing; its records are under "Everything else". */
  built: boolean;
}

/**
 * Every section, in the order the page draws them. "Everything else" is
 * always last and never hidden. Health (wearables) stays out until
 * yourphr#1091 (Jim, 2026-12-11, Q1).
 */
export const SECTIONS: readonly SectionInfo[] = [
  { id: 'concerns', label: 'Medical Concerns', question: 'What are my health problems?', one: 'health problem', many: 'health problems', built: true },
  { id: 'profile', label: 'Patient Profile', question: 'What do my records say about me?', one: 'profile item', many: 'profile items', built: false },
  { id: 'medications', label: 'Medications', question: 'What am I taking?', one: 'medication record', many: 'medication records', built: true },
  { id: 'allergies', label: 'Allergies', question: 'What am I allergic to?', one: 'allergy record', many: 'allergy records', built: true },
  { id: 'vitals', label: 'Vitals', question: 'What are my blood pressure, weight and height?', one: 'measurement', many: 'measurements', built: false },
  { id: 'labs', label: 'Lab Results', question: 'What did my tests show?', one: 'lab result', many: 'lab results', built: false },
  { id: 'immunizations', label: 'Immunizations', question: 'Which vaccines have I had?', one: 'vaccination', many: 'vaccinations', built: true },
  { id: 'visits', label: 'Visits & Notes', question: 'When did I see someone?', one: 'visit', many: 'visits', built: false },
  { id: 'procedures', label: 'Procedures', question: 'What was done to me?', one: 'procedure', many: 'procedures', built: true },
  { id: 'documents', label: 'Documents', question: 'What papers do I have?', one: 'document', many: 'documents', built: true },
  { id: 'practitioners', label: 'Practitioners', question: 'Who looks after me?', one: 'care provider', many: 'care providers', built: false },
  { id: 'other', label: 'Everything else', question: 'What else is in my records?', one: 'other record', many: 'other records', built: true }
];

/** The sections this slice draws, in order ("Everything else" last). */
export const BUILT_SECTIONS: readonly SectionInfo[] = SECTIONS.filter((s) => s.built);

export function sectionInfo(id: string): SectionInfo | undefined {
  return SECTIONS.find((s) => s.id === id);
}

/** Bump when placement() changes: rows placed by an older version are placed again at start. */
export const PHR_SECTION_VERSION = 2;

/** Kinds that are not records of their own (a user's notes, Provenance): in no section. Kept in step with display.ts. */
const UNPLACED = new Set(['Communication', 'Provenance']);

const DOCUMENT_KINDS = new Set(['DocumentReference', 'Composition', 'Media', 'Binary']);

const MEDICATION_KINDS = new Set(['MedicationRequest', 'MedicationStatement', 'MedicationDispense', 'MedicationAdministration', 'Medication']);

/** Order inside a section: current first, then ruled out, then withdrawn (entered in error). */
export const RANK_CURRENT = 2;
export const RANK_RULED_OUT = 1;
export const RANK_WITHDRAWN = 0;

export interface Placement {
  section: SectionId;
  /** RANK_CURRENT, RANK_RULED_OUT or RANK_WITHDRAWN; higher sorts first. */
  rank: number;
  /** The date the record states (YYYY-MM-DD), '' when it states none: sorts after the dated ones. */
  date: string;
}

type Json = Record<string, unknown>;
// The ported classifiers read loosely typed FHIR; every read is guarded.
type Raw = Record<string, any>;

const asObj = (v: unknown): Json | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? v as Json : undefined);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

function conceptCode(cc: unknown): string {
  for (const c of (asObj(cc)?.coding as Raw[] | undefined) ?? []) {
    if (typeof c?.code === 'string' && c.code !== '') return c.code.toLowerCase();
  }
  return '';
}

function conceptText(cc: unknown): string {
  const o = asObj(cc);
  if (!o) return '';
  // Text first, but never a C-CDA narrative pointer such as "#med9" (yourphr#1180).
  const words = conceptWords(o);
  if (words) return words;
  for (const c of (o.coding as Raw[] | undefined) ?? []) {
    if (typeof c?.display === 'string' && c.display.trim() !== '') return c.display.trim();
  }
  return '';
}

const refIsType = (ref: unknown, type: string): boolean => str(asObj(ref)?.reference).includes(`${type}/`);

// ---------------------------------------------------------------------------
// Conditions: ported from src/conditions (tiers, safety bias, state)
// ---------------------------------------------------------------------------

export type ConditionTier = 'clinician' | 'self-reported' | 'profile';
export type ConditionState = 'Active' | 'Remission' | 'Resolved' | 'Unknown' | 'RuledOut' | 'Withdrawn';

const isStandardConditionSystem = (system: string): boolean => {
  const s = system.toLowerCase();
  return s.includes('icd') || s.includes('snomed') || s.includes('loinc');
};

function statedConditionCategory(cats: unknown): string {
  const list = Array.isArray(cats) ? cats as Raw[] : [];
  const codes = list.flatMap((cc) => ((cc?.coding as Raw[] | undefined) ?? []).map((c) => String(c?.code ?? '').toLowerCase()));
  // A stated `sdoh` category wins wherever it appears (yourphr#1113).
  if (codes.includes('sdoh')) return 'sdoh';
  for (const code of codes) {
    if (code === 'problem-list-item' || code === 'encounter-diagnosis') return 'problem-list-item';
    if (code === 'health-concern') return 'health-concern';
  }
  return '';
}

/** FollowMyHealth's own split, from its identifier value ("…:HealthCondition,…" or "…:PersonalHealthConsideration,…"). */
function vendorTell(ids: unknown): string {
  for (const id of Array.isArray(ids) ? ids as Raw[] : []) {
    const value = String(id?.value ?? '');
    const colon = value.lastIndexOf(':');
    if (colon === -1) continue;
    const rest = value.slice(colon + 1);
    const comma = rest.indexOf(',');
    if (comma === -1) continue;
    const tell = rest.slice(0, comma);
    if (tell === 'HealthCondition' || tell === 'PersonalHealthConsideration') return tell;
  }
  return '';
}

/**
 * Who asserted a condition and what kind of thing it is: a clinician-coded
 * health problem (tier A), a self-reported health problem (tier B), or a
 * profile item (tier C). Tier C only when every signal agrees; any conflict
 * is a health problem (the safety bias).
 */
export function conditionTier(raw: Raw): ConditionTier {
  const coding = Array.isArray(raw.code?.coding) ? raw.code.coding as Raw[] : [];
  const patientAsserted = refIsType(raw.asserter, 'Patient') || (!raw.asserter && refIsType(raw.recorder, 'Patient'));
  const stdCode = coding.some((c) => isStandardConditionSystem(String(c?.system ?? '')));
  const stated = statedConditionCategory(raw.category);
  if (stated !== '') {
    if (stated === 'sdoh' || stated === 'health-concern') return 'profile';
    return patientAsserted && !stdCode ? 'self-reported' : 'clinician';
  }
  const tell = vendorTell(raw.identifier);
  const clinicianRecorder = refIsType(raw.asserter, 'Practitioner') || refIsType(raw.recorder, 'Practitioner');
  if (stdCode || tell === 'HealthCondition') return 'clinician';
  if (coding.length > 0 && patientAsserted) return 'self-reported';
  if (coding.length === 0 && tell === 'PersonalHealthConsideration' && !clinicianRecorder) return 'profile';
  return 'clinician';
}

const conditionOnset = (raw: Raw): string => str(raw.onsetDateTime) || str(raw.onsetPeriod?.start);
/** When a condition ended, as stated. A placeholder date (0001-01-01) is not an end date, so it never makes a condition "resolved". */
const conditionAbated = (raw: Raw): string =>
  [raw.abatementDateTime, raw.abatementPeriod?.end, raw.abatementPeriod?.start, raw.abatementString]
    .map((v) => str(v)).find((v) => v !== '' && !isPlaceholderDate(v)) ?? '';

export function conditionState(raw: Raw): ConditionState {
  const verif = conceptCode(raw.verificationStatus);
  if (verif === 'entered-in-error') return 'Withdrawn';
  if (verif === 'refuted') return 'RuledOut';
  switch (conceptCode(raw.clinicalStatus)) {
    case 'active': case 'recurrence': case 'relapse': return 'Active';
    case 'remission': return 'Remission';
    case 'resolved': case 'inactive': return 'Resolved';
    default: return conditionAbated(raw) !== '' ? 'Resolved' : 'Unknown';
  }
}

// ---------------------------------------------------------------------------
// Placement
// ---------------------------------------------------------------------------

function withdrawn(resource: Raw): boolean {
  return str(resource.status).toLowerCase() === 'entered-in-error' || conceptCode(resource.verificationStatus) === 'entered-in-error';
}

function rankOf(resource: Raw): number {
  if (withdrawn(resource)) return RANK_WITHDRAWN;
  if (conceptCode(resource.verificationStatus) === 'refuted') return RANK_RULED_OUT;
  return RANK_CURRENT;
}

/**
 * The one section a record goes in, total over every kind: null only for
 * a user's notes and Provenance, which are not records of their own.
 */
export function sectionOf(resource: Json): SectionId | null {
  const type = str(resource.resourceType);
  if (type === '' || UNPLACED.has(type)) return null;
  if (type === 'Condition') {
    // Patient Profile is built in a later slice; until then a profile item is
    // under "Everything else", and never under Medical Concerns.
    return conditionTier(resource as Raw) === 'profile' ? 'other' : 'concerns';
  }
  if (MEDICATION_KINDS.has(type)) return 'medications';
  if (type === 'AllergyIntolerance') return 'allergies';
  if (type === 'Immunization') return 'immunizations';
  if (type === 'Procedure') return 'procedures';
  if (DOCUMENT_KINDS.has(type)) return 'documents';
  return 'other';
}

/** Where a record goes and how it sorts there, or null for a kind no section lists. */
export function placement(resource: Json): Placement | null {
  const section = sectionOf(resource);
  if (section === null) return null;
  return { section, rank: rankOf(resource as Raw), date: recordDate(resource) ?? '' };
}

// ---------------------------------------------------------------------------
// The plain words a row says
// ---------------------------------------------------------------------------

export type TitleFrom = 'stated' | 'narrative' | 'unnamed';

export interface RowWords {
  /** The record's own name, else its narrative, else a plain sentence saying it states none. */
  title: string;
  titleFrom: TitleFrom;
  /** phr's words for its state and date, e.g. "active since 2019-04-02". Never a code. */
  detail?: string;
  /** Withdrawn by the provider (entered in error) or ruled out: listed last, labelled. */
  group?: 'ruled-out' | 'withdrawn';
}

const NARRATIVE_MAX = 120;

function decodeEntities(s: string): string {
  return s.replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

/** The record's own narrative (text.div without tags, else its first note), or undefined. */
export function narrative(resource: Json): string | undefined {
  const div = str(asObj(resource.text)?.div);
  const fromDiv = decodeEntities(div.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
  if (fromDiv) return fromDiv;
  const note = Array.isArray(resource.note) ? (resource.note as Raw[]).map((n) => str(n?.text).trim()).find((t) => t !== '') : undefined;
  return note || undefined;
}

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

/** A medication's name: its concept, else the display of the Medication it points at. */
function medicationName(resource: Raw): string | undefined {
  return conceptText(resource.medicationCodeableConcept) || str(resource.medicationReference?.display).trim() || conceptText(resource.code) || undefined;
}

/**
 * An uploaded or provided document's name: what it is, and the file it is. What it
 * is comes from the record's own words in this order: its description, then its type
 * ("Image" or "PDF document" when that is all it says); the file's title (its name)
 * always follows, so two files of the same kind are told apart.
 */
function documentName(resource: Raw): string | undefined {
  const kind = str(resource.description).trim() || conceptText(resource.type);
  const attachment = asObj((Array.isArray(resource.content) ? resource.content[0] : undefined)?.attachment);
  const file = str(attachment?.title).trim();
  if (kind && file && kind !== file) return `${kind}: ${file}`;
  return kind || file || undefined;
}

/** What a stated file type is, in plain words ("JPEG image"); the type itself when it is not one phr knows. */
function fileTypeWords(contentType: string): string {
  const t = contentType.split(';')[0]!.trim().toLowerCase();
  const known: Record<string, string> = {
    'image/jpeg': 'JPEG image', 'image/png': 'PNG image', 'image/gif': 'GIF image', 'image/webp': 'WebP image',
    'application/pdf': 'PDF document', 'text/plain': 'Text document', 'application/dicom': 'DICOM imaging'
  };
  return known[t] ?? t;
}

/** A document's detail line: its file type and size, and its date or "date not stated". Only what the record states. */
function documentDetail(resource: Raw): string | undefined {
  const attachment = asObj((Array.isArray(resource.content) ? resource.content[0] : undefined)?.attachment);
  const type = str(attachment?.contentType).trim();
  const size = typeof attachment?.size === 'number' && attachment.size > 0
    ? (attachment.size >= 1024 * 1024 ? `${(attachment.size / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(attachment.size / 1024))} KB`)
    : '';
  return join(type ? fileTypeWords(type) : kindName('DocumentReference', 1), size, recordDate(resource as Json) ?? 'date not stated');
}

function statedName(resource: Json): string | undefined {
  const type = str(resource.resourceType);
  if (MEDICATION_KINDS.has(type)) return medicationName(resource as Raw) ?? recordName(resource);
  if (type === 'DocumentReference') return documentName(resource as Raw) ?? recordName(resource);
  return recordName(resource);
}

/** The row's title, with the fallbacks the design names, each labelled by `titleFrom`. */
export function rowTitle(resource: Json): { title: string; titleFrom: TitleFrom } {
  const name = statedName(resource);
  if (name) return { title: name, titleFrom: 'stated' };
  const words = narrative(resource);
  if (words) return { title: clip(words, NARRATIVE_MAX), titleFrom: 'narrative' };
  return { title: `Your provider sent a ${kindName(str(resource.resourceType), 1)} without a name`, titleFrom: 'unnamed' };
}

const day = (v: unknown): string => (typeof v === 'string' && /^\d{4}/.test(v) && !isPlaceholderDate(v) ? v.slice(0, 10) : '');
const join = (...parts: (string | undefined)[]): string | undefined => {
  const out = parts.filter((p): p is string => !!p && p.trim() !== '').join(', ');
  return out === '' ? undefined : out;
};

const MED_STATUS: Record<string, string> = {
  active: 'active', 'on-hold': 'on hold', completed: 'completed', stopped: 'stopped', cancelled: 'cancelled',
  'not-taken': 'not taken', intended: 'intended', draft: 'draft', 'in-progress': 'in progress', 'not-done': 'not done',
  declined: 'declined', preparation: 'being prepared'
};

/** A MedicationRequest that asks for the medication NOT to be given (doNotPerform: true). */
const doNotPerform = (r: Raw): boolean => r.resourceType === 'MedicationRequest' && r.doNotPerform === true;

function medicationDetail(r: Raw): string | undefined {
  const status = str(r.status).toLowerCase();
  const state = status ? (MED_STATUS[status] ?? 'status not stated') : (r.resourceType === 'Medication' ? undefined : 'status not stated');
  switch (r.resourceType) {
    case 'MedicationRequest':
      // A negative request is never worded as prescribed.
      if (doNotPerform(r)) return join('do not take (requested not to be given)', state, day(r.authoredOn) && `requested ${day(r.authoredOn)}`);
      return join(state, day(r.authoredOn) && `prescribed ${day(r.authoredOn)}`);
    case 'MedicationStatement': {
      const from = day(r.effectiveDateTime) || day(r.effectivePeriod?.start);
      return join(state, from ? `since ${from}` : day(r.dateAsserted) && `recorded ${day(r.dateAsserted)}`);
    }
    case 'MedicationDispense': return join(state, day(r.whenHandedOver) && `dispensed ${day(r.whenHandedOver)}`);
    case 'MedicationAdministration': {
      const given = day(r.effectiveDateTime) || day(r.effectivePeriod?.start);
      // Not given: keep the date, without saying it was given.
      if (status === 'not-done') return join(state, given && `date ${given}`);
      return join(state, given && `given ${given}`);
    }
    default: return undefined;
  }
}

const NO_KNOWN_ALLERGY_CODES = new Set(['716186003', '409137002', '429625007', '428607008', '716184000']);

/** "No known allergies" and its kin: a statement, never counted or worded as an allergy (#290). */
export function noKnownAllergy(r: Raw): boolean {
  for (const c of (r.code?.coding as Raw[] | undefined) ?? []) {
    if (NO_KNOWN_ALLERGY_CODES.has(String(c?.code ?? '').trim())) return true;
  }
  return conceptText(r.code).toLowerCase().includes('no known');
}

const VERIFICATION: Record<string, string> = { confirmed: 'confirmed', presumed: 'presumed', unconfirmed: 'unconfirmed', refuted: 'ruled out' };

export function allergyReactions(r: Raw): string[] {
  const out: string[] = [];
  for (const rx of Array.isArray(r.reaction) ? r.reaction as Raw[] : []) {
    const what = ((rx?.manifestation as Raw[] | undefined) ?? []).map((m) => conceptText(m)).filter((s) => s !== '');
    const words = what.length ? what.join(', ') : str(rx?.description).trim();
    const severity = str(rx?.severity).toLowerCase();
    if (words) out.push(severity ? `${words} (${severity})` : words);
  }
  return out;
}

function allergyDetail(r: Raw): string | undefined {
  if (noKnownAllergy(r)) {
    const when = day(r.recordedDate) || day(r.onsetDateTime);
    return when ? `as recorded ${when}` : 'as recorded';
  }
  const reactions = allergyReactions(r).map((x) => x.replace(/ \((mild|moderate|severe)\)$/, ''));
  const verif = VERIFICATION[conceptCode(r.verificationStatus)];
  const clinical = conceptCode(r.clinicalStatus);
  const state = clinical === 'inactive' ? 'no longer active' : clinical === 'resolved' ? 'resolved' : undefined;
  const words = join(reactions.join(', ') || undefined, state);
  const said = words ? (verif ? `${words} (${verif})` : words) : verif;
  const when = day(r.onsetDateTime) || day(r.recordedDate);
  return join(said, when && (day(r.onsetDateTime) ? `since ${when}` : `recorded ${when}`));
}

/** An immunization not given: status not-done, or notGiven: true (older exports carry it). */
function immunizationNotGiven(r: Raw): boolean {
  return str(r.status).toLowerCase() === 'not-done' || r.notGiven === true;
}

function immunizationDetail(r: Raw): string | undefined {
  const when = day(r.occurrenceDateTime) || str(r.occurrenceString).trim();
  if (immunizationNotGiven(r)) return join('not given', when && `date ${when}`);
  switch (str(r.status).toLowerCase()) {
    case 'completed': return when ? `given ${when}` : 'given (date not stated)';
    default: return join('status not stated', when);
  }
}

function conditionDetail(r: Raw): string | undefined {
  const onset = day(conditionOnset(r));
  const abated = day(conditionAbated(r)) || conditionAbated(r);
  const recorded = day(r.recordedDate);
  switch (conditionState(r)) {
    case 'Active': return onset ? `active since ${onset}` : join('active', recorded && `recorded ${recorded}`);
    case 'Remission': return abated ? `in remission since ${abated}` : 'in remission';
    case 'Resolved': return join(onset && `started ${onset}`, abated ? `resolved ${abated}` : 'resolved');
    case 'RuledOut': return join('ruled out', recorded && `recorded ${recorded}`);
    case 'Withdrawn': return join('withdrawn by your provider', recorded && `recorded ${recorded}`);
    default: return join('status not stated', onset ? `started ${onset}` : recorded && `recorded ${recorded}`);
  }
}

/** What a row says: the record's name, phr's words for its state and date. */
function procedureStatus(r: Raw): string | undefined {
  const s = str(r.status).toLowerCase();
  if (!s) return undefined;
  const words: Record<string, string> = {
    preparation: 'being prepared', 'in-progress': 'in progress', 'not-done': 'not done',
    'on-hold': 'on hold', stopped: 'stopped', completed: 'completed',
    'entered-in-error': 'withdrawn by your provider', unknown: 'status not stated'
  };
  return words[s] ?? s;
}

function documentStatus(r: Raw): string | undefined {
  const s = str(r.status).toLowerCase();
  if (!s) return undefined;
  const words: Record<string, string> = {
    current: 'current', superseded: 'replaced by a newer document',
    'entered-in-error': 'withdrawn by your provider', preliminary: 'preliminary',
    final: 'final', amended: 'amended'
  };
  return words[s] ?? s;
}

export function rowWords(resource: Json): RowWords {
  const r = resource as Raw;
  const type = str(r.resourceType);
  const { title, titleFrom } = rowTitle(resource);
  let detail: string | undefined;
  if (type === 'Condition') detail = conditionDetail(r);
  else if (MEDICATION_KINDS.has(type)) detail = medicationDetail(r);
  else if (type === 'AllergyIntolerance') detail = allergyDetail(r);
  else if (type === 'Immunization') detail = immunizationDetail(r);
  else if (type === 'DocumentReference') detail = documentDetail(r);
  else if (type === 'Procedure') detail = join(procedureStatus(r) ?? 'status not stated', recordDate(resource) ?? 'date not stated');
  else {
    detail = join(kindName(type, 1), recordValue(resource), recordDate(resource) ?? 'date not stated');
  }
  const rank = rankOf(r);
  if (rank === RANK_WITHDRAWN && !(detail ?? '').includes('withdrawn')) detail = join('withdrawn by your provider', detail);
  return {
    title, titleFrom,
    ...(detail ? { detail } : {}),
    ...(rank === RANK_WITHDRAWN ? { group: 'withdrawn' as const } : rank === RANK_RULED_OUT ? { group: 'ruled-out' as const } : {})
  };
}

/** The ports' fields for the detail view, as labelled lines in plain words. Codes are never among them. */
export function detailFields(resource: Json): { label: string; value: string }[] {
  const r = resource as Raw;
  const type = str(r.resourceType);
  const out: { label: string; value: string }[] = [];
  const add = (label: string, value: unknown): void => {
    const v = typeof value === 'number' ? String(value) : str(value).trim();
    if (v) out.push({ label, value: isPlaceholderDate(v) ? PLACEHOLDER_DATE_WORDS : v });
  };
  if (type === 'Condition') {
    const state = conditionState(r);
    add('Status', { Active: 'Active', Remission: 'In remission', Resolved: 'Resolved', Unknown: 'Not stated', RuledOut: 'Ruled out', Withdrawn: 'Withdrawn by your provider (entered in error)' }[state]);
    add('Kind', conditionTier(r) === 'profile' ? 'Personal health item' : 'Health problem');
    add('Started', conditionOnset(r));
    add('Recorded', r.recordedDate);
    add('Ended', conditionAbated(r));
  } else if (MEDICATION_KINDS.has(type)) {
    const status = str(r.status).toLowerCase();
    if (doNotPerform(r)) add('What it says', 'Do not take: the request asks for this medication not to be given');
    if (type !== 'Medication') add('Status', status ? (MED_STATUS[status] ?? status) : 'Not stated');
    add(doNotPerform(r) ? 'Requested' : 'Prescribed', r.authoredOn);
    // Not given: a neutral "Date", never "Taken from" / "Taken until".
    const notGiven = type === 'MedicationAdministration' && status === 'not-done';
    if (notGiven) {
      add('Date', str(r.effectiveDateTime) || str(r.effectivePeriod?.start) || str(r.effectivePeriod?.end));
    } else {
      add('Taken from', str(r.effectiveDateTime) || str(r.effectivePeriod?.start));
      add('Taken until', r.effectivePeriod?.end);
    }
    if (notGiven) add('Why not given', (Array.isArray(r.statusReason) ? r.statusReason as Raw[] : [r.statusReason]).map((c) => conceptText(c)).filter((t) => t !== '').join(', '));
    add('Recorded', r.dateAsserted);
    add('Dispensed', r.whenHandedOver);
    const dosage = (Array.isArray(r.dosageInstruction) ? r.dosageInstruction[0] : undefined) ?? (Array.isArray(r.dosage) ? r.dosage[0] : undefined) ?? r.dosage;
    add('Dose and instructions', str(dosage?.text) || str(dosage?.patientInstruction));
    const reasons = ((r.reasonCode as Raw[] | undefined) ?? []).map((c) => conceptText(c)).filter((s) => s !== '');
    add('Why', reasons.join(', '));
    add(doNotPerform(r) ? 'Requested by' : 'Prescribed by', r.requester?.display);
    add('Quantity', r.quantity?.value !== undefined ? `${String(r.quantity.value)} ${str(r.quantity.unit)}` : '');
  } else if (type === 'AllergyIntolerance') {
    // The record's own words ("No known food allergies" stays about food): never broadened.
    if (noKnownAllergy(r)) add('What it says', `${conceptText(r.code) || 'No known allergies'} (a statement, not an allergy)`);
    const clinical = conceptCode(r.clinicalStatus);
    add('Status', clinical ? ({ active: 'Active', inactive: 'No longer active', resolved: 'Resolved' } as Record<string, string>)[clinical] ?? clinical : 'Not stated');
    const verif = conceptCode(r.verificationStatus);
    add('Verified', verif === 'entered-in-error' ? 'Withdrawn by your provider (entered in error)' : verif ? ({ confirmed: 'Confirmed', presumed: 'Presumed', unconfirmed: 'Unconfirmed', refuted: 'Ruled out' } as Record<string, string>)[verif] ?? verif : 'Not stated');
    add('Type', r.type);
    add('Category', Array.isArray(r.category) ? r.category.map(String).join(', ') : '');
    add('How serious', r.criticality === 'unable-to-assess' ? 'Unable to assess' : r.criticality);
    add('Reactions', allergyReactions(r).join('; '));
    add('Started', str(r.onsetDateTime) || str(r.onsetPeriod?.start) || str(r.onsetString));
    add('Recorded', r.recordedDate);
    add('Last reaction', r.lastOccurrence);
  } else if (type === 'Immunization') {
    const status = str(r.status).toLowerCase();
    const notGiven = immunizationNotGiven(r);
    add('Status', status === 'entered-in-error' ? 'Withdrawn by your provider (entered in error)' : notGiven ? 'Not given' : status === 'completed' ? 'Given' : 'Not stated');
    // Not given: a neutral "Date", never "Given on".
    add(notGiven ? 'Date' : 'Given on', str(r.occurrenceDateTime) || str(r.occurrenceString));
    add('Why not given', conceptText(r.statusReason));
    add('Recorded', r.recorded);
    add('Information from', typeof r.primarySource === 'boolean' ? (r.primarySource ? 'Recorded by the provider who gave it' : 'Reported to the provider') : '');
    add('Made by', r.manufacturer?.display);
    add('Lot number', r.lotNumber);
    add('Expires', r.expirationDate);
    add('Dose', r.doseQuantity?.value !== undefined ? `${String(r.doseQuantity.value)} ${str(r.doseQuantity.unit)}` : '');
  } else if (type === 'Procedure') {
    add('Status', procedureStatus(r) ?? 'Not stated');
    add('Why this status', conceptText(r.statusReason));
    const period = asObj(r.performedPeriod);
    if (period) {
      add('Started', period.start);
      add('Ended', period.end);
    } else {
      add('Date', str(r.performedDateTime) || str(r.performedString));
    }
    add('Why', (Array.isArray(r.reasonCode) ? r.reasonCode as unknown[] : []).map(conceptText).filter(Boolean).join(', '));
    add('Body site', (Array.isArray(r.bodySite) ? r.bodySite as unknown[] : []).map(conceptText).filter(Boolean).join(', '));
    add('Outcome', conceptText(r.outcome));
    add('Performed by', (Array.isArray(r.performer) ? r.performer as Raw[] : []).map((p) => str(asObj(asObj(p)?.actor)?.display).trim()).filter(Boolean).join(', '));
  } else if (type === 'DocumentReference') {
    add('Status', documentStatus(r));
    add('What it is', conceptText(r.type) || r.description);
    // The description too, when the type said what it is and the description says more.
    if (conceptText(r.type) && str(r.description).trim() !== '') add('Description', r.description);
    const a = asObj((Array.isArray(r.content) ? r.content[0] : undefined)?.attachment) as Raw | undefined;
    add('File name', a?.title);
    add('File type', a?.contentType);
    add('Size', typeof a?.size === 'number' ? `${Math.max(1, Math.round(a.size / 1024))} KB` : '');
    add('Dated', r.date);
    add('File created', a?.creation);
    add('Care period started', asObj(asObj(r.context)?.period)?.start);
  } else {
    if (DOCUMENT_KINDS.has(type)) add('Status', documentStatus(r));
    add('Date', recordDate(resource));
    if (type === 'Binary') add('File type', r.contentType);
  }
  return out;
}

/** The provider's own notes on the record (`note[]`), in full. */
export function providerNotes(resource: Json): string[] {
  return (Array.isArray(resource.note) ? resource.note as Raw[] : []).map((n) => str(n?.text).trim()).filter((t) => t !== '');
}

// ---------------------------------------------------------------------------
// Who it came from (requirement 3; Jim, 2026-12-11, Q4)
// ---------------------------------------------------------------------------

const PGHD = { system: 'https://yourphr.org/fhir/CodeSystem/record-origin', code: 'pghd' };

/**
 * True when the patient provided the record themselves: they asserted or
 * recorded it, or they uploaded the file it is. Explicit signals only.
 */
export function patientProvided(resource: Json): boolean {
  const r = resource as Raw;
  const tags = (r.meta?.tag as Raw[] | undefined) ?? [];
  if (tags.some((t) => t?.system === PGHD.system && t?.code === PGHD.code)) return true;
  if (str(r.resourceType) === 'DocumentReference' && uploadedFileUrl(resource) !== undefined && str(r.id).startsWith('upload-doc-')) return true;
  const self = (ref: unknown): boolean => refIsType(ref, 'Patient') || refIsType(ref, 'RelatedPerson');
  if (self(r.asserter)) return true;
  if (!r.asserter && self(r.recorder)) return true;
  if (str(r.resourceType) === 'MedicationStatement' && self(r.informationSource)) return true;
  return false;
}

/**
 * The row's "who it came from". A source is the provider or portal a record
 * names, or "Patient provided" (Q4). Naming the provider is slice 2 (its
 * origin column); until then the floor says only that it was imported.
 * Never a guessed clinician or clinic.
 */
export function sourceWords(resource: Json): string {
  return patientProvided(resource) ? 'Patient provided' : 'Source: your imported records';
}

/**
 * The kept file a DocumentReference points at, in the user's vault
 * (`/attachments/<id>`, core's address), or undefined. Only that one shape
 * is ever linked, so a record can't make the page link anywhere else.
 */
export function uploadedFileUrl(resource: Json): string | undefined {
  return uploadedFile(resource)?.url;
}

/**
 * The kept file a DocumentReference points at: its core address (`url`), its id in the
 * vault (still percent-encoded, as in the url), and the file type the record states.
 */
export function uploadedFile(resource: Json): { url: string; id: string; contentType: string } | undefined {
  if (str(resource.resourceType) !== 'DocumentReference') return undefined;
  for (const c of Array.isArray(resource.content) ? resource.content as Raw[] : []) {
    const url = str(c?.attachment?.url);
    const m = url.match(/^\/attachments\/([A-Za-z0-9%._~-]{1,200})$/);
    // An id made only of dots ("." or "..", also percent-encoded) walks out of /attachments.
    if (m && !/^(\.|%2e)+$/i.test(m[1]!)) return { url, id: m[1]!, contentType: str(c?.attachment?.contentType).split(';')[0]!.trim().toLowerCase() };
  }
  return undefined;
}

/** Where phr serves a kept file to its owner (routes/files.ts): the page's "Open file" link, never core's download-only address. */
export const FILE_ROUTE = '/api/phr/files/';
export function fileOpenUrl(resource: Json): string | undefined {
  const f = uploadedFile(resource);
  return f ? `${FILE_ROUTE}${f.id}` : undefined;
}

/** "Type/id" as the page accepts it in `?record=`: checked before it reaches the door. */
export const RECORD_REF = /^([A-Z][A-Za-z]+)\/([A-Za-z0-9\-.]{1,64})$/;


// ---------------------------------------------------------------------------
// The one word for a record's state, for the status pill and the filters
// (yourphr#1173). Only what the record itself states: no state is guessed,
// and "Not stated" is its own state, never folded into "Active".
// ---------------------------------------------------------------------------

/** The filter group a state belongs to. "other" is every state that is neither active, finished nor excluded. */
export type StatusBucket = 'active' | 'finished' | 'excluded' | 'other';
/** The pill's shape (its icon and border), so a state is never told by color alone. */
export type StatusShape = 'active' | 'finished' | 'ruled-out' | 'withdrawn' | 'negative' | 'other' | 'unstated';

export interface RecordStatus {
  bucket: StatusBucket;
  shape: StatusShape;
  /** The pill's word. Explicit negatives keep their own words ("Do not take", "Not given", "Statement, not an allergy"). */
  label: string;
  /** Sorts a status column: active first, then other, finished, excluded. */
  rank: number;
}

const BUCKET_RANK: Record<StatusBucket, number> = { active: 0, other: 1, finished: 2, excluded: 3 };
const status = (bucket: StatusBucket, shape: StatusShape, label: string): RecordStatus => ({ bucket, shape, label, rank: BUCKET_RANK[bucket] });
const capital = (s: string): string => (s === '' ? s : s[0]!.toUpperCase() + s.slice(1));

/**
 * The state of a record in one word and one filter group. Withdrawn
 * (entered in error) and ruled out come first, whatever the kind. A
 * negative request or a not-given dose is never "Active": it sits in "other"
 * under its own words, so "Active medications" never lists one the provider
 * asked NOT to be given.
 */
export function recordStatus(resource: Json): RecordStatus {
  const r = resource as Raw;
  const type = str(r.resourceType);
  const rank = rankOf(r);
  if (rank === RANK_WITHDRAWN) return status('excluded', 'withdrawn', 'Withdrawn');
  if (rank === RANK_RULED_OUT) return status('excluded', 'ruled-out', 'Ruled out');
  const unstated = status('other', 'unstated', 'Not stated');
  if (type === 'Condition') {
    switch (conditionState(r)) {
      case 'Active': return status('active', 'active', 'Active');
      case 'Remission': return status('other', 'other', 'In remission');
      case 'Resolved': return status('finished', 'finished', 'Resolved');
      default: return unstated;
    }
  }
  if (MEDICATION_KINDS.has(type)) {
    if (doNotPerform(r)) return status('other', 'negative', 'Do not take');
    const s = str(r.status).toLowerCase();
    const word = MED_STATUS[s];
    if (!word) return unstated;
    if (s === 'active') return status('active', 'active', 'Active');
    if (s === 'completed' || s === 'stopped' || s === 'cancelled') return status('finished', 'finished', capital(word));
    if (s === 'not-taken' || s === 'not-done' || s === 'declined') return status('other', 'negative', capital(word));
    return status('other', 'other', capital(word));
  }
  if (type === 'AllergyIntolerance') {
    if (noKnownAllergy(r)) return status('other', 'negative', 'Statement, not an allergy');
    switch (conceptCode(r.clinicalStatus)) {
      case 'active': return status('active', 'active', 'Active');
      case 'inactive': return status('finished', 'finished', 'No longer active');
      case 'resolved': return status('finished', 'finished', 'Resolved');
      default: return unstated;
    }
  }
  if (type === 'Immunization') {
    if (immunizationNotGiven(r)) return status('other', 'negative', 'Not given');
    return str(r.status).toLowerCase() === 'completed' ? status('finished', 'finished', 'Given') : unstated;
  }
  if (type === 'Procedure') {
    const s = str(r.status).toLowerCase();
    const word = procedureStatus(r);
    if (!word || s === 'unknown') return unstated;
    if (s === 'in-progress') return status('active', 'active', capital(word));
    if (s === 'completed' || s === 'stopped') return status('finished', 'finished', capital(word));
    if (s === 'not-done') return status('other', 'negative', capital(word));
    return status('other', 'other', capital(word));
  }
  if (DOCUMENT_KINDS.has(type)) {
    const s = str(r.status).toLowerCase();
    const word = documentStatus(r);
    if (!word || s === 'unknown') return unstated;
    if (s === 'superseded') return status('finished', 'finished', capital(word));
    if (s === 'current' || s === 'final' || s === 'amended') return status('active', 'active', capital(word));
    return status('other', 'other', capital(word));
  }
  return unstated;
}
