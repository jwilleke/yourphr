/**
 * C-CDA documents (an Epic MyChart download, a portal's "continuity of care
 * document") read into FHIR records, in phr's own process (yourphr#939).
 *
 * Operator decision 2026-10-21: no converter service in the cluster; use
 * Medplum's C-CDA library (@medplum/ccda) and see how it does on real files.
 * Pure: no database, no network, no logging.
 *
 * Medplum gives every record a fresh random id on each conversion, so the same
 * document read twice would be stored twice. The ids are replaced here with
 * ones derived from the document, and every reference is rewritten to match:
 *
 *  - the Patient: from the document's `recordTarget/patientRole/id`, the same
 *    derivation yourPHR uses (`cdaPatientId` in src/upload/index.ts), so the
 *    same patient's documents land on one Patient;
 *  - every other record: from its own identifiers when the document gives
 *    them, otherwise from its content, both scoped to that patient. A record
 *    unchanged between two downloads keeps its id; a changed one is a new
 *    record.
 *
 * Nothing the document doesn't state is filled in (the no-guessing rule).
 * Medplum 5.2.7 keeps a date's precision and a dose without a unit; two gaps
 * remain, closed here until Medplum fixes them upstream:
 *
 *  - a time with no time zone ("20150610103000") would be stored as UTC. It is
 *    kept as its date only: the day is stated, the moment is not.
 *  - a document with no date would get the date it was imported. Its
 *    Composition says the date is unknown instead.
 *
 * Medplum also copies a C-CDA text pointer (<originalText><reference
 * value="#med9"/>) as it is into CodeableConcept.text. It is resolved here to
 * the words of the element with that ID in the section's <text> narrative
 * (yourphr#1180).
 */
import { createHash } from 'node:crypto';
import { convertCcdaToFhir, convertXmlToCcda } from '@medplum/ccda';
import type { Ccda } from '@medplum/ccda';
import { isNarrativeRefStub, NARRATIVE_REF_EXTENSION } from '../display.js';
import { applyNegations, applyOthQuantities, collectNegatedEntries, collectOthQuantities, normalizeVitalLoincAliases, VITAL_LOINC_ALIASES, type CcdaDiagnostic } from './ccdaNormalize.js';
export { VITAL_LOINC_ALIASES, type CcdaDiagnostic };

/** One kind of part the converter left out: a section template it has no mapping for, and how many of its entries were skipped. Ids only, never content. */
export interface SkippedTemplate {
  /** The section's template id, as the converter named it (an OID), or 'unrecognised' when it isn't one. */
  templateId: string;
  /** Which entries of that section were skipped: its acts or its substance administrations. */
  entryKind: 'act' | 'substance administration';
  entries: number;
}

export type CcdaResult =
  | { ok: true; resources: Record<string, unknown>[]; partial?: string; skipped?: SkippedTemplate[]; diagnostics?: CcdaDiagnostic[] }
  | { ok: false; reason: string };

/** What kind of XML this is, from its root element. Only a C-CDA is read; CCR is yourphr#941. */
export function xmlKind(text: string): 'ccda' | 'ccr' | 'xdm-metadata' | 'html' | 'other' {
  // Step over the prolog (a byte-order mark, the declaration, comments, a DOCTYPE) to the first element.
  const prolog = /^(?:\uFEFF|\s+|<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE[^>]*>)+/;
  const root = text.slice(0, 4096).replace(prolog, '').match(/^<(?:[A-Za-z_][\w.-]*:)?([A-Za-z_][\w.-]*)/)?.[1];
  if (root === 'ClinicalDocument') return 'ccda';
  if (root === 'ContinuityOfCareRecord') return 'ccr';
  if (root === 'SubmitObjectsRequest' || root === 'ProvideAndRegisterDocumentSetRequest') return 'xdm-metadata';
  // Portals save the document's printable page with an .xml name too.
  if (root?.toLowerCase() === 'html') return 'html';
  return 'other';
}

/** Read one C-CDA document. Never echoes the document's content in a reason: it is health data. */
export function readCcda(xml: string): CcdaResult {
  let ccda: Ccda;
  try {
    ccda = convertXmlToCcda(xml);
  } catch {
    return { ok: false, reason: 'C-CDA, but not well-formed XML' };
  }
  const diagnostics: CcdaDiagnostic[] = [];
  const unzonedCount = dropUnzonedTimes(ccda);
  if (unzonedCount > 0) diagnostics.push({ kind: 'unzoned-times-truncated', count: unzonedCount });
  const dischargeCount = readDischargeMedicationsAsMedications(ccda);
  if (dischargeCount > 0) diagnostics.push({ kind: 'discharge-medications-unwrapped', count: dischargeCount });
  const othRefs = collectOthQuantities(ccda);
  const negRefs = collectNegatedEntries(ccda);
  let bundle: { entry?: { resource?: unknown }[] };
  let partial: string | undefined;
  let skipped: SkippedTemplate[] | undefined;
  try {
    bundle = convertCcdaToFhir(structuredClone(ccda));
  } catch (strict) {
    // Medplum stops at the first part it has no mapping for. Read the rest, and
    // say every part that was left out (yourphr#1108): template ids and counts, never content.
    try {
      skipped = skippedTemplates(ccda, strict);
      bundle = convertCcdaToFhir(ccda, { ignoreUnsupportedSections: true });
      partial = `some parts were not converted (${skippedWords(skipped)})`;
    } catch {
      return { ok: false, reason: 'C-CDA, but it could not be converted' };
    }
  }
  const resources = (bundle.entry ?? [])
    .map((e) => e.resource)
    .filter((r): r is Record<string, unknown> => typeof r === 'object' && r !== null && typeof (r as Record<string, unknown>).resourceType === 'string');
  if (resources.length === 0) return { ok: false, reason: 'C-CDA, but no records in it' };
  if (!ccda.effectiveTime?.some((t) => typeof t['@_value'] === 'string' && t['@_value'] !== '')) { markUndated(resources); diagnostics.push({ kind: 'undated-composition', count: 1 }); }
  const othCount = applyOthQuantities(resources, othRefs);
  if (othCount > 0) diagnostics.push({ kind: 'oth-quantity-recovered', count: othCount });
  const negations = applyNegations(resources, negRefs);
  for (const [resourceType, count] of negations.preserved) diagnostics.push({ kind: 'negation-preserved', resourceType, count });
  for (const [resourceType, count] of negations.unmatched) diagnostics.push({ kind: 'negation-unmatched', resourceType, count });
  if (skipped?.length) { for (const s of skipped) diagnostics.push({ kind: 'skipped-template', templateId: s.templateId, entryKind: s.entryKind, count: s.entries }); }
  // Ids come first: they hash the record's content, and a record read before this fix must keep its id.
  const stable = withStableIds(resources, patientIdOf(ccda, xml));
  resolveNarrativeRefs(stable, narrativeTexts(xml));
  const aliased = normalizeVitalLoincAliases(stable);
  for (const [fromCode, info] of aliased) diagnostics.push({ kind: 'vital-loinc-aliased', fromCode, toCode: info.toCode, count: info.count });
  return { ok: true, resources: stable, ...(partial ? { partial } : {}), ...(skipped?.length ? { skipped } : {}), ...(diagnostics.length > 0 ? { diagnostics } : {}) };
}

/** The most unsupported templates one document is checked for; past it, the note says there may be more. */
export const MAX_SKIPPED_TEMPLATES = 25;
const UNHANDLED = /^Unhandled (act|substance administration) templateId: (.*)$/;
const OID = /^[0-9]+(\.[0-9]+){1,40}$/;

/**
 * Every section template Medplum has no mapping for, with how many entries it
 * skips (yourphr#1108). Medplum decides by the section's first template id and
 * the entry's kind (act or substance administration), and a strict conversion
 * names only the first it meets. So: convert a copy strictly, note the one it
 * names, take that section kind's entries of that kind out of the copy
 * (counting them), and convert again, until it goes through. What is converted
 * for real is not changed: that is the lenient conversion of the original.
 */
export function skippedTemplates(ccda: Ccda, firstError: unknown): SkippedTemplate[] {
  const copy = structuredClone(ccda);
  const out: SkippedTemplate[] = [];
  let error: unknown = firstError;
  for (let i = 0; i < MAX_SKIPPED_TEMPLATES; i++) {
    const m = (error instanceof Error ? error.message : '').match(UNHANDLED);
    if (!m) {
      out.push({ templateId: 'unrecognised', entryKind: 'act', entries: 0 });
      return out;
    }
    const entryKind = m[1] as SkippedTemplate['entryKind'];
    const root = m[2]!.trim();
    const key = entryKind === 'act' ? 'act' : 'substanceAdministration';
    let entries = 0;
    for (const body of copy.component?.structuredBody?.component ?? []) {
      for (const section of body.section ?? []) {
        if (section.templateId?.[0]?.['@_root'] !== root) continue;
        for (const entry of section.entry ?? []) {
          const items = (entry as Record<string, unknown>)[key];
          if (Array.isArray(items)) entries += items.length;
          delete (entry as Record<string, unknown>)[key];
        }
      }
    }
    out.push({ templateId: OID.test(root) ? root : 'unrecognised', entryKind, entries });
    // Nothing taken out means another try would fail the same way.
    if (entries === 0) return out;
    try {
      convertCcdaToFhir(structuredClone(copy));
      return out;
    } catch (next) {
      error = next;
    }
  }
  out.push({ templateId: 'more not checked', entryKind: 'act', entries: 0 });
  return out;
}

/** The skipped templates in words for the import note: ids and counts only. */
export function skippedWords(skipped: readonly SkippedTemplate[]): string {
  return skipped.map((t) => {
    if (t.templateId === 'more not checked') return `more than ${MAX_SKIPPED_TEMPLATES} kinds; the rest were not checked`;
    if (t.templateId === 'unrecognised' && t.entries === 0) return 'unsupported content';
    return `template ${t.templateId}: ${t.entries} ${t.entryKind} ${t.entries === 1 ? 'entry' : 'entries'}`;
  }).join('; ');
}

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
/** Tags that end a word, so the text on either side of one doesn't run together. */
const BLOCK_TAGS = new Set(['br', 'td', 'th', 'tr', 'item', 'li', 'list', 'paragraph', 'caption', 'table', 'thead', 'tbody', 'tfoot']);

/** Plain words from a piece of narrative markup: tags gone, basic entities decoded, spaces collapsed. */
function plainText(markup: string): string {
  const stripped = markup
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\/?([A-Za-z_][\w.:-]*)[^>]*>/g, (_m, name: string) => (BLOCK_TAGS.has(name.replace(/^.*:/, '')) ? ' ' : ''));
  const decoded = stripped.replace(/&(?:#(\d+)|#x([0-9a-fA-F]+)|([A-Za-z]+));/g, (m, dec?: string, hex?: string, named?: string) => {
    if (named) return XML_ENTITIES[named] ?? m;
    const code = dec ? Number(dec) : parseInt(hex ?? '', 16);
    return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
  });
  return decoded.replace(/\s+/g, ' ').trim();
}

/**
 * The words of every element that has an ID attribute (ID or id) inside a
 * section's <text> narrative, by that ID. An element with no words is left out.
 */
export function narrativeTexts(xml: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const block of xml.matchAll(/<((?:[\w.-]+:)?text)(?:\s[^>]*)?>([\s\S]*?)<\/\1\s*>/g)) {
    const body = block[2];
    const open: { name: string; id: string | undefined; from: number }[] = [];
    for (const tag of body.matchAll(/<(\/?)([A-Za-z_][\w.:-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g)) {
      const [whole, closing, name, attrs, selfClosing] = tag;
      if (selfClosing) continue;
      if (!closing) {
        const idMatch = attrs.match(/(?:^|\s)id\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
        open.push({ name, id: (idMatch?.[1] ?? idMatch?.[2])?.trim() || undefined, from: tag.index + whole.length });
        continue;
      }
      const at = open.map((o) => o.name).lastIndexOf(name);
      if (at < 0) continue;
      const [el] = open.splice(at);
      if (!el.id || out.has(el.id)) continue;
      const words = plainText(body.slice(el.from, tag.index));
      if (words !== '') out.set(el.id, words);
    }
  }
  return out;
}

/** The id a concept's text points at ("#med9" is "med9"), or undefined when its text is words. */
function narrativeRefId(cc: Record<string, unknown>): string | undefined {
  if (typeof cc.text === 'string' && isNarrativeRefStub(cc.text, cc)) return cc.text.trim().replace(/^#/, '');
  if (cc.text !== undefined && !(typeof cc.text === 'string' && cc.text.trim() === '')) return undefined;
  const ext = (Array.isArray(cc.extension) ? (cc.extension as Record<string, unknown>[]) : []).find((e) => e?.url === NARRATIVE_REF_EXTENSION);
  return typeof ext?.valueString === 'string' ? ext.valueString.trim().replace(/^#/, '') || undefined : undefined;
}

/**
 * A concept whose text is a pointer into the document's narrative ("#med9")
 * gets the narrative's words. When the narrative has none, a coding's display
 * is the name (the stub is dropped); with neither, the stub stays, as the
 * document gave it. Text that is words is never touched, and the extension
 * that names the pointer stays as provenance.
 */
function resolveNarrativeRefs(node: unknown, narrative: Map<string, string>): void {
  if (Array.isArray(node)) { node.forEach((n) => resolveNarrativeRefs(n, narrative)); return; }
  if (!node || typeof node !== 'object') return;
  const obj = node as Record<string, unknown>;
  const id = narrativeRefId(obj);
  if (id !== undefined) {
    const words = narrative.get(id);
    if (words) obj.text = words;
    else if ((Array.isArray(obj.coding) ? (obj.coding as Record<string, unknown>[]) : []).some((c) => typeof c?.display === 'string' && c.display.trim() !== '')) delete obj.text;
  }
  for (const v of Object.values(obj)) resolveNarrativeRefs(v, narrative);
}

const MEDICATIONS_SECTION = '2.16.840.1.113883.10.20.22.2.1.1';
const DISCHARGE_MEDICATIONS_SECTION = '2.16.840.1.113883.10.20.22.2.11.1';
const DISCHARGE_MEDICATION_ACT = '2.16.840.1.113883.10.20.22.4.35';

/**
 * Medplum has no mapping for the Discharge Medications section and picks a
 * section's mapping by its template id. Its entries are the same medication
 * activities as the Medications section's, so that section is read under the
 * Medications template id (yourphr#1092). An entry in both sections with the
 * same id is one record; one with no id and the same content stays two.
 * Each entry there is a Discharge Medication act wrapping the administration,
 * and the Medications mapping reads only the administration, so the act is
 * unwrapped to it (yourphr#1103).
 */
function readDischargeMedicationsAsMedications(ccda: Ccda): number {
  let count = 0;
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (!node || typeof node !== 'object') return;
    const obj = node as Record<string, unknown>;
    if (Array.isArray(obj.templateId)) {
      for (const t of obj.templateId as Record<string, unknown>[]) {
        if (t['@_root'] === DISCHARGE_MEDICATIONS_SECTION) { t['@_root'] = MEDICATIONS_SECTION; count += unwrapDischargeActs(obj); }
      }
    }
    for (const [k, v] of Object.entries(obj)) if (!k.startsWith('@_')) walk(v);
  };
  walk(ccda.component);
  return count;
}

/** Replace each Discharge Medication act entry in a section by the administrations nested in it. */
function unwrapDischargeActs(section: Record<string, unknown>): number {
  if (!Array.isArray(section.entry)) return 0;
  let unwrapped = 0;
  section.entry = (section.entry as Record<string, unknown>[]).map((entry) => {
    const [act] = Array.isArray(entry.act) ? (entry.act as Record<string, unknown>[]) : [];
    const isDischargeAct = Array.isArray(act?.templateId) && (act.templateId as Record<string, unknown>[]).some((t) => t['@_root'] === DISCHARGE_MEDICATION_ACT);
    if (!isDischargeAct) return entry;
    const nested = (Array.isArray(act.entryRelationship) ? (act.entryRelationship as Record<string, unknown>[]) : [])
      .flatMap((r) => (Array.isArray(r.substanceAdministration) ? (r.substanceAdministration as unknown[]) : []));
    if (nested.length > 0) { unwrapped += nested.length; return { ...entry, act: undefined, substanceAdministration: nested }; }
    return entry;
  });
  return unwrapped;
}

/** The elements that carry a point in time (HL7 TS) as `value`. */
const TIME_ELEMENTS = new Set(['effectiveTime', 'low', 'high', 'center', 'time', 'birthTime', 'deceasedTime']);
/** A timestamp with hours but no zone: YYYYMMDDHH[MM[SS[.S+]]]. */
const UNZONED_TIME = /^(\d{8})\d{2}(?:\d{2}(?:\d{2}(?:\.\d+)?)?)?$/;

/** A time stated without a time zone is kept as its date, so it is never read as UTC. */
function dropUnzonedTimes(node: unknown, key = ''): number {
  if (Array.isArray(node)) return node.reduce((sum, n) => sum + dropUnzonedTimes(n, key), 0);
  if (!node || typeof node !== 'object') return 0;
  const obj = node as Record<string, unknown>;
  let count = 0;
  if (TIME_ELEMENTS.has(key) && typeof obj['@_value'] === 'string') {
    const day = obj['@_value'].match(UNZONED_TIME)?.[1];
    if (day) { obj['@_value'] = day; count++; }
  }
  for (const [k, v] of Object.entries(obj)) if (!k.startsWith('@_')) count += dropUnzonedTimes(v, k);
  return count;
}

/** A document with no date: Composition.date is required, so it is recorded as unknown, never as today. */
function markUndated(resources: Record<string, unknown>[]): void {
  for (const r of resources) {
    if (r.resourceType !== 'Composition') continue;
    delete r.date;
    r._date = { extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: 'unknown' }] };
  }
}

/**
 * The Patient's id, as yourPHR derives it: the first `recordTarget/patientRole/id`
 * with a root or an extension, hashed; the whole document when there is none.
 */
export function patientIdOf(ccda: Ccda, xml: string): string {
  let seed = '';
  for (const id of ccda.recordTarget?.[0]?.patientRole?.id ?? []) {
    const root = id['@_root'] ?? '';
    const extension = id['@_extension'] ?? '';
    if (root !== '' || extension !== '') { seed = `${root}|${extension}`; break; }
  }
  if (seed === '') seed = xml;
  return `cda-${createHash('sha1').update(seed, 'utf8').digest('hex').slice(0, 16)}`;
}

const hash = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 24);

/** A value with keys sorted and every reference blanked, so random ids don't change it. */
function canonical(value: unknown, key = ''): string {
  if (Array.isArray(value)) return `[${value.map((v) => canonical(v)).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>).sort()
      .filter((k) => k !== 'id' && k !== 'meta')
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k], k)}`).join(',')}}`;
  }
  if (key === 'reference') return '""';
  return JSON.stringify(value) ?? 'null';
}

/** The identifiers a record states, as "system|value", or null when it states none. */
function identifierKey(resource: Record<string, unknown>): string | null {
  const ids = Array.isArray(resource.identifier) ? (resource.identifier as Record<string, unknown>[]) : [];
  const keys = ids.filter((i) => typeof i.value === 'string' && i.value !== '').map((i) => `${String(i.system ?? '')}|${String(i.value)}`).sort();
  return keys.length > 0 ? keys.join('\n') : null;
}

function withStableIds(resources: Record<string, unknown>[], patientId: string): Record<string, unknown>[] {
  const renamed = new Map<string, string>();
  const used = new Set<string>();
  let patientAssigned = false;
  for (const r of resources) {
    const type = String(r.resourceType);
    // The document's own patient (the first Patient) gets the derived id.
    let id = type === 'Patient' && !patientAssigned ? patientId : `cda-${hash(`${patientId}\u0000${type}\u0000${identifierKey(r) ?? canonical(r)}`)}`;
    // Two records with the same content in one document stay two records.
    for (let n = 2; used.has(`${type}/${id}`); n++) id = `cda-${hash(`${patientId}\u0000${type}\u0000${identifierKey(r) ?? canonical(r)}\u0000${n}`)}`;
    used.add(`${type}/${id}`);
    if (typeof r.id === 'string') renamed.set(`${type}/${r.id}`, `${type}/${id}`);
    if (type === 'Patient') patientAssigned = true;
    r.id = id;
  }
  const rewrite = (node: unknown): void => {
    if (Array.isArray(node)) { node.forEach(rewrite); return; }
    if (!node || typeof node !== 'object') return;
    const obj = node as Record<string, unknown>;
    for (const [k, v] of Object.entries(obj)) {
      if (k === 'reference' && typeof v === 'string') obj[k] = renamed.get(v) ?? v;
      else rewrite(v);
    }
  };
  resources.forEach(rewrite);
  return resources;
}
