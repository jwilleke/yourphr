/**
 * CCR documents (Continuity of Care Record, ASTM E2369) read into the same
 * FHIR records as the C-CDA import (yourphr#941). Pure: no database, no
 * network, no logging. Only what the document states is imported: codes are
 * never guessed, and a date given as free text stays text.
 */
import { createHash } from 'node:crypto';
import { mapCcdaSystemToFhir } from '@medplum/ccda';

type Json = Record<string, unknown>;
interface Concept {
  text?: string;
  coding?: Json[];
}
interface X {
  qname: string;
  name: string;
  ns: string;
  parent?: X;
  bindings?: Map<string, string>;
  children: X[];
  content: (X | string)[];
}

export type CcrResult =
  | { ok: true; resources: Json[]; partial?: string }
  | { ok: false; reason: string };

const CCR_NS = 'urn:astm-org:CCR';
const ENTITIES = new Map([['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"]]);

function decodeEntities(s: string): string {
  return s.replace(/&(?:#([0-9]+)|#x([0-9a-fA-F]+)|([A-Za-z_][\w.-]*));|&/g, (_m, dec?: string, hex?: string, named?: string) => {
    if (named) {
      const value = ENTITIES.get(named);
      if (value === undefined) throw new Error('unknown entity');
      return value;
    }
    if (dec !== undefined || hex !== undefined) {
      const n = dec !== undefined ? Number(dec) : parseInt(hex ?? '', 16);
      if (!Number.isInteger(n) || n < 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) throw new Error('invalid character');
      return String.fromCodePoint(n);
    }
    throw new Error('invalid entity');
  });
}

const element = (qname: string): X => ({ qname, name: qname.slice(qname.indexOf(':') + 1), ns: '', children: [], content: [] });

function matchPattern(pattern: RegExp, text: string, start = 0): RegExpMatchArray | null {
  return (start === 0 ? text : text.slice(start)).match(pattern);
}

/** A strict, linear XML reader. Document type declarations are refused, so no external or custom entity is read. */
function parseXmlDocument(xml: string): X {
  const top = element('');
  const stack: X[] = [top];
  let at = xml.charCodeAt(0) === 0xfeff ? 1 : 0;
  const fail = (): never => { throw new Error('not well-formed'); };

  while (at < xml.length) {
    const parent = stack[stack.length - 1] ?? fail();
    const lt = xml.indexOf('<', at);
    const endText = lt < 0 ? xml.length : lt;
    if (endText > at) {
      const raw = xml.slice(at, endText);
      if (parent === top) {
        if (raw.trim() !== '') fail();
      } else parent.content.push(decodeEntities(raw));
      at = endText;
      if (lt < 0) break;
    }
    const skip = (open: string, close: string, cdata = false): boolean => {
      if (!xml.startsWith(open, at)) return false;
      const end = xml.indexOf(close, at + open.length);
      if (end < 0) fail();
      if (cdata) {
        if (parent === top) fail();
        parent.content.push(xml.slice(at + open.length, end));
      }
      at = end + close.length;
      return true;
    };
    if (skip('<!--', '-->') || skip('<![CDATA[', ']]>', true) || skip('<?', '?>')) continue;
    if (xml.startsWith('<!', at)) fail();

    let end = at + 1;
    let quote = '';
    for (; end < xml.length; end++) {
      const c = xml[end]!;
      if (quote) {
        if (c === quote) quote = '';
      } else if (c === '"' || c === "'") quote = c;
      else if (c === '>') break;
      else if (c === '<') fail();
    }
    if (end >= xml.length) fail();
    const tag = xml.slice(at + 1, end);
    at = end + 1;

    if (tag.startsWith('/')) {
      const name = tag.slice(1).trim();
      if (parent === top || parent.qname !== name) fail();
      stack.pop();
      continue;
    }
    const m = matchPattern(/^([^\s<>/=!?'"]+)/, tag);
    if (!m || parent === top && top.children.length > 0) return fail();
    const node = element(m![1]!);
    let rest = tag.slice(m![0].length);
    const self = rest.endsWith('/');
    if (self) rest = rest.slice(0, -1);
    const attrs = new Map<string, string>();
    const attr = /^(\s+)([^\s=<>/!?'"]+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/;
    let p = 0;
    while (p < rest.length) {
      if (rest.slice(p).trim() === '') break;
      const a = matchPattern(attr, rest, p);
      if (!a || attrs.has(a[2]!)) return fail();
      attrs.set(a[2]!, decodeEntities(a[3] ?? a[4] ?? ''));
      p += a[0].length;
    }
    for (const [k, v] of attrs) {
      if (k === 'xmlns' || k.startsWith('xmlns:')) {
        node.bindings ??= new Map();
        node.bindings.set(k === 'xmlns' ? '' : k.slice(6), v);
      }
    }
    node.parent = parent;
    const colon = node.qname.indexOf(':');
    const prefix = colon < 0 ? '' : node.qname.slice(0, colon);
    for (let cur: X | undefined = node; cur && cur !== top; cur = cur.parent) {
      const bound = cur.bindings?.get(prefix);
      if (bound !== undefined) { node.ns = bound; break; }
    }
    if (prefix && !node.ns && prefix !== 'xml') fail();
    parent.children.push(node);
    parent.content.push(node);
    if (!self) stack.push(node);
  }
  if (stack.length !== 1 || top.children.length !== 1) fail();
  return top.children[0] ?? fail();
}

const kids = (x: X | undefined, name: string): X[] => x ? x.children.filter((c) => c.name === name && c.ns === x.ns) : [];

function all(x: X | undefined, path: string): X[] {
  if (!x) return [];
  if (!path) return [x];
  let found = [x];
  for (const part of path.split('/')) found = found.flatMap((n) => kids(n, part));
  return found;
}
const one = (x: X | undefined, path: string): X | undefined => all(x, path)[0];

function words(x: X | undefined): string {
  if (!x) return '';
  const out: string[] = [];
  const stack: (X | string)[] = [x];
  while (stack.length > 0) {
    const n = stack.pop()!;
    if (typeof n === 'string') out.push(n);
    else for (let i = n.content.length - 1; i >= 0; i--) {
      const c = n.content[i]!;
      if (typeof c === 'string' || c.ns === x.ns) stack.push(c);
    }
  }
  return out.join('').trim();
}
const val = (x: X | undefined, path: string): string => words(one(x, path));

/** Exact names CCR states for a coding system, translated to the FHIR URI of that same system. */
const SYSTEMS = new Map<string, string>([
  ['loinc', 'http://loinc.org'],
  ['snomed', 'http://snomed.info/sct'],
  ['snomed ct', 'http://snomed.info/sct'],
  ['snomed-ct', 'http://snomed.info/sct'],
  ['snomedct', 'http://snomed.info/sct'],
  ['rxnorm', 'http://www.nlm.nih.gov/research/umls/rxnorm'],
  ['icd9-cm', 'http://hl7.org/fhir/sid/icd-9-cm'],
  ['icd-9-cm', 'http://hl7.org/fhir/sid/icd-9-cm'],
  ['icd9', 'http://hl7.org/fhir/sid/icd-9'],
  ['icd-9', 'http://hl7.org/fhir/sid/icd-9'],
  ['icd10-cm', 'http://hl7.org/fhir/sid/icd-10-cm'],
  ['icd-10-cm', 'http://hl7.org/fhir/sid/icd-10-cm'],
  ['icd10', 'http://hl7.org/fhir/sid/icd-10'],
  ['icd-10', 'http://hl7.org/fhir/sid/icd-10'],
  ['icd10-pcs', 'http://www.cms.gov/Medicare/Coding/ICD10'],
  ['cvx', 'http://hl7.org/fhir/sid/cvx'],
  ['ndc', 'http://hl7.org/fhir/sid/ndc'],
  ['cpt', 'http://www.ama-assn.org/go/cpt'],
  ['cpt-4', 'http://www.ama-assn.org/go/cpt'],
  ['ucum', 'http://unitsofmeasure.org']
]);

function codingSystem(stated: string): string {
  const known = SYSTEMS.get(stated.toLowerCase());
  if (known) return known;
  const oid = stated.startsWith('urn:oid:') ? stated.slice(8) : stated;
  if (/^\d+(\.\d+)+$/.test(oid)) return mapCcdaSystemToFhir(oid) ?? `urn:oid:${oid}`;
  return stated;
}

function concept(x: X | undefined): Concept | undefined {
  if (!x) return undefined;
  const text = val(x, 'Text');
  const coding: Json[] = [];
  for (const c of kids(x, 'Code')) {
    const code = val(c, 'Value');
    if (!code) continue;
    const system = val(c, 'CodingSystem');
    const version = val(c, 'Version');
    coding.push({ code, ...(system ? { system: codingSystem(system) } : {}), ...(version ? { version } : {}) });
  }
  if (!text && coding.length === 0) return undefined;
  return { ...(coding.length ? { coding } : {}), ...(text ? { text } : {}) };
}

const conceptText = (c: Concept | undefined): string => c?.text ?? c?.coding?.map((k) => String(k.code)).join(', ') ?? '';

const DECIMAL = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;

function quantityOf(value: string, unit: string): Json | undefined {
  if (DECIMAL.test(value) && Number.isFinite(Number(value))) return { value: Number(value), ...(unit ? { unit } : {}) };
  const cmp = matchPattern(/^(<=|>=|<|>)\s*(.+)$/, value);
  if (cmp && DECIMAL.test(cmp[2]!) && Number.isFinite(Number(cmp[2]))) {
    return { value: Number(cmp[2]), comparator: cmp[1], ...(unit ? { unit } : {}) };
  }
  return undefined;
}
const measure = (q: X | undefined): string => [val(q, 'Value'), val(q, 'Units/Unit')].filter(Boolean).join(' ');

interface When {
  date?: string;
  period?: { start?: string; end?: string };
  text: string;
  kind: string;
}

/** Only an ISO date the document states becomes a date. A time without a zone keeps its day, as in C-CDA. */
function isoDate(s: string): { date?: string; truncated?: boolean } {
  const m = matchPattern(/^(\d{4})(?:-(\d{2})(?:-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?)?)?$/, s);
  if (!m) return {};
  const year = Number(m[1]);
  if (year <= 1) return {};
  if (m[2]) {
    const month = Number(m[2]);
    if (month < 1 || month > 12) return {};
    if (m[3]) {
      const day = Number(m[3]);
      const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
      const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!;
      if (day < 1 || day > days) return {};
    }
  }
  if (m[4]) {
    if (Number(m[4]) > 23 || Number(m[5]) > 59 || Number(m[6] ?? 0) > 59) return {};
    if (!m[7]) return { date: s.slice(0, 10), truncated: true };
    const zone = m[7];
    if (zone !== 'Z') {
      const h = Number(zone.slice(1, 3));
      const min = Number(zone.slice(4, 6));
      if (h > 14 || min > 59 || (h === 14 && min !== 0)) return {};
    }
    // FHIR requires seconds in a dateTime.
    if (m[6] === undefined) {
      const minute = s.slice(0, 16);
      return { date: `${minute}:00${zone}`, truncated: true };
    }
  }
  return { date: s };
}

function when(x: X | undefined): When | undefined {
  if (!x) return undefined;
  const kind = val(x, 'Type/Text');
  const exact = one(x, 'ExactDateTime');
  if (exact) {
    const text = words(exact);
    if (!text) return undefined;
    const { date } = isoDate(text);
    return { ...(date ? { date } : {}), text, kind };
  }
  const approx = one(x, 'ApproximateDateTime');
  if (approx) {
    const text = conceptText(concept(approx));
    return text ? { text, kind } : undefined;
  }
  const age = one(x, 'Age');
  if (age) {
    const text = measure(age);
    return text ? { text: `age ${text}`, kind } : undefined;
  }
  const range = one(x, 'DateTimeRange');
  if (range) {
    const begin = when(one(range, 'BeginRange'));
    const end = when(one(range, 'EndRange'));
    if (!begin && !end) return undefined;
    const text = [begin ? `from ${begin.text}` : '', end ? `to ${end.text}` : ''].filter(Boolean).join(' ');
    if ((!begin || begin.date) && (!end || end.date)) {
      return { period: { ...(begin?.date ? { start: begin.date } : {}), ...(end?.date ? { end: end.date } : {}) }, text, kind };
    }
    return { text, kind };
  }
  const direct = x.children.length === 0 ? words(x) : '';
  return direct ? { text: direct, kind } : undefined;
}

function note(r: Json, text: string): void {
  if (!text) return;
  if (!Array.isArray(r.note)) r.note = [];
  (r.note as Json[]).push({ text });
}
function rangeChanged(w: When): boolean {
  if (!w.period) return false;
  const normalized = [w.period.start ? 'from ' + w.period.start : '', w.period.end ? 'to ' + w.period.end : ''].filter(Boolean).join(' ');
  return normalized !== w.text;
}
const dateText = (w: When): string => `${w.kind || 'Date'}: ${w.text}`;

/** Put one date on a record; whatever cannot be a FHIR date is kept as text. */
function setDate(r: Json, prefix: 'onset' | 'abatement' | 'effective' | 'occurrence' | 'performed', w: When): void {
  if (w.date) {
    r[`${prefix}DateTime`] = w.date;
    // Keep the original time when its zone was missing.
    if (w.date !== w.text) note(r, dateText(w));
    return;
  }
  if (w.period) {
    if (prefix === 'occurrence') r.occurrenceString = w.text;
    else r[`${prefix}Period`] = w.period;
    // A range whose times lost their zone is also kept in its original words.
    if (prefix !== 'occurrence' && rangeChanged(w)) note(r, dateText(w));
    return;
  }
  if (prefix === 'effective') note(r, dateText(w));
  else r[`${prefix}String`] = w.text;
}

function dates(r: Json, e: X, prefix: 'onset' | 'effective' | 'occurrence' | 'performed', fallback?: X): void {
  let source = kids(e, 'DateTime');
  if (source.length === 0 && fallback) source = kids(fallback, 'DateTime');
  let used = false;
  for (const d of source) {
    const w = when(d);
    if (!w) continue;
    const kind = w.kind.toLowerCase();
    if (prefix === 'onset') {
      if (['resolved', 'resolution', 'abatement', 'end', 'end date'].includes(kind) && !hasChoice(r, 'abatement')) {
        setDate(r, 'abatement', w);
        continue;
      }
      if (['recorded', 'recorded date', 'documented'].includes(kind)) {
        if (w.date && !r.recordedDate) {
          r.recordedDate = w.date;
          if (w.date !== w.text) note(r, dateText(w));
        } else note(r, dateText(w));
        continue;
      }
    }
    if (!used) {
      setDate(r, prefix, w);
      used = true;
    } else note(r, dateText(w));
  }
}
const hasChoice = (r: Json, prefix: string): boolean => Object.keys(r).some((k) => k.startsWith(prefix));

const map = (entries: Record<string, string>): Map<string, string> => new Map(Object.entries(entries));
const COMMON_STATUS = {
  'entered-in-error': 'entered-in-error',
  'entered in error': 'entered-in-error',
  completed: 'completed',
  complete: 'completed',
  cancelled: 'cancelled',
  canceled: 'cancelled',
  stopped: 'stopped',
  discontinued: 'stopped'
};
const MED_STATUS = map({ ...COMMON_STATUS, active: 'active', current: 'active', 'on hold': 'on-hold', 'on-hold': 'on-hold', draft: 'draft', unknown: 'unknown' });
const OBS_STATUS = map({
  registered: 'registered', preliminary: 'preliminary', final: 'final', completed: 'final',
  amended: 'amended', corrected: 'corrected', cancelled: 'cancelled', canceled: 'cancelled',
  'entered-in-error': 'entered-in-error', 'entered in error': 'entered-in-error', unknown: 'unknown'
});
const PROC_STATUS = map({
  ...COMMON_STATUS, preparation: 'preparation', active: 'in-progress', 'in progress': 'in-progress',
  'in-progress': 'in-progress', 'not done': 'not-done', 'not-done': 'not-done',
  'on hold': 'on-hold', 'on-hold': 'on-hold', unknown: 'unknown'
});

function requiredStatus(r: Json, e: X | undefined, statuses: Map<string, string>, fallback?: X): string {
  const source = one(e, 'Status') ?? one(fallback, 'Status');
  if (!source) return 'unknown';
  const text = val(source, 'Text');
  const mapped = statuses.get(text.toLowerCase());
  if (mapped) return mapped;
  const stated = conceptText(concept(source));
  if (stated) note(r, `Status: ${stated}`);
  return 'unknown';
}

function clinicalStatus(r: Json, e: X, system: string, allowed: string[]): void {
  const source = one(e, 'Status');
  if (!source) return;
  const text = val(source, 'Text');
  const key = text.toLowerCase();
  if (allowed.includes(key)) r.clinicalStatus = { coding: [{ system, code: key }], text };
  else {
    const stated = conceptText(concept(source));
    if (stated) note(r, `Status: ${stated}`);
  }
}

const hash = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 24);

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as Json).sort().filter((k) => k !== 'id').map((k) => `${JSON.stringify(k)}:${k === 'reference' ? '""' : canonical((v as Json)[k])}`).join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

function patientOf(root: X, xml: string): { patient: Json; notes: Json[] } {
  const link = val(root, 'Patient/ActorID');
  const actors = all(root, 'Actors/Actor');
  const actor = link ? actors.find((a) => val(a, 'ActorObjectID') === link) : undefined;
  const ids = kids(actor, 'IDs').filter((i) => val(i, 'ID'));
  const first = ids[0];
  // The sender scopes the patient's identifier, when the document names one.
  const from = val(root, 'From/ActorLink/ActorID');
  const sender = from ? actors.find((a) => val(a, 'ActorObjectID') === from) : undefined;
  const senderName = val(sender, 'Organization/Name') || val(sender, 'InformationSystem/Name') || val(sender, 'IDs/ID');
  const seed = first ? `ccr|${senderName}|${val(first, 'Type/Text')}|${val(first, 'ID')}` : xml;
  const patient: Json = {
    resourceType: 'Patient',
    id: `ccr-${createHash('sha1').update(seed, 'utf8').digest('hex').slice(0, 16)}`
  };
  if (ids.length) {
    patient.identifier = ids.map((i) => ({
      value: val(i, 'ID'),
      ...(concept(one(i, 'Type')) ? { type: concept(one(i, 'Type')) } : {})
    }));
  }
  const person = one(actor, 'Person');
  const names: Json[] = [];
  for (const [kind, use] of [['CurrentName', 'official'], ['BirthName', 'old']] as const) {
    for (const n of all(person, `Name/${kind}`)) {
      const given = [...kids(n, 'Given'), ...kids(n, 'Middle')].map(words).filter(Boolean);
      const family = val(n, 'Family');
      const prefix = kids(n, 'Title').map(words).filter(Boolean);
      const suffix = kids(n, 'Suffix').map(words).filter(Boolean);
      const text = val(n, 'DisplayName');
      if (given.length || family || text) {
        names.push({
          use,
          ...(text ? { text } : {}),
          ...(family ? { family } : {}),
          ...(given.length ? { given } : {}),
          ...(prefix.length ? { prefix } : {}),
          ...(suffix.length ? { suffix } : {})
        });
      }
      // The current name is enough when the document gives one.
      if (kind === 'CurrentName' && names.length > 0) break;
    }
    if (names.length > 0) break;
  }
  if (names.length) patient.name = names;
  const notes: Json[] = [];
  const birth = when(one(person, 'DateOfBirth'));
  if (birth?.date) {
    patient.birthDate = birth.date.slice(0, birth.date.length > 10 ? 10 : birth.date.length);
    if (birth.text !== patient.birthDate) notes.push({ text: `Date of birth: ${birth.text}` });
  } else if (birth) notes.push({ text: `Date of birth: ${birth.text}` });
  const gender = concept(one(person, 'Gender'));
  if (gender) {
    const g = new Map([['male', 'male'], ['m', 'male'], ['female', 'female'], ['f', 'female'], ['other', 'other'], ['unknown', 'unknown']]).get((gender.text ?? '').toLowerCase());
    if (g) patient.gender = g;
    else notes.push({ text: `Gender: ${conceptText(gender)}` });
  }
  const addresses: Json[] = [];
  for (const a of kids(actor, 'Address')) {
    const line = [val(a, 'Line1'), val(a, 'Line2')].filter(Boolean);
    const address: Json = {
      ...(line.length ? { line } : {}),
      ...(val(a, 'City') ? { city: val(a, 'City') } : {}),
      ...(val(a, 'State') ? { state: val(a, 'State') } : {}),
      ...(val(a, 'PostalCode') ? { postalCode: val(a, 'PostalCode') } : {}),
      ...(val(a, 'Country') ? { country: val(a, 'Country') } : {})
    };
    if (Object.keys(address).length) addresses.push(address);
  }
  if (addresses.length) patient.address = addresses;
  const telecom: Json[] = [];
  for (const [tag, path, system] of [['Telephone', 'Value', 'phone'], ['EMail', '', 'email']] as const) {
    for (const t of kids(actor, tag)) {
      const value = path ? val(t, path) : (val(t, 'Value') || words(t));
      if (value) telecom.push({ system, value });
    }
  }
  if (telecom.length) patient.telecom = telecom;
  return { patient, notes };
}

function dosage(e: X, r: Json): Json[] {
  const out: Json[] = [];
  for (const d of all(e, 'Directions/Direction')) {
    const item: Json = {};
    const text = conceptText(concept(one(d, 'Description')));
    if (text) item.text = text;
    const route = concept(one(d, 'Route'));
    const site = concept(one(d, 'Site'));
    const method = concept(one(d, 'DeliveryMethod'));
    if (route) item.route = route;
    if (site) item.site = site;
    if (method) item.method = method;
    const dose = one(d, 'Dose');
    if (dose) {
      const q = quantityOf(val(dose, 'Value'), val(dose, 'Units/Unit'));
      if (q) item.doseAndRate = [{ doseQuantity: q }];
      else if (measure(dose)) note(r, `Dose: ${measure(dose)}`);
    }
    const timing = [measure(one(d, 'Frequency')), measure(one(d, 'Duration')) ? `duration: ${measure(one(d, 'Duration'))}` : '']
      .filter(Boolean);
    if (measure(one(d, 'Frequency'))) timing[0] = `frequency: ${measure(one(d, 'Frequency'))}`;
    if (timing.length) item.timing = { code: { text: timing.join('; ') } };
    if (Object.keys(item).length) out.push(item);
  }
  const instructions = all(e, 'PatientInstructions/Instruction').map((i) => conceptText(concept(i)) || words(i)).filter(Boolean);
  if (instructions.length) {
    if (out.length) out[0]!.patientInstruction = instructions.join('; ');
    else out.push({ patientInstruction: instructions.join('; ') });
  }
  return out;
}

function productOf(e: X): Concept | undefined {
  return concept(one(e, 'Product/ProductName')) ?? concept(one(e, 'Product/BrandName'));
}

const SUPPORTED = new Map([
  ['Problems', 'Problem'],
  ['Medications', 'Medication'],
  ['Alerts', 'Alert'],
  ['Results', 'Result'],
  ['Immunizations', 'Immunization'],
  ['Procedures', 'Procedure']
]);
const OTHER_SECTIONS = new Set([
  'Payers', 'AdvanceDirectives', 'Support', 'FunctionalStatus', 'FamilyHistory', 'SocialHistory',
  'Encounters', 'VitalSigns', 'MedicalEquipment', 'HealthCareProviders', 'PlanOfCare'
]);

/** Read a CCR document. `original` keeps the file's own bytes (a byte-order mark, another encoding) in the DocumentReference. */
export function readCcr(xml: string, original?: Uint8Array, filename?: string): CcrResult {
  let root: X;
  try {
    root = parseXmlDocument(xml);
  } catch {
    return { ok: false, reason: 'CCR, but not well-formed XML or contains an unsupported document type declaration. Download the records again from your provider and import the new file.' };
  }
  if (root.name !== 'ContinuityOfCareRecord' || (root.ns !== CCR_NS && root.ns !== '')) {
    return { ok: false, reason: 'not a CCR document' };
  }
  if (!one(root, 'Body')) return { ok: false, reason: 'CCR, but no Body in it. Download the records again and import the new file.' };

  try {
    return convert(root, xml, original ?? Buffer.from(xml, 'utf8'), filename);
  } catch {
    return { ok: false, reason: 'CCR, but it could not be converted. Download the records again and import the new file.' };
  }
}

function convert(root: X, xml: string, bytes: Uint8Array, filename?: string): CcrResult {
  const { patient, notes: patientNotes } = patientOf(root, xml);
  const patientId = String(patient.id);
  const subject = { reference: `Patient/${patientId}` };
  const resources: Json[] = [patient];
  const used = new Set<string>();
  const skipped = new Map<string, number>();
  const skip = (what: string, n = 1): void => { skipped.set(what, (skipped.get(what) ?? 0) + n); };

  const add = (r: Json, e?: X, extraId?: string): Json => {
    const type = String(r.resourceType);
    const stated = e ? val(e, 'CCRDataObjectID') : '';
    if (stated) r.identifier = [{ value: stated }];
    const key = extraId ?? (stated ? `id:${stated}` : `content:${canonical(r)}`);
    let id = `ccr-${hash(`${patientId}\u0000${type}\u0000${key}`)}`;
    for (let n = 2; used.has(`${type}/${id}`); n++) id = `ccr-${hash(`${patientId}\u0000${type}\u0000${key}\u0000${n}`)}`;
    used.add(`${type}/${id}`);
    r.id = id;
    resources.push(r);
    return r;
  };
  const ref = (r: Json): Json => ({ reference: `${String(r.resourceType)}/${String(r.id)}` });

  const observation = (e: X, parent?: X): Json | undefined => {
    const code = concept(one(e, 'Description'));
    if (!code) return undefined;
    const r: Json = { resourceType: 'Observation', status: 'unknown', subject, code };
    r.status = requiredStatus(r, e, OBS_STATUS, parent);
    r.category = [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'laboratory' }] }];
    dates(r, e, 'effective', parent);
    kids(e, 'TestResult').forEach((t, i) => {
      const value = val(t, 'Value');
      const unit = val(t, 'Units/Unit');
      const description = concept(one(t, 'Description'));
      const ownCodes = concept({ ...t, children: kids(t, 'Code'), content: [] });
      const combined = [description, ownCodes].filter((x): x is Concept => x !== undefined);
      const coding = combined.flatMap((x) => x.coding ?? []);
      const coded: Concept | undefined = combined.length ? {
        ...(coding.length ? { coding } : {}),
        ...(description?.text ? { text: description.text } : {})
      } : undefined;
      const measured = [value, unit].filter(Boolean).join(' ');
      if (i > 0) {
        note(r, 'Additional result: ' + [measured, description ? conceptText(description) : ''].filter(Boolean).join('; '));
        return;
      }
      const q = quantityOf(value, unit);
      if (q) r.valueQuantity = q;
      else if (value) r.valueString = measured;
      else if (coded) r.valueCodeableConcept = coded;
      else if (unit) note(r, 'Unit: ' + unit);
      if (value && description && conceptText(description) !== value) note(r, 'Result description: ' + conceptText(description));
      if (ownCodes && (value || !coded)) r.extension = [{ url: 'urn:astm-org:CCR:TestResult', valueCodeableConcept: ownCodes }];
    });
    const flags = kids(e, 'Flag').map(concept).filter((c): c is Concept => c !== undefined);
    if (flags.length) r.interpretation = flags;
    const ranges: Json[] = [];
    for (const n of [...all(e, 'NormalResult/Normal'), ...kids(e, 'NormalResultValues')]) {
      const text = [measure(n), conceptText(concept(one(n, 'Description')))].filter(Boolean).join('; ');
      if (text) ranges.push({ text });
    }
    if (ranges.length) r.referenceRange = ranges;
    return r;
  };

  const body = one(root, 'Body')!;
  for (const section of body.children.filter((c) => c.ns === root.ns)) {
    const entryName = SUPPORTED.get(section.name);
    if (!entryName) {
      const count = section.children.filter((c) => c.ns === root.ns && c.name !== 'CCRDataObjectID' && c.name !== 'Source' && c.name !== 'DateTime' && c.name !== 'IDs' && c.name !== 'Description' && c.name !== 'CommentID').length;
      if (OTHER_SECTIONS.has(section.name)) skip(section.name, Math.max(count, 1));
      else skip('other sections', Math.max(count, 1));
      continue;
    }
    for (const e of section.children.filter((c) => c.ns === root.ns)) {
      if (e.name !== entryName) {
        if (!['CCRDataObjectID', 'Source', 'DateTime', 'IDs', 'Description', 'Type', 'Status', 'CommentID'].includes(e.name)) skip(section.name);
        continue;
      }
      const description = concept(one(e, 'Description'));
      let r: Json | undefined;
      switch (section.name) {
        case 'Problems': {
          if (!description) break;
          r = { resourceType: 'Condition', subject, code: description };
          clinicalStatus(r, e, 'http://terminology.hl7.org/CodeSystem/condition-clinical', ['active', 'recurrence', 'relapse', 'inactive', 'remission', 'resolved']);
          dates(r, e, 'onset');
          break;
        }
        case 'Medications': {
          const medication = productOf(e) ?? description;
          if (!medication) break;
          r = { resourceType: 'MedicationRequest', status: 'unknown', intent: 'order', medicationCodeableConcept: medication, subject };
          r.status = requiredStatus(r, e, MED_STATUS);
          const brand = concept(one(e, 'Product/BrandName'));
          if (brand && conceptText(brand) !== conceptText(medication)) note(r, `Brand: ${conceptText(brand)}`);
          for (const s of all(e, 'Product/Strength')) if (measure(s)) note(r, `Strength: ${measure(s)}`);
          const form = concept(one(e, 'Product/Form'));
          if (form) note(r, `Form: ${conceptText(form)}`);
          const ds = dosage(e, r);
          if (ds.length) r.dosageInstruction = ds;
          let dated = false;
          for (const d of kids(e, 'DateTime')) {
            const w = when(d);
            if (!w) continue;
            if (!dated && (w.date || w.period)) {
              r.dispenseRequest = { validityPeriod: w.period ?? { start: w.date } };
              dated = true;
              if (w.date && w.date !== w.text) note(r, dateText(w));
              if (w.period) {
                const expected = [w.period.start ? `from ${w.period.start}` : '', w.period.end ? `to ${w.period.end}` : ''].filter(Boolean).join(' ');
                if (expected !== w.text) note(r, dateText(w));
              }
            } else note(r, dateText(w));
          }
          break;
        }
        case 'Alerts': {
          const type = concept(one(e, 'Type'));
          const typeText = (type?.text ?? '').toLowerCase();
          const allergy = /allerg/.test(typeText);
          const intolerance = /intoleran/.test(typeText);
          // An untyped alert is an allergy only when it names an agent; otherwise it may be any warning.
          if (!type && !one(e, 'Agent')) {
            skip('Alerts other than allergies');
            continue;
          }
          if (type && !allergy && !intolerance && !/adverse/.test(typeText)) {
            skip('Alerts other than allergies');
            continue;
          }
          const agent = concept(one(e, 'Agent/Product/ProductName'))
            ?? concept(one(e, 'Agent/EnvironmentalAgents/EnvironmentalAgent/Description'));
          const code = description ?? agent;
          if (!code) break;
          r = { resourceType: 'AllergyIntolerance', patient: subject, code };
          if (allergy) r.type = 'allergy';
          else if (intolerance) r.type = 'intolerance';
          clinicalStatus(r, e, 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical', ['active', 'inactive', 'resolved']);
          if (agent && description && canonical(agent) !== canonical(description)) note(r, `Agent: ${conceptText(agent)}`);
          // AllergyIntolerance has no abatement field: only onset and recorded dates are set.
          for (const d of kids(e, 'DateTime')) {
            const w = when(d);
            if (!w) continue;
            const kind = w.kind.toLowerCase();
            if (['recorded', 'recorded date', 'documented'].includes(kind) && w.date && !r.recordedDate) {
              r.recordedDate = w.date;
              if (w.date !== w.text) note(r, dateText(w));
            } else if (!hasChoice(r, 'onset') && !['resolved', 'resolution', 'abatement', 'end', 'end date', 'recorded', 'recorded date', 'documented'].includes(kind)) {
              setDate(r, 'onset', w);
            } else note(r, dateText(w));
          }
          const reactions: Json[] = [];
          for (const reaction of kids(e, 'Reaction')) {
            const manifestation = concept(one(reaction, 'Description'));
            const severity = conceptText(concept(one(reaction, 'Severity')));
            if (manifestation) {
              const sev = severity.toLowerCase();
              reactions.push({
                manifestation: [manifestation],
                ...(['mild', 'moderate', 'severe'].includes(sev) ? { severity: sev } : {})
              });
              if (severity && !['mild', 'moderate', 'severe'].includes(sev)) note(r, `Reaction severity: ${severity}`);
            } else if (severity) note(r, `Reaction severity: ${severity}`);
          }
          if (reactions.length) r.reaction = reactions;
          break;
        }
        case 'Immunizations': {
          const vaccine = productOf(e) ?? description;
          if (!vaccine) break;
          r = { resourceType: 'Immunization', vaccineCode: vaccine, patient: subject };
          const status = concept(one(e, 'Status'));
          const s = (status?.text ?? '').toLowerCase();
          if (s === 'completed' || s === 'complete' || s === 'administered') r.status = 'completed';
          else if (s === 'not done' || s === 'not-done' || s === 'refused') r.status = 'not-done';
          else if (s === 'entered in error' || s === 'entered-in-error') r.status = 'entered-in-error';
          else {
            r._status = { extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: 'unknown' }] };
            if (status) note(r, `Status: ${conceptText(status)}`);
          }
          dates(r, e, 'occurrence');
          if (!hasChoice(r, 'occurrence')) {
            r._occurrenceDateTime = { extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: 'unknown' }] };
          }
          const direction = one(e, 'Directions/Direction');
          const route = concept(one(direction, 'Route'));
          const site = concept(one(direction, 'Site'));
          if (route) r.route = route;
          if (site) r.site = site;
          const dose = one(direction, 'Dose');
          if (dose) {
            const q = quantityOf(val(dose, 'Value'), val(dose, 'Units/Unit'));
            if (q) r.doseQuantity = q;
            else if (measure(dose)) note(r, `Dose: ${measure(dose)}`);
          }
          const directions = conceptText(concept(one(direction, 'Description')));
          if (directions) note(r, directions);
          const manufacturer = concept(one(e, 'Product/Manufacturer'));
          if (manufacturer) r.manufacturer = { display: conceptText(manufacturer) };
          break;
        }
        case 'Procedures': {
          if (!description) break;
          r = { resourceType: 'Procedure', status: 'unknown', subject, code: description };
          r.status = requiredStatus(r, e, PROC_STATUS);
          dates(r, e, 'performed');
          const sites = kids(e, 'Site').map(concept).filter((c): c is Concept => c !== undefined);
          if (sites.length) r.bodySite = sites;
          const location = kids(e, 'Locations').flatMap((l) => kids(l, 'Location')).map((l) => conceptText(concept(one(l, 'Description')))).filter(Boolean);
          if (location[0]) r.location = { display: location[0] };
          for (const extra of location.slice(1)) note(r, `Location: ${extra}`);
          const substances = kids(e, 'Substance').map(concept).filter((c): c is Concept => c !== undefined);
          if (substances.length) r.usedCode = substances;
          break;
        }
        case 'Results': {
          const tests = kids(e, 'Test');
          if (tests.length === 0) {
            r = observation(e);
            break;
          }
          const members: Json[] = [];
          for (const t of tests) {
            const o = observation(t, e);
            if (o) members.push(ref(add(o, t)));
            else skip('Results');
          }
          if (description) {
            const panel: Json = {
              resourceType: 'Observation',
              status: 'unknown',
              subject,
              code: description,
              category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'laboratory' }] }]
            };
            panel.status = requiredStatus(panel, e, OBS_STATUS);
            dates(panel, e, 'effective');
            if (members.length) panel.hasMember = members;
            add(panel, e);
          }
          continue;
        }
      }
      if (r) add(r, e);
      else skip(section.name);
    }
  }

  const docWhen = when(one(root, 'DateTime'));
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const title = filename?.split('/').pop()?.trim() || 'Continuity of Care Record';
  const docId = val(root, 'CCRDocumentObjectID');
  const purpose = conceptText(concept(one(root, 'Purpose/Description')));
  const document: Json = {
    resourceType: 'DocumentReference',
    status: 'current',
    type: { text: 'Continuity of Care Record (CCR)' },
    subject,
    ...(purpose ? { description: purpose } : {}),
    ...(docWhen?.date && docWhen.date.includes('T') ? { date: docWhen.date } : {}),
    content: [{
      attachment: {
        contentType: 'application/xml',
        data: buffer.toString('base64'),
        size: buffer.length,
        hash: createHash('sha1').update(buffer).digest('base64'),
        title,
        ...(docWhen?.date ? { creation: docWhen.date } : {})
      }
    }],
    context: { related: resources.filter((r) => r !== patient).map(ref) }
  };
  const descriptions = [
    ...(docWhen && (!docWhen.date || docWhen.date !== docWhen.text) ? [dateText(docWhen)] : []),
    ...patientNotes.map((n) => String(n.text))
  ];
  if (descriptions.length) document.description = [purpose, ...descriptions].filter(Boolean).join('; ');
  add(document, undefined, `document:${createHash('sha256').update(buffer).digest('hex')}`);
  if (docId) document.identifier = [{ value: docId }];

  const partial = skipped.size > 0
    ? `some parts were not converted (${[...skipped].map(([name, n]) => `${name}: ${n}`).join('; ')}); the original document is kept`
    : undefined;
  return { ok: true, resources, ...(partial ? { partial } : {}) };
}

/** Decode a CCR file by the encoding its XML declaration states (old archives may not be UTF-8). */
export function decodeCcr(bytes: Uint8Array): string {
  const head = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 200)).toString('latin1');
  const declared = matchPattern(/^(?:\xEF\xBB\xBF)?<\?xml[^>]*\sencoding\s*=\s*["']([A-Za-z0-9._-]+)["']/i, head)?.[1];
  if (declared) {
    try {
      return new TextDecoder(declared, { fatal: false }).decode(bytes);
    } catch {
      // An unknown encoding falls back to UTF-8, as other XML files do.
    }
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}
