/**
 * How the dashboard looks and how its tables are asked for (yourphr#1173,
 * slice 1.5 of docs/design/phr-health-dashboard.md). Pure: no database, no
 * escaping beyond what is stated (callers pass their escape function).
 *
 * Icons are Font Awesome 6, which ngdpbase already loads on every page. An
 * icon is never the only thing a person has to read: it is always beside its
 * words, and is hidden from screen readers (aria-hidden), because the words
 * say the same thing. The same set serves three formats (the Skins Factory's
 * "Adapting Iconography for Three Different Formats"):
 *
 *   A. a card header: a 28px tinted tile, the label and the count;
 *   B. a table row: a 16px icon beside the title;
 *   C. a badge (small screens and print): icon plus a short word, which
 *      print draws in black and white.
 *
 * The meaning is the same in all three; only the treatment changes.
 */
import { kindName } from './display.js';
import type { SectionId, RecordStatus, StatusBucket } from './sections.js';

type Esc = (s: string) => string;

export interface SectionStyle {
  /** Font Awesome 6 classes, e.g. "fas fa-pills". */
  icon: string;
  /** A short word for badges: "Concern", "Medication". */
  badge: string;
}

/** One icon per section. Sections not built yet fall back to the neutral folder. */
export const SECTION_STYLE: Partial<Record<SectionId, SectionStyle>> = {
  concerns: { icon: 'fas fa-heart-pulse', badge: 'Concern' },
  medications: { icon: 'fas fa-pills', badge: 'Medication' },
  allergies: { icon: 'fas fa-triangle-exclamation', badge: 'Allergy' },
  immunizations: { icon: 'fas fa-syringe', badge: 'Vaccine' },
  procedures: { icon: 'fas fa-user-doctor', badge: 'Procedure' },
  documents: { icon: 'fas fa-file-medical', badge: 'Document' },
  other: { icon: 'fas fa-folder-open', badge: 'Record' }
};
export const NEWEST_STYLE: SectionStyle = { icon: 'fas fa-clock-rotate-left', badge: 'New' };

const KIND_STYLE: Record<string, SectionStyle> = {
  Condition: SECTION_STYLE.concerns!,
  MedicationRequest: SECTION_STYLE.medications!,
  MedicationStatement: SECTION_STYLE.medications!,
  MedicationDispense: SECTION_STYLE.medications!,
  MedicationAdministration: SECTION_STYLE.medications!,
  Medication: SECTION_STYLE.medications!,
  AllergyIntolerance: SECTION_STYLE.allergies!,
  Immunization: SECTION_STYLE.immunizations!,
  DocumentReference: SECTION_STYLE.documents!,
  Observation: { icon: 'fas fa-vial', badge: 'Result' },
  DiagnosticReport: { icon: 'fas fa-vial', badge: 'Report' },
  Procedure: { icon: 'fas fa-user-doctor', badge: 'Procedure' },
  Encounter: { icon: 'fas fa-stethoscope', badge: 'Visit' },
  Coverage: { icon: 'fas fa-id-card', badge: 'Insurance' }
};

/** The icon and short word for one kind of record (Format B and C). */
export function kindStyle(resourceType: string): SectionStyle {
  const known = KIND_STYLE[resourceType];
  if (known) return known;
  const name = kindName(resourceType, 1);
  return { icon: 'fas fa-file-lines', badge: name.charAt(0).toUpperCase() + name.slice(1) };
}

/** Format A: the card header's icon tile. Decorative: the label beside it says the same. */
export const iconTile = (style: SectionStyle): string => `<span class="phr-icon-tile" aria-hidden="true"><i class="${style.icon}"></i></span>`;

/** Format B (the 16px row icon) and Format C (the badge, shown on small screens and in print). */
export function kindMarks(resourceType: string, esc: Esc): string {
  const k = kindStyle(resourceType);
  return `<span class="phr-kind"><i class="${k.icon} phr-ico-row" aria-hidden="true"></i><span class="phr-kind-badge">${esc(k.badge)}</span></span>`;
}

const PILL_ICON: Record<RecordStatus['shape'], string> = {
  active: 'fas fa-circle',
  finished: 'fas fa-circle-check',
  'ruled-out': 'fas fa-circle-xmark',
  withdrawn: 'fas fa-rotate-left',
  negative: 'fas fa-ban',
  other: 'fas fa-circle-half-stroke',
  unstated: 'far fa-circle-question'
};

/**
 * The status pill: a shape (its icon and border), a weight and the word. No
 * color carries meaning alone, and no state word is invented (the words come
 * from recordStatus, which reads only what the record states).
 */
export function pill(status: RecordStatus, esc: Esc): string {
  return `<span class="phr-pill phr-pill-${status.shape}" data-bucket="${status.bucket}"><i class="${PILL_ICON[status.shape]}" aria-hidden="true"></i><span class="phr-pill-word">${esc(status.label)}</span></span>`;
}

// ---------------------------------------------------------------------------
// Asking for a table: ?section=&status=&filter=&sort=&dir=&page=
// ---------------------------------------------------------------------------

export type StatusFilter = 'all' | StatusBucket;
export type SortKey = 'name' | 'status' | 'date';

export interface TableQuery {
  status: StatusFilter;
  /** Words to find in a row, "" for none. */
  filter: string;
  /** undefined: the store's own order (current first, newest first). */
  sort?: SortKey;
  dir: 'asc' | 'desc';
}

export const STATUS_CHIPS: readonly { id: StatusFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'active', label: 'Active' },
  { id: 'finished', label: 'Resolved or finished' },
  { id: 'excluded', label: 'Ruled out or withdrawn' },
  { id: 'other', label: 'Not stated or other' }
];

const STATUSES = new Set<string>(STATUS_CHIPS.map((c) => c.id));
const SORTS = new Set<string>(['name', 'status', 'date']);

/** A table's query from the page's parameters; anything that is not in the fixed lists is ignored. */
export function parseTableQuery(param: (key: string) => string): TableQuery {
  const status = param('status');
  const sort = param('sort');
  const dir = param('dir');
  return {
    status: STATUSES.has(status) ? status as StatusFilter : 'all',
    filter: param('filter').slice(0, 100),
    ...(SORTS.has(sort) ? { sort: sort as SortKey } : {}),
    dir: dir === 'asc' || dir === 'desc' ? dir : sort === 'date' ? 'desc' : 'asc'
  };
}

/** A query string for a link inside plugin output: values encoded, "&" written as the entity. */
export function linkQuery(params: Record<string, string | number | undefined>): string {
  const parts = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== '' && v !== 'all')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  return parts.length ? `?${parts.join('&amp;')}` : '?';
}

export interface TableRow {
  title: string;
  /** Text the filter looks in: title, state words, and who it came from. */
  text: string;
  status: RecordStatus;
  /** The record's stated date (YYYY-MM-DD) or "". */
  date: string;
  /** 2 current, 1 ruled out, 0 withdrawn: the store's groups, which sorting never mixes. */
  group: number;
}

/**
 * Filters and sorts rows without ever mixing the store's three groups
 * (current, then ruled out, then withdrawn): sorting reorders inside a
 * group. Undated rows sort last whichever way the dates run. Stable.
 */
export function arrange<T>(items: readonly T[], view: (item: T) => TableRow, q: TableQuery): T[] {
  const find = q.filter.trim().toLowerCase();
  const kept = items.filter((it) => {
    const v = view(it);
    if (q.status !== 'all' && v.status.bucket !== q.status) return false;
    return find === '' || v.text.toLowerCase().includes(find);
  });
  if (!q.sort) return kept;
  const sign = q.dir === 'desc' ? -1 : 1;
  const key = q.sort;
  const indexed = kept.map((it, i) => ({ it, i, v: view(it) }));
  indexed.sort((a, b) => {
    if (a.v.group !== b.v.group) return b.v.group - a.v.group;
    let c = 0;
    if (key === 'date') {
      if (a.v.date === '' || b.v.date === '') c = a.v.date === b.v.date ? 0 : a.v.date === '' ? 1 : -1;
      else c = a.v.date < b.v.date ? -sign : a.v.date > b.v.date ? sign : 0;
      return c || a.i - b.i;
    }
    if (key === 'status') c = (a.v.status.rank - b.v.status.rank) * sign;
    if (c === 0) c = a.v.title.localeCompare(b.v.title, 'en', { numeric: true, sensitivity: 'base' }) * (key === 'name' ? sign : 1);
    return c || a.i - b.i;
  });
  return indexed.map((x) => x.it);
}

/** How many rows are in each status group (for the chips). */
export function bucketCounts<T>(items: readonly T[], view: (item: T) => TableRow): Record<StatusBucket, number> {
  const out: Record<StatusBucket, number> = { active: 0, finished: 0, excluded: 0, other: 0 };
  for (const it of items) out[view(it).status.bucket]++;
  return out;
}
