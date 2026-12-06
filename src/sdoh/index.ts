/**
 * Clinical & Social History Findings (yourphr#1113): the social-history and SDOH records a
 * provider sent, gathered the way US Core's SDOH guidance describes them
 * (https://www.hl7.org/fhir/us/core/sdoh.html) and grouped by what the record itself states.
 *
 * Fed by:
 *  - Observations whose category says `sdoh` (US Core) or `social-history` (FHIR observation-category),
 *    or names an SDOH Clinical Care domain — SDOH assessments, screening responses, smoking status,
 *    occupation, and the other social-history observations;
 *  - Conditions the condition classifier puts in the `sdoh` / `health-concern` category — SDOH
 *    problems and health concerns.
 *
 * The no-guessing rule throughout:
 *  - Title, answer and dates are the source's own. Codes are the SNOMED CT, ICD-10(-CM) and LOINC
 *    codings the source provided — none are added; no coding means none is shown.
 *  - Status is 'Active' only when a Condition states it, 'Resolved' only when the source states
 *    resolved/inactive or gives an end date, 'Remission' only when stated; otherwise empty (shown
 *    as '-'). Observation.status (final, amended…) is the record's state, not the finding's, and is
 *    never read as one.
 *  - A record goes in a group only on a signal it carries: a stated SDOH Clinical Care domain
 *    category, a declared US Core profile or that profile's own code, or a LOINC code that is a
 *    member of LOINC Group LG51306-5. Anything else is 'Other'. The data is in ./groups.ts.
 *
 * Pure: no database, no network.
 */
import { conceptText, noteText, refIsType, reconcileConditions, type InputResource } from '../conditions/index.js';
import {
  LOINC_SDOH_GROUP, LOINC_SDOH_GROUP_CODES, OCCUPATION_LOINC, OCCUPATION_PROFILE, SDOHCC_CATEGORY_SYSTEM, SDOHCC_DOMAINS,
  SMOKING_STATUS_LOINC, SMOKING_STATUS_PROFILE, SOCIAL_HISTORY_CATEGORY, US_CORE_SDOH_CATEGORY,
} from './groups.js';

export type SdohCodeSystem = 'SNOMED CT' | 'ICD-10-CM' | 'ICD-10' | 'LOINC';

export interface SdohCoding {
  system: SdohCodeSystem;
  code: string;
  display?: string;
  /** Which element carried it: the finding's own code, or (Observations) the answer value. */
  part: 'code' | 'value';
}

export type SdohStatus = 'Active' | 'Resolved' | 'Remission' | '';

export type SdohGroupBasis = 'sdohcc-category' | 'us-core-profile' | 'loinc-group' | 'us-core-category' | 'none';

export interface SdohGroup {
  key: string;
  label: string;
  /** Sort position of the card: SDOH domains first, then the profile groups, then Other. */
  order: number;
  /** What put the record here — said on the page, so a grouping is never mistaken for a finding. */
  basis: SdohGroupBasis;
}

export interface SdohFinding {
  sourceResourceType: 'Observation' | 'Condition';
  sourceResourceId: string;
  sourceId: string;
  title: string;
  /** An Observation's answer as sent (coded text, string, quantity…); absent when none was sent. */
  value?: string;
  status: SdohStatus;
  start?: string;
  end?: string;
  recorded?: string;
  note?: string;
  selfReported: boolean;
  codings: SdohCoding[];
  group: SdohGroup;
}

type Raw = Record<string, any>;

const OID = 'urn:oid:2.16.840.1.113883.6.';

/** The Jim-named systems only (SNOMED CT, ICD-10(-CM), LOINC), by URL or by the pre-2022 OID form. */
export function codeSystemOf(system: unknown): SdohCodeSystem | undefined {
  const s = String(system ?? '').toLowerCase();
  if (s === '') return undefined;
  if (s.includes('snomed') || s === `${OID}96`) return 'SNOMED CT';
  if (s.includes('loinc') || s === `${OID}1`) return 'LOINC';
  if (s.includes('icd-10-cm') || s.includes('icd10cm') || s === `${OID}90`) return 'ICD-10-CM';
  if (s.includes('icd-10') || s.includes('icd10') || s === `${OID}3`) return 'ICD-10';
  return undefined;
}

function codingsOf(cc: Raw | undefined, part: SdohCoding['part'], out: SdohCoding[]): void {
  for (const c of cc?.coding ?? []) {
    const system = codeSystemOf(c?.system);
    const code = typeof c?.code === 'string' ? c.code.trim() : '';
    if (!system || code === '') continue;
    if (out.some((o) => o.system === system && o.code === code && o.part === part)) continue;
    out.push({ system, code, ...(typeof c.display === 'string' && c.display !== '' ? { display: c.display } : {}), part });
  }
}

/** Every category coding a record states, as {system, code}. */
function categoryCodings(raw: Raw): { system: string; code: string }[] {
  const out: { system: string; code: string }[] = [];
  for (const cc of Array.isArray(raw.category) ? raw.category : []) {
    for (const c of cc?.coding ?? []) {
      if (typeof c?.code === 'string' && c.code !== '') out.push({ system: String(c.system ?? ''), code: c.code });
    }
  }
  return out;
}

const DOMAIN_ORDER = new Map(SDOHCC_DOMAINS.map((d, i) => [d.code, i] as const));

/** A stated SDOH Clinical Care domain: the SDOHCC system, or the bare code with no system at all. */
function statedDomain(raw: Raw): SdohGroup | undefined {
  for (const { system, code } of categoryCodings(raw)) {
    if (system !== '' && system !== SDOHCC_CATEGORY_SYSTEM) continue;
    const i = DOMAIN_ORDER.get(code);
    if (i !== undefined) return { key: code, label: SDOHCC_DOMAINS[i]!.display, order: i, basis: 'sdohcc-category' };
  }
  return undefined;
}

export const GROUP_TOBACCO: SdohGroup = { key: 'smoking-status', label: 'Smoking status', order: 100, basis: 'us-core-profile' };
export const GROUP_OCCUPATION: SdohGroup = { key: 'occupation', label: 'Occupation', order: 101, basis: 'us-core-profile' };
export const GROUP_LOINC_SDOH: SdohGroup = { key: 'loinc-sdoh', label: `SDOH assessments (LOINC ${LOINC_SDOH_GROUP.id})`, order: 102, basis: 'loinc-group' };
export const GROUP_PROBLEMS: SdohGroup = { key: 'problems-health-concerns', label: 'Problems & health concerns', order: 103, basis: 'us-core-category' };
export const GROUP_OTHER: SdohGroup = { key: 'other', label: 'Other', order: 999, basis: 'none' };

function profiles(raw: Raw): string[] {
  return (Array.isArray(raw.meta?.profile) ? raw.meta.profile : []).map((p: unknown) => String(p).split('|')[0]);
}

function loincCodes(raw: Raw): string[] {
  return (raw.code?.coding ?? []).filter((c: Raw) => codeSystemOf(c?.system) === 'LOINC' && typeof c.code === 'string').map((c: Raw) => c.code as string);
}

export function observationGroup(raw: Raw): SdohGroup {
  const domain = statedDomain(raw);
  if (domain) return domain;
  const declared = profiles(raw);
  const loinc = loincCodes(raw);
  if (declared.includes(SMOKING_STATUS_PROFILE) || loinc.some((c) => SMOKING_STATUS_LOINC.includes(c))) return GROUP_TOBACCO;
  if (declared.includes(OCCUPATION_PROFILE) || loinc.some((c) => OCCUPATION_LOINC.includes(c))) return GROUP_OCCUPATION;
  if (loinc.some((c) => LOINC_SDOH_GROUP_CODES.has(c))) return GROUP_LOINC_SDOH;
  return GROUP_OTHER;
}

/** Is this Observation social history / SDOH by its own stated category? */
export function isSdohObservation(raw: Raw): boolean {
  if (!raw || raw.resourceType !== 'Observation') return false;
  return categoryCodings(raw).some(({ code }) => code === US_CORE_SDOH_CATEGORY || code === SOCIAL_HISTORY_CATEGORY) || statedDomain(raw) !== undefined;
}

function quantityText(q: Raw | undefined): string | undefined {
  if (!q || q.value === undefined || q.value === null) return undefined;
  const unit = q.unit ?? q.code;
  return unit ? `${q.value} ${unit}` : String(q.value);
}

/** The answer exactly as the source states it, in whichever value[x] it used. */
export function valueText(o: Raw): string | undefined {
  if (o.valueCodeableConcept) return conceptText(o.valueCodeableConcept) || undefined;
  if (typeof o.valueString === 'string' && o.valueString !== '') return o.valueString;
  if (o.valueQuantity) return quantityText(o.valueQuantity);
  if (typeof o.valueBoolean === 'boolean') return o.valueBoolean ? 'Yes' : 'No';
  if (typeof o.valueInteger === 'number') return String(o.valueInteger);
  if (typeof o.valueDateTime === 'string') return o.valueDateTime;
  if (typeof o.valueTime === 'string') return o.valueTime;
  return undefined;
}

function componentsText(o: Raw): string | undefined {
  const parts: string[] = [];
  for (const comp of Array.isArray(o.component) ? o.component : []) {
    const label = conceptText(comp?.code);
    const value = valueText(comp ?? {});
    if (label && value) parts.push(`${label}: ${value}`);
    else if (value) parts.push(value);
  }
  return parts.length ? parts.join('; ') : undefined;
}

function observationFinding(res: InputResource): SdohFinding | undefined {
  const o = res.raw as Raw;
  if (!isSdohObservation(o) || o.status === 'entered-in-error') return undefined;
  const start: string | undefined = o.effectiveDateTime || o.effectivePeriod?.start || o.effectiveInstant || undefined;
  const end: string | undefined = o.effectivePeriod?.end || undefined;
  const codings: SdohCoding[] = [];
  codingsOf(o.code, 'code', codings);
  codingsOf(o.valueCodeableConcept, 'value', codings);
  const value = [valueText(o), componentsText(o)].filter(Boolean).join('; ') || undefined;
  const note = noteText(o.note);
  return {
    sourceResourceType: 'Observation',
    sourceResourceId: res.sourceResourceId,
    sourceId: res.sourceId,
    title: conceptText(o.code) || 'Untitled finding',
    ...(value ? { value } : {}),
    status: end ? 'Resolved' : '',
    ...(start ? { start } : {}),
    ...(end ? { end } : {}),
    ...(typeof o.issued === 'string' ? { recorded: o.issued } : {}),
    ...(note ? { note } : {}),
    selfReported: (Array.isArray(o.performer) ? o.performer : []).some((p: Raw) => refIsType(p, 'Patient')),
    codings,
    group: observationGroup(o),
  };
}

/**
 * A Condition's status, only as stated: clinicalStatus active/recurrence/relapse → Active, resolved →
 * Resolved, remission → Remission; inactive, or no status at all, is Resolved only with an end date.
 */
function conditionStatus(clinicalStatus: string | undefined, end: string | undefined): SdohStatus {
  switch (clinicalStatus) {
    case 'active': case 'recurrence': case 'relapse': return 'Active';
    case 'resolved': return 'Resolved';
    case 'remission': return 'Remission';
    default: return end ? 'Resolved' : '';
  }
}

/** The Clinical & Social History Findings, one row per Observation; Conditions as the classifier reconciles them. */
export function sdohFindings(observations: InputResource[], conditions: InputResource[]): SdohFinding[] {
  const out: SdohFinding[] = [];
  for (const res of observations) {
    const f = observationFinding(res);
    if (f) out.push(f);
  }
  const rawById = new Map(conditions.map((c) => [`${c.sourceId}/${c.sourceResourceId}`, c.raw as Raw] as const));
  for (const c of reconcileConditions(conditions)) {
    if (c.category !== 'sdoh' && c.category !== 'health-concern') continue;
    if (c.state === 'RuledOut') continue; // refuted: not a finding about the patient (as on Medical Concerns)
    const raw = rawById.get(`${c.sourceId}/${c.sourceResourceId}`) ?? {};
    const codings: SdohCoding[] = [];
    codingsOf(raw.code, 'code', codings);
    const end = raw.abatementDateTime || raw.abatementPeriod?.end || undefined;
    out.push({
      sourceResourceType: 'Condition',
      sourceResourceId: c.sourceResourceId,
      sourceId: c.sourceId,
      title: c.title,
      status: conditionStatus(c.clinicalStatus, end),
      ...(c.onset ? { start: c.onset } : {}),
      ...(end ? { end } : {}),
      ...(c.recorded ? { recorded: c.recorded } : {}),
      ...(c.note ? { note: c.note } : {}),
      selfReported: c.selfReported,
      codings,
      group: statedDomain(raw) ?? GROUP_PROBLEMS,
    });
  }
  // Cards in group order; within a card newest first, undated last, then by title.
  return out.sort((a, b) => a.group.order - b.group.order
    || (b.start ?? b.recorded ?? '').localeCompare(a.start ?? a.recorded ?? '')
    || a.title.localeCompare(b.title));
}
