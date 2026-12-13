/**
 * Where on the body a record says it is (yourphr#352, yourphr#1173 step 4).
 * Pure: no database, no HTML.
 *
 * The no-guessing rule (Jim, #352): a record is placed only from the body
 * site it states, never from its name. "Knee pain" with no bodySite is not
 * put on the knee; it is listed under "Whole body, or no body site recorded".
 * A side (left, right, both) is shown only when the record states it: in the
 * body site's words, an explicit SNOMED CT laterality qualifier, or an
 * ImagingStudy series' laterality. "Hip" with no side is "Side not stated",
 * never inferred.
 *
 * Read: Condition.bodySite and Procedure.bodySite (CodeableConcept[]) and
 * ImagingStudy.series[].bodySite / .laterality (Coding). A body site that is
 * stated but matches no region is kept, with its words, under "Body site
 * stated but not placed on the map", so nothing a provider sent is hidden.
 */

import { isNarrativeRefStub } from './display.js';

export type RegionId = 'head' | 'ent' | 'chest' | 'abdomen' | 'back' | 'arms' | 'legs' | 'skin';

export interface Region {
  id: RegionId;
  /** Plain words a person reads. */
  label: string;
  /** Which outline draws it: front, back, or both. Skin has no outline of its own. */
  views: readonly ('front' | 'back')[];
}

export const REGIONS: readonly Region[] = [
  { id: 'head', label: 'Head and brain', views: ['front', 'back'] },
  { id: 'ent', label: 'Eyes, ears, nose, mouth, throat and neck', views: ['front'] },
  { id: 'chest', label: 'Chest, heart, lungs and breasts', views: ['front'] },
  { id: 'abdomen', label: 'Belly and pelvis', views: ['front'] },
  { id: 'back', label: 'Back and spine', views: ['back'] },
  { id: 'arms', label: 'Shoulders, arms and hands', views: ['front', 'back'] },
  { id: 'legs', label: 'Hips, legs and feet', views: ['front', 'back'] },
  { id: 'skin', label: 'Skin', views: [] }
];
const REGION_IDS = new Set<string>(REGIONS.map((r) => r.id));
export const isRegion = (s: string): s is RegionId => REGION_IDS.has(s);
export const regionLabel = (id: RegionId): string => REGIONS.find((r) => r.id === id)!.label;

export type Side = 'left' | 'right' | 'both' | 'unstated';
export const SIDE_WORDS: Record<Side, string> = { left: 'Left', right: 'Right', both: 'Both sides', unstated: 'Side not stated' };

/**
 * Words of a stated body site, tried in this order: limbs first, so "neck of
 * femur" is a leg and "skin of the left forearm" an arm; skin last.
 */
const WORDS: readonly [RegionId, RegExp][] = [
  ['legs', /\b(hips?|thighs?|femur|femoral|knees?|patella|legs?|shins?|calf|calves|ankles?|feet|foot|toes?|heels?|lower (limb|extremit(y|ies)))\b/],
  ['arms', /\b(shoulders?|arms?|elbows?|forearms?|wrists?|hands?|fingers?|thumbs?|humerus|upper (limb|extremit(y|ies)))\b/],
  ['back', /\b(spine|spinal|vertebra[el]?|vertebral|lumbar|sacral|sacrum|coccyx|back)\b/],
  ['ent', /\b(eyes?|eyelids?|ears?|nose|nasal|sinus(es)?|throat|pharynx|pharyngeal|larynx|laryngeal|tongue|mouth|oral|teeth|tooth|gums?|tonsils?|lips?|thyroid|neck)\b/],
  ['head', /\b(head|brain|cerebral|skull|scalp|face|facial|forehead)\b/],
  ['chest', /\b(chest|thorax|thoracic|heart|cardiac|lungs?|pulmonary|breasts?|ribs?|sternum)\b/],
  ['abdomen', /\b(abdomen|abdominal|stomach|liver|hepatic|gallbladder|pancreas|bowel|intestines?|intestinal|colon|rectum|rectal|anus|anal|kidneys?|renal|bladder|pelvis|pelvic|groin|prostate|uterus|uterine|ovary|ovaries|cervix|spleen|appendix)\b/],
  ['skin', /\b(skin|cutaneous)\b/]
];

/**
 * Common SNOMED CT body structure codes, for a body site that carries a code
 * and no words. Curated, and only ever more specific than a guess: a code not
 * listed here leaves the site unplaced, with its code shown.
 */
const SNOMED_REGION: Readonly<Record<string, RegionId>> = {
  // head
  '69536005': 'head', '12738006': 'head', '89546000': 'head', '89545001': 'head',
  // eyes, ears, nose, throat, neck
  '81745001': 'ent', '117590005': 'ent', '45206002': 'ent', '54066008': 'ent', '4596009': 'ent', '123851003': 'ent', '38199008': 'ent', '69748006': 'ent', '45048000': 'ent',
  // chest
  '51185008': 'chest', '80891009': 'chest', '39607008': 'chest', '76752008': 'chest',
  // belly and pelvis
  '113345001': 'abdomen', '69695003': 'abdomen', '10200004': 'abdomen', '71854001': 'abdomen', '64033007': 'abdomen', '89837001': 'abdomen', '12921003': 'abdomen', '41216001': 'abdomen', '35039007': 'abdomen',
  // back and spine
  '421060004': 'back', '122494005': 'back', '122495006': 'back', '122496007': 'back', '77568009': 'back', '37822005': 'back',
  // arms
  '53120007': 'arms', '16982005': 'arms', '40983000': 'arms', '127949000': 'arms', '14975008': 'arms', '8205005': 'arms', '85562004': 'arms', '7569003': 'arms', '76505004': 'arms',
  // legs
  '61685007': 'legs', '29836001': 'legs', '68367000': 'legs', '72696002': 'legs', '30021000': 'legs', '344001': 'legs', '56459004': 'legs', '29707007': 'legs',
  // skin
  '39937001': 'skin'
};

/** SNOMED CT laterality qualifiers (left, right, both sides). */
const SNOMED_SIDE: Readonly<Record<string, Side>> = { '7771000': 'left', '24028007': 'right', '51440002': 'both' };
/** DICOM laterality, as ImagingStudy.series.laterality may also carry. */
const DICOM_SIDE: Readonly<Record<string, Side>> = { L: 'left', R: 'right', B: 'both' };
const SNOMED_SYSTEMS = new Set(['http://snomed.info/sct', 'urn:oid:2.16.840.1.113883.6.96']);

type Json = Record<string, unknown>;
interface Coding { system?: unknown; code?: unknown; display?: unknown }
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const obj = (v: unknown): Json | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? v as Json : undefined);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const codings = (cc: Json | undefined): Coding[] => arr(cc?.coding).map(obj).filter((c): c is Json => c !== undefined) as Coding[];

/** One stated body site, as the record says it. */
export interface StatedSite {
  /** The site in the record's own words (text, else display, else "code N"). */
  words: string;
  region?: RegionId;
  side: Side;
}

function sideOf(words: string, codes: readonly Coding[], extra?: Coding): Side {
  const said = new Set<Side>();
  for (const c of codes) {
    const s = SNOMED_SYSTEMS.has(str(c.system)) ? SNOMED_SIDE[str(c.code)] : undefined;
    if (s) said.add(s);
  }
  if (extra) {
    const code = str(extra.code);
    const s = SNOMED_SIDE[code] ?? DICOM_SIDE[code.toUpperCase()];
    if (s) said.add(s);
  }
  const w = words.toLowerCase();
  if (/\b(bilateral|both)\b/.test(w)) said.add('both');
  if (/\bleft\b/.test(w)) said.add('left');
  if (/\bright\b/.test(w)) said.add('right');
  if (said.has('both') || (said.has('left') && said.has('right'))) return 'both';
  if (said.has('left')) return 'left';
  if (said.has('right')) return 'right';
  return 'unstated';
}

function regionOf(words: string, codes: readonly Coding[]): RegionId | undefined {
  const w = words.toLowerCase();
  for (const [id, re] of WORDS) if (re.test(w)) return id;
  for (const c of codes) {
    if (!SNOMED_SYSTEMS.has(str(c.system))) continue;
    const r = SNOMED_REGION[str(c.code)];
    if (r) return r;
  }
  return undefined;
}

/** One body site from a CodeableConcept, or undefined when it states nothing. */
function fromConcept(cc: Json | undefined): StatedSite | undefined {
  if (!cc) return undefined;
  const cs = codings(cc);
  const words = (isNarrativeRefStub(cc.text, cc) ? '' : str(cc.text).trim()) || cs.map((c) => str(c.display).trim()).filter((d) => d !== '').join(', ');
  const codeWords = cs.map((c) => str(c.code)).filter((c) => c !== '');
  if (words === '' && codeWords.length === 0) return undefined;
  return { words: words || `code ${codeWords.join(', ')}`, region: regionOf(words, cs), side: sideOf(words, cs) };
}

/** One body site from an ImagingStudy series: a Coding, with the series' own laterality. */
function fromCoding(c: Json | undefined, laterality: Json | undefined): StatedSite | undefined {
  if (!c) return undefined;
  const words = str(c.display).trim();
  const code = str(c.code);
  if (words === '' && code === '') return undefined;
  const latWords = str(laterality?.display);
  return { words: words || `code ${code}`, region: regionOf(words, [c as Coding]), side: sideOf(`${words} ${latWords}`, [c as Coding], laterality as Coding | undefined) };
}

/** Every body site a record states (deduplicated by region, side and words). */
export function statedSites(resource: Json): StatedSite[] {
  const type = str(resource.resourceType);
  let sites: (StatedSite | undefined)[] = [];
  if (type === 'Condition' || type === 'Procedure') {
    sites = arr(resource.bodySite).map((x) => fromConcept(obj(x)));
  } else if (type === 'ImagingStudy') {
    sites = arr(resource.series).map(obj).map((s) => fromCoding(obj(s?.bodySite), obj(s?.laterality)));
  } else if (type === 'Observation') {
    sites = [fromConcept(obj(resource.bodySite))];
  }
  const seen = new Set<string>();
  return sites.filter((s): s is StatedSite => {
    if (!s) return false;
    const k = `${s.region ?? ''}|${s.side}|${s.words.toLowerCase()}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** The kinds the body map reads. */
export const BODY_MAP_KINDS: readonly string[] = ['Condition', 'Procedure', 'ImagingStudy'];

/** Where one record goes on the map. */
export interface BodyPlacement<T> {
  item: T;
  sites: StatedSite[];
  /** The regions its stated sites place it in (a record naming two places is in both). */
  regions: RegionId[];
}

export interface BodyMapGroups<T> {
  /** By region, in REGIONS order; a record can be in more than one. */
  byRegion: Map<RegionId, BodyPlacement<T>[]>;
  /** Stated a body site, but none matched a region. Shown with its words. */
  unplaced: BodyPlacement<T>[];
  /** Stated no body site: systemic, or not recorded. */
  noSite: BodyPlacement<T>[];
}

/** Sorts records into regions, "stated but not placed", and "no body site". */
export function groupByRegion<T>(items: readonly T[], resourceOf: (item: T) => Json): BodyMapGroups<T> {
  const byRegion = new Map<RegionId, BodyPlacement<T>[]>(REGIONS.map((r) => [r.id, []]));
  const unplaced: BodyPlacement<T>[] = [];
  const noSite: BodyPlacement<T>[] = [];
  for (const item of items) {
    const sites = statedSites(resourceOf(item));
    const regions = [...new Set(sites.map((s) => s.region).filter((r): r is RegionId => r !== undefined))];
    const p = { item, sites, regions };
    if (sites.length === 0) noSite.push(p);
    else if (regions.length === 0) unplaced.push(p);
    else for (const r of regions) byRegion.get(r)!.push(p);
  }
  return { byRegion, unplaced, noSite };
}
