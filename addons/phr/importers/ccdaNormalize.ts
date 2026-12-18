/**
 * C-CDA importer hardening helpers (yourphr#1170).
 *
 * Pure post-/pre-conversion helpers that preserve raw provider data while
 * closing real-world @medplum/ccda gaps:
 *  1. Vital-sign LOINC aliases (adds canonical LOINC coding without removing provider coding).
 *  2. Non-UCUM quantities carrying nullFlavor="OTH" with <translation value/code>.
 *  3. negationInd="true" across Immunization, AllergyIntolerance, MedicationRequest, Procedure
 *     (so negated entries never import as completed/given/confirmed).
 *  4. Structured, PHI-free import diagnostics (codes, OIDs, counts only; never clinical text).
 */
import type { Ccda } from '@medplum/ccda';

const LOINC_SYSTEM = 'http://loinc.org';

/** Canonical LOINC alias map for common vital signs across portals (yourphr#1170). */
export const VITAL_LOINC_ALIASES: Readonly<Record<string, { code: string; display: string }>> = {
  '3141-9': { code: '29463-7', display: 'Body weight' },
  '2710-2': { code: '59408-5', display: 'Oxygen saturation in Arterial blood by Pulse oximetry' },
  '8287-5': { code: '9843-4', display: 'Head Occipital-frontal circumference' }
};

/** Structured, PHI-free diagnostic emitted during C-CDA import (codes, OIDs, counts only). */
export type CcdaDiagnostic =
  | { kind: 'skipped-template'; templateId: string; entryKind: 'act' | 'substance administration'; count: number }
  | { kind: 'discharge-medications-unwrapped'; count: number }
  | { kind: 'unzoned-times-truncated'; count: number }
  | { kind: 'undated-composition'; count: number }
  | { kind: 'oth-quantity-recovered'; count: number }
  | { kind: 'negation-preserved'; resourceType: 'Immunization' | 'AllergyIntolerance' | 'MedicationRequest' | 'Procedure'; count: number }
  | { kind: 'negation-unmatched'; resourceType: 'Immunization' | 'AllergyIntolerance' | 'MedicationRequest' | 'Procedure'; count: number }
  | { kind: 'vital-loinc-aliased'; fromCode: string; toCode: string; count: number };

export interface OthQuantityRef {
  value: number;
  unit?: string;
  /** Observation <id> values (urn:oid:... or root|ext) if present. */
  ids: string[];
  code?: string;
}

export type NegatedResourceType = 'Immunization' | 'AllergyIntolerance' | 'MedicationRequest' | 'Procedure';

export interface NegatedEntryRef {
  resourceType: NegatedResourceType;
  ids: string[];
  code?: string;
  /**
   * Position of the negated entry among the entries of its kind in document order, and how many
   * entries of that kind the document has. Used only when the converter drops the entry ids and
   * the converted records line up one-to-one with those entries (yourphr#1170 review).
   */
  ordinal?: number;
  total?: number;
}

function extractCcdaIds(node: Record<string, unknown>): string[] {
  const raw = Array.isArray(node.id) ? node.id : node.id ? [node.id] : [];
  const out: string[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const root = typeof obj['@_root'] === 'string' ? obj['@_root'].trim() : '';
    const ext = typeof obj['@_extension'] === 'string' ? obj['@_extension'].trim() : '';
    if (root && ext) out.push('urn:oid:' + root + '|' + ext, root + '|' + ext, ext);
    else if (root) out.push('urn:oid:' + root, root);
    else if (ext) out.push(ext);
  }
  return out;
}

function resourceIdTokens(r: Record<string, unknown>): Set<string> {
  const out = new Set<string>();
  const ids = Array.isArray(r.identifier) ? (r.identifier as Record<string, unknown>[]) : [];
  for (const i of ids) {
    const sys = typeof i?.system === 'string' ? i.system.trim() : '';
    const val = typeof i?.value === 'string' ? i.value.trim() : '';
    if (sys && val) out.add(sys + '|' + val);
    if (sys) out.add(sys);
    if (val) out.add(val);
  }
  return out;
}

function resourcePrimaryCodes(r: Record<string, unknown>): Set<string> {
  const out = new Set<string>();
  const cc = (r.code ?? r.vaccineCode ?? r.medicationCodeableConcept) as Record<string, unknown> | undefined;
  const codings = Array.isArray(cc?.coding) ? (cc.coding as Record<string, unknown>[]) : [];
  for (const c of codings) {
    if (typeof c?.code === 'string' && c.code.trim() !== '') out.add(c.code.trim());
  }
  return out;
}

/** Collect PQ values with nullFlavor="OTH" carrying a numeric <translation> so @medplum/ccda doesn't drop them. */
export function collectOthQuantities(ccda: Ccda): OthQuantityRef[] {
  const refs: OthQuantityRef[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (!node || typeof node !== 'object') return;
    const obj = node as Record<string, unknown>;
    const val = obj.value as Record<string, unknown> | undefined;
    if (val && typeof val === 'object' && !Array.isArray(val) && val['@_nullFlavor'] === 'OTH' && val['@_value'] === undefined) {
      const translations = Array.isArray(val.translation) ? val.translation : val.translation ? [val.translation] : [];
      for (const tr of translations) {
        if (!tr || typeof tr !== 'object') continue;
        const t = tr as Record<string, unknown>;
        const rawNum = t['@_value'];
        const parsed = typeof rawNum === 'number' ? rawNum : typeof rawNum === 'string' && rawNum.trim() !== '' ? Number(rawNum) : NaN;
        if (!Number.isFinite(parsed)) continue;
        const unit = (typeof t['@_unit'] === 'string' && t['@_unit'].trim())
          || (typeof t['@_code'] === 'string' && t['@_code'].trim())
          || (typeof t['@_displayName'] === 'string' && t['@_displayName'].trim())
          || undefined;
        const codeObj = obj.code as Record<string, unknown> | undefined;
        const code = typeof codeObj?.['@_code'] === 'string' ? codeObj['@_code'] : undefined;
        refs.push({ value: parsed, ...(unit ? { unit } : {}), ids: extractCcdaIds(obj), ...(code ? { code } : {}) });
        break;
      }
    }
    for (const [k, v] of Object.entries(obj)) if (!k.startsWith('@_')) walk(v);
  };
  walk(ccda.component);
  return refs;
}

/** Restore valueQuantity on Observations whose PQ nullFlavor="OTH" translation was dropped by @medplum/ccda. */
export function applyOthQuantities(resources: Record<string, unknown>[], refs: readonly OthQuantityRef[]): number {
  if (refs.length === 0) return 0;
  const remaining = [...refs];
  let count = 0;
  for (const r of resources) {
    if (r.resourceType !== 'Observation') continue;
    const vq = r.valueQuantity as Record<string, unknown> | undefined;
    if (vq && typeof vq.value === 'number') continue;
    const idTokens = resourceIdTokens(r);
    const codes = resourcePrimaryCodes(r);
    const idx = remaining.findIndex((ref) => {
      if (ref.ids.length > 0 && ref.ids.some((id) => idTokens.has(id))) return true;
      if (ref.ids.length === 0 && ref.code && codes.has(ref.code)) return true;
      return false;
    });
    if (idx < 0) continue;
    const [matched] = remaining.splice(idx, 1);
    // Non-UCUM unit from nullFlavor="OTH": preserve stated value and unit without falsely claiming UCUM.
    r.valueQuantity = { value: matched!.value, ...(matched!.unit ? { unit: matched!.unit } : {}) };
    count++;
  }
  return count;
}

const IMMUNIZATION_SECTION = '2.16.840.1.113883.10.20.22.2.2.1';
const IMMUNIZATION_SECTION_ALT = '2.16.840.1.113883.10.20.22.2.2';
const ALLERGY_SECTION = '2.16.840.1.113883.10.20.22.2.6.1';
const ALLERGY_SECTION_ALT = '2.16.840.1.113883.10.20.22.2.6';
const MEDICATION_SECTION = '2.16.840.1.113883.10.20.22.2.1.1';
const MEDICATION_SECTION_ALT = '2.16.840.1.113883.10.20.22.2.1';
const PROCEDURE_SECTION = '2.16.840.1.113883.10.20.22.2.7.1';
const PROCEDURE_SECTION_ALT = '2.16.840.1.113883.10.20.22.2.7';

function sectionTemplateRoots(section: Record<string, unknown>): Set<string> {
  const out = new Set<string>();
  const tids = Array.isArray(section.templateId) ? (section.templateId as Record<string, unknown>[]) : [];
  for (const t of tids) if (typeof t?.['@_root'] === 'string') out.add(t['@_root']);
  return out;
}

function isNegated(obj: Record<string, unknown>): boolean {
  return obj['@_negationInd'] === true || obj['@_negationInd'] === 'true';
}

function firstObj(v: unknown): Record<string, unknown> | undefined {
  const x = Array.isArray(v) ? v[0] : v;
  return x && typeof x === 'object' ? (x as Record<string, unknown>) : undefined;
}
function firstMaterialCode(sa: Record<string, unknown>): string | undefined {
  const cons = firstObj(sa.consumable);
  const mp = firstObj(cons?.manufacturedProduct);
  const mm = firstObj(mp?.manufacturedMaterial);
  const code = firstObj(mm?.code);
  return typeof code?.['@_code'] === 'string' ? code['@_code'] : undefined;
}

function firstAllergenCode(obs: Record<string, unknown>): string | undefined {
  const parts = Array.isArray(obs.participant) ? obs.participant : obs.participant ? [obs.participant] : [];
  for (const p of parts) {
    const pr = (p as Record<string, unknown>)?.participantRole as Record<string, unknown> | undefined;
    const pe = pr?.playingEntity as Record<string, unknown> | undefined;
    const code = pe?.code as Record<string, unknown> | undefined;
    if (typeof code?.['@_code'] === 'string') return code['@_code'];
  }
  return undefined;
}

/** The C-CDA elements each negated kind is read from, in the sections of that kind. */
const NEGATION_ELEMENTS: Record<NegatedResourceType, readonly string[]> = {
  Immunization: ['substanceAdministration'],
  MedicationRequest: ['substanceAdministration'],
  Procedure: ['procedure'],
  AllergyIntolerance: ['observation']
};

function templateRoots(obj: Record<string, unknown>): Set<string> {
  const out = new Set<string>();
  const tids = Array.isArray(obj.templateId) ? (obj.templateId as Record<string, unknown>[]) : obj.templateId ? [obj.templateId] : [];
  for (const t of tids) if (t && typeof t === 'object' && typeof (t as Record<string, unknown>)['@_root'] === 'string') out.add((t as Record<string, unknown>)['@_root'] as string);
  return out;
}

const ALLERGY_OBSERVATION = '2.16.840.1.113883.10.20.22.4.7';

/**
 * Whether an element is an entry of this kind that @medplum/ccda turns into one record of that type.
 * Allergy sections also hold reaction and severity observations, which are not allergies of their own.
 */
function isEntryOfKind(kind: NegatedResourceType, element: string, obj: Record<string, unknown>): boolean {
  if (!NEGATION_ELEMENTS[kind].includes(element)) return false;
  if (kind === 'AllergyIntolerance') return templateRoots(obj).has(ALLERGY_OBSERVATION);
  return true;
}

function negatedRef(kind: NegatedResourceType, obj: Record<string, unknown>): NegatedEntryRef {
  if (kind === 'Procedure') {
    const code = (obj.code as Record<string, unknown> | undefined)?.['@_code'];
    return { resourceType: kind, ids: extractCcdaIds(obj), ...(typeof code === 'string' ? { code } : {}) };
  }
  if (kind === 'AllergyIntolerance') return { resourceType: kind, ids: extractCcdaIds(obj), code: firstAllergenCode(obj) };
  return { resourceType: kind, ids: extractCcdaIds(obj), code: firstMaterialCode(obj) };
}

/** Collect entries marked negationInd="true" across Immunizations, Allergies, Medications, and Procedures. */
export function collectNegatedEntries(ccda: Ccda): NegatedEntryRef[] {
  const refs: NegatedEntryRef[] = [];
  const entriesOfKind = new Map<NegatedResourceType, Record<string, unknown>[]>();
  const sections: { section: Record<string, unknown>; kinds: NegatedResourceType[] }[] = [];
  for (const body of ccda.component?.structuredBody?.component ?? []) {
    for (const sec of body.section ?? []) {
      const section = sec as unknown as Record<string, unknown>;
      const roots = sectionTemplateRoots(section);
      const kinds: NegatedResourceType[] = [];
      if (roots.has(IMMUNIZATION_SECTION) || roots.has(IMMUNIZATION_SECTION_ALT)) kinds.push('Immunization');
      if (roots.has(ALLERGY_SECTION) || roots.has(ALLERGY_SECTION_ALT)) kinds.push('AllergyIntolerance');
      if (roots.has(MEDICATION_SECTION) || roots.has(MEDICATION_SECTION_ALT)) kinds.push('MedicationRequest');
      if (roots.has(PROCEDURE_SECTION) || roots.has(PROCEDURE_SECTION_ALT)) kinds.push('Procedure');
      if (kinds.length > 0) sections.push({ section, kinds });
    }
  }

  // Pass 1: every entry of each kind, in document order, so each negated entry knows its position.
  const ordinals = new Map<Record<string, unknown>, { ordinal: number; kind: NegatedResourceType }>();
  for (const { section, kinds } of sections) {
    const walk = (node: unknown, element: string): void => {
      if (Array.isArray(node)) { node.forEach((n) => walk(n, element)); return; }
      if (!node || typeof node !== 'object') return;
      const obj = node as Record<string, unknown>;
      for (const kind of kinds) {
        if (!isEntryOfKind(kind, element, obj)) continue;
        const list = entriesOfKind.get(kind) ?? [];
        if (!ordinals.has(obj)) {
          ordinals.set(obj, { ordinal: list.length, kind });
          list.push(obj);
          entriesOfKind.set(kind, list);
        }
      }
      for (const [k, v] of Object.entries(obj)) if (!k.startsWith('@_')) walk(v, k);
    };
    walk(section.entry, 'entry');
  }

  // Pass 2: the negated entries.
  for (const { section, kinds } of sections) {
    const walk = (node: unknown, element: string): void => {
      if (Array.isArray(node)) { node.forEach((n) => walk(n, element)); return; }
      if (!node || typeof node !== 'object') return;
      const obj = node as Record<string, unknown>;
      for (const kind of kinds) {
        if (!isEntryOfKind(kind, element, obj) || !isNegated(obj)) continue;
        const pos = ordinals.get(obj);
        refs.push({
          ...negatedRef(kind, obj),
          ...(pos && pos.kind === kind ? { ordinal: pos.ordinal, total: entriesOfKind.get(kind)?.length ?? 0 } : {})
        });
      }
      for (const [k, v] of Object.entries(obj)) if (!k.startsWith('@_')) walk(v, k);
    };
    walk(section.entry, 'entry');
  }
  return refs;
}

export interface NegationResult {
  /** Negated entries applied, per resource type. */
  preserved: Map<NegatedResourceType, number>;
  /** Negated entries that matched no record, per resource type. */
  unmatched: Map<NegatedResourceType, number>;
}

/**
 * Ensure negated C-CDA entries stay clearly negative in FHIR and never import as given/completed/confirmed.
 *
 * Matching, most certain first:
 *  1. Ids: every ref that carries ids is matched to the record whose identifiers carry one of them.
 *  2. Position: @medplum/ccda keeps no ids on MedicationRequest and AllergyIntolerance, so a ref whose ids
 *     match no record falls back to its position in document order, but only when no record of that type
 *     carries ids (ids exist and disagree, so the record is a different entry) and the converted records
 *     of that type line up one-to-one with the document's entries of that kind.
 *  3. Code: only for a ref that has no ids at all, and only when exactly one unused record has that code.
 * A ref that matches nothing is counted as unmatched, never guessed.
 */
export function applyNegations(resources: Record<string, unknown>[], refs: readonly NegatedEntryRef[]): NegationResult {
  const preserved = new Map<NegatedResourceType, number>();
  const unmatched = new Map<NegatedResourceType, number>();
  if (refs.length === 0) return { preserved, unmatched };

  const byType = new Map<NegatedResourceType, Record<string, unknown>[]>();
  for (const r of resources) {
    const rt = r.resourceType as NegatedResourceType;
    if (rt !== 'Immunization' && rt !== 'AllergyIntolerance' && rt !== 'MedicationRequest' && rt !== 'Procedure') continue;
    const list = byType.get(rt) ?? [];
    list.push(r);
    byType.set(rt, list);
  }
  const used = new Set<Record<string, unknown>>();
  const matched = new Map<NegatedEntryRef, Record<string, unknown>>();

  // 1. Ids, across all refs first.
  for (const ref of refs) {
    if (ref.ids.length === 0) continue;
    const hit = (byType.get(ref.resourceType) ?? []).find((r) => {
      if (used.has(r)) return false;
      const tokens = resourceIdTokens(r);
      return ref.ids.some((id) => tokens.has(id));
    });
    if (hit) { used.add(hit); matched.set(ref, hit); }
  }

  // 2. Position, for refs whose ids matched nothing and whose records carry no ids.
  for (const ref of refs) {
    if (matched.has(ref) || ref.ordinal === undefined || ref.total === undefined) continue;
    const list = byType.get(ref.resourceType) ?? [];
    if (list.length !== ref.total) continue;
    if (list.some((r) => resourceIdTokens(r).size > 0)) continue;
    const hit = list[ref.ordinal];
    if (!hit || used.has(hit)) continue;
    used.add(hit);
    matched.set(ref, hit);
  }

  // 3. Code, only for refs without ids, and only when the code names exactly one unused record.
  for (const ref of refs) {
    if (matched.has(ref) || ref.ids.length !== 0 || !ref.code) continue;
    const candidates = (byType.get(ref.resourceType) ?? []).filter((r) => !used.has(r) && resourcePrimaryCodes(r).has(ref.code!));
    if (candidates.length !== 1) continue;
    used.add(candidates[0]!);
    matched.set(ref, candidates[0]!);
  }

  for (const ref of refs) {
    const r = matched.get(ref);
    const rt = ref.resourceType;
    if (!r) { unmatched.set(rt, (unmatched.get(rt) ?? 0) + 1); continue; }
    if (rt === 'Immunization' || rt === 'Procedure') {
      r.status = 'not-done';
    } else if (rt === 'MedicationRequest') {
      r.doNotPerform = true;
      if (r.status === 'completed' || r.status === 'active') r.status = 'cancelled';
    } else if (rt === 'AllergyIntolerance') {
      // FHIR R4 ait-1: clinicalStatus is required unless verificationStatus is entered-in-error.
      // Keep the stated clinicalStatus; a refuted allergy with none is recorded as inactive.
      if (!r.clinicalStatus) {
        r.clinicalStatus = { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical', code: 'inactive' }] };
      }
      r.verificationStatus = { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-verification', code: 'refuted', display: 'Refuted' }] };
    }
    preserved.set(rt, (preserved.get(rt) ?? 0) + 1);
  }
  return { preserved, unmatched };
}

/** Add canonical LOINC alias codings to vital-signs Observations while keeping raw provider codings intact. */
export function normalizeVitalLoincAliases(resources: Record<string, unknown>[]): Map<string, { toCode: string; count: number }> {
  const aliased = new Map<string, { toCode: string; count: number }>();
  for (const r of resources) {
    if (r.resourceType !== 'Observation') continue;
    const code = r.code as { coding?: Record<string, unknown>[] } | undefined;
    if (!Array.isArray(code?.coding)) continue;
    const existingLoinc = new Set(
      code.coding.filter((c) => c?.system === LOINC_SYSTEM && typeof c.code === 'string').map((c) => String(c.code))
    );
    for (const loinc of [...existingLoinc]) {
      const canonical = VITAL_LOINC_ALIASES[loinc];
      if (!canonical || existingLoinc.has(canonical.code)) continue;
      code.coding.push({ system: LOINC_SYSTEM, code: canonical.code, display: canonical.display });
      existingLoinc.add(canonical.code);
      const cur = aliased.get(loinc);
      aliased.set(loinc, { toCode: canonical.code, count: (cur?.count ?? 0) + 1 });
    }
  }
  return aliased;
}
