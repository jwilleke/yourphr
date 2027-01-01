/**
 * Composable health widgets (yourphr#1173 steps 3 and 4; Refs #1093, #1095,
 * #352): pieces of the health dashboard any wiki page can embed, each one
 * door call and one audit event per render, through the same shell as
 * [{PhrRecords}] (widgetShell.ts), reusing phr.css and dashboardUi.ts.
 *
 *   [{PhrGlance}]                                     the at-a-glance strip
 *   [{PhrNewestRecords limit='10' view='timeline|changed'}]  newest records, by month
 *   [{PhrSection section='concerns' view='table|cards|split' status='active' limit='10'}]
 *   [{PhrVisitSummary}]                               a one-page sheet to print for a visit
 *   [{PhrBodyMap}]                                    where on the body the records say
 *
 * [{PhrRecords}] stays the whole dashboard. Record links go to the dashboard
 * page (DASHBOARD_PAGE), so a widget works on any page. Server-rendered and
 * escaped; the only script is phr-dashboard.js (no inline script, no on*=,
 * no javascript: URL), and everything works without it.
 *
 * Nothing is invented: states are the records' own (recordStatus), anything
 * a list leaves out is counted under it, and the body map places a record
 * only from the body site it states (bodyMap.ts).
 */
import type { SimplePlugin } from '@jwilleke/ngdpbase-types';
import type { PhrManager, WidgetSection } from '../managers/PhrManager.js';
import type { StoredRecord } from '../managers/PhrRecordStore.js';
import type { HealthRecordsOn } from '../preferences.js';
import { recordDate } from '../display.js';
import { BUILT_SECTIONS, rowWords, sectionInfo, sourceWords, type SectionId, type StatusBucket } from '../sections.js';
import { NEWEST_STYLE, SECTION_STYLE, STATUS_CHIPS, arrange, bucketCounts, iconTile, kindMarks, linkQuery, pill, type SectionStyle, type StatusFilter } from '../dashboardUi.js';
import { DASHBOARD_SCRIPT, actions, countWords, recordHref, recordTable, viewOf } from './PhrRecordsPlugin.js';
import { DASHBOARD_PAGE, intArg, phrWidget, type Esc } from './widgetShell.js';
import { BODY_MAP_KINDS, REGIONS, SIDE_WORDS, groupByRegion, isRegion, regionLabel, type BodyPlacement, type RegionId, type StatedSite } from '../bodyMap.js';

type Records = () => PhrManager | null;

let serial = 0;
/** Ids unique on a page, even with the same widget on it twice. */
const uid = (name: string): string => `phr-${name}-${(serial = (serial + 1) % 1e6)}`;

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
const records = (n: number): string => plural(n, 'record', 'records');

/** A link to the dashboard page with a query. */
const dashboardLink = (params: Record<string, string | number | undefined>): string => `${DASHBOARD_PAGE}${linkQuery(params)}`;

/** A widget's card: Format A header (icon tile, title, count), ids unique to this render. */
function widgetCard(id: string, accent: string, style: SectionStyle, title: string, count: string, body: string, extraClass = ''): string {
  return `<section class="phr-records phr-widget phr-card phr-accent-${accent}${extraClass ? ` ${extraClass}` : ''}" aria-labelledby="${id}-title">
<header class="phr-card-head">${iconTile(style)}<h2 class="phr-card-title" id="${id}-title">${title}</h2>${count ? `<span class="phr-count">${count}</span>` : ''}</header>
${body}
</section>`;
}

/** A record's title in a list: its stated name, or its narrative marked as the provider's words. */
function titleOf(r: StoredRecord, esc: Esc): string {
  const w = rowWords(r.resource);
  return w.titleFrom === 'narrative' ? `<span class="phr-prefix">In your provider's words:</span> ${esc(w.title)}` : esc(w.title);
}

/** One record as a compact list item (cards view, timeline). */
function listItem(r: StoredRecord, esc: Esc, withStatus: boolean): string {
  const v = viewOf(r);
  const detail = v.w.detail ? `<span class="phr-row-detail">${esc(v.w.detail)}</span>` : '';
  return `<li class="phr-item" data-bucket="${v.status.bucket}">${kindMarks(r.resourceType, esc)}<a class="phr-row-title" href="${recordHref(r, false, DASHBOARD_PAGE)}"><strong>${titleOf(r, esc)}</strong></a>${withStatus ? ` ${pill(v.status, esc)}` : ''}${detail}<span class="phr-item-meta">${v.date ? esc(v.date) : 'Date not stated'} · ${esc(sourceWords(r.resource))}</span>${actions(r, esc, DASHBOARD_PAGE)}</li>`;
}

// ---------------------------------------------------------------------------
// [{PhrGlance}]
// ---------------------------------------------------------------------------

/** The at-a-glance strip: each built section's active (or given) count and its total, and every record. */
export function createPhrGlancePlugin(phrRecords: Records, healthRecordsOn: HealthRecordsOn): SimplePlugin {
  return phrWidget('PhrGlance', phrRecords, healthRecordsOn, async ({ phr, caller, esc }) => {
    const ids = BUILT_SECTIONS.map((s) => s.id).filter((id) => id !== 'other');
    const d = await phr.widget(caller, 'glance', { sections: ids, recent: 1 });
    const id = uid('glance');
    if (d.recordTotal === 0) {
      return widgetCard(id, 'newest', NEWEST_STYLE, 'Your health at a glance', '', '<p class="phr-records-empty">You don\'t have any health records here yet.</p>', 'phr-glance');
    }
    const tiles = d.sections.map((s) => glanceTile(s, esc));
    const newest = d.recent[0]?.lastUpdated.slice(0, 10);
    tiles.push(`<li class="phr-glance-tile phr-accent-newest"><a class="phr-glance-link" href="${DASHBOARD_PAGE}">${iconTile(NEWEST_STYLE)}<span class="phr-glance-label">All your records</span><span class="phr-glance-main">${records(d.recordTotal)}</span>${newest ? `<span class="phr-glance-sub">Newest added ${esc(newest)}</span>` : ''}</a></li>`);
    return widgetCard(id, 'newest', NEWEST_STYLE, 'Your health at a glance', '', `<ul class="phr-glance-tiles">${tiles.join('')}</ul>`, 'phr-glance');
  });
}

function glanceTile(s: WidgetSection, esc: Esc): string {
  // Procedures and documents are mostly past events and files: show their total.
  if (s.id === 'procedures' || s.id === 'documents') {
    const info = sectionInfo(s.id)!;
    const style = SECTION_STYLE[s.id] ?? SECTION_STYLE.other!;
    const count = s.count === 1 ? '1 ' + info.one : s.count.toLocaleString('en-US') + ' ' + info.many;
    return '<li class="phr-glance-tile phr-accent-' + s.id + '"><a class="phr-glance-link" href="' + dashboardLink({ section: s.id }) + '">' + iconTile(style) + '<span class="phr-glance-label">' + esc(info.label) + '</span><span class="phr-glance-main">' + esc(count) + '</span></a></li>';
  }
  const info = sectionInfo(s.id)!;
  const style = SECTION_STYLE[s.id] ?? SECTION_STYLE.other!;
  const b = bucketCounts(s.rows, viewOf);
  // Immunizations are given, not active; every other section counts what its records state is active.
  const given = s.id === 'immunizations';
  const n = given ? b.finished : b.active;
  const main = given ? `${n} given` : `${n} active`;
  const partial = s.loadedAll ? '' : '<span class="phr-glance-sub">Counted from the first 2,000</span>';
  return `<li class="phr-glance-tile phr-accent-${s.id}"><a class="phr-glance-link" href="${dashboardLink({ section: s.id, status: given ? undefined : 'active' })}">${iconTile(style)}<span class="phr-glance-label">${esc(info.label)}</span><span class="phr-glance-main">${main}</span><span class="phr-glance-sub">${records(s.count)} in all</span>${partial}</a></li>`;
}

// ---------------------------------------------------------------------------
// [{PhrNewestRecords limit='10' view='timeline|changed'}]
// ---------------------------------------------------------------------------

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** "2024-03" as "March 2024"; '' stays ''. */
export function monthWords(ym: string): string {
  const m = ym.match(/^(\d{4})-(\d{2})$/);
  if (!m) return '';
  const month = MONTHS[Number(m[2]) - 1];
  return month ? `${month} ${m[1]}` : '';
}

/**
 * The newest records, grouped by month: by the date each record states
 * ("timeline", the default), or by when it arrived in your records
 * ("changed": what changed lately). Undated records come last, said so.
 */
export function createPhrNewestRecordsPlugin(phrRecords: Records, healthRecordsOn: HealthRecordsOn): SimplePlugin {
  return phrWidget('PhrNewestRecords', phrRecords, healthRecordsOn, async ({ phr, caller, esc, arg }) => {
    const limit = intArg(arg('limit'), 10, 1, 50);
    const changed = arg('view') === 'changed';
    const d = await phr.widget(caller, 'newest', { recent: limit });
    const id = uid('newest');
    const title = changed ? 'What changed lately' : 'Newest records';
    if (d.recent.length === 0) return widgetCard(id, 'newest', NEWEST_STYLE, title, '', '<p class="phr-records-empty">You don\'t have any health records here yet.</p>', 'phr-newest-widget');
    const groups = new Map<string, StoredRecord[]>();
    for (const r of d.recent) {
      const key = changed ? r.lastUpdated.slice(0, 7) : (recordDate(r.resource) ?? '').slice(0, 7);
      groups.set(key, [...(groups.get(key) ?? []), r]);
    }
    const keys = [...groups.keys()].sort((a, b) => (a === '' ? 1 : b === '' ? -1 : a < b ? 1 : a > b ? -1 : 0));
    const lead = changed
      ? '<p class="phr-section-question">The records most recently added to or updated in your health records, by the month they arrived.</p>'
      : '<p class="phr-section-question">Your newest records, by the date each record states.</p>';
    const body = keys.map((k) => {
      const month = monthWords(k);
      const head = month ? (changed ? `Added or updated in ${month}` : month) : 'Date not stated';
      return `<h3 class="phr-timeline-month">${esc(head)}</h3><ul class="phr-timeline">${groups.get(k)!.map((r) => listItem(r, esc, false)).join('')}</ul>`;
    }).join('');
    const more = `<p class="phr-section-more"><a class="btn btn-outline-primary" href="${DASHBOARD_PAGE}">Open your health dashboard</a></p>`;
    return widgetCard(id, 'newest', NEWEST_STYLE, title, esc(`Showing ${records(d.recent.length)}`), lead + body + more, 'phr-newest-widget');
  });
}

// ---------------------------------------------------------------------------
// [{PhrSection section='concerns' view='table|cards|split' status='all' limit='10'}]
// ---------------------------------------------------------------------------

const STATUS_IDS = new Set<string>(STATUS_CHIPS.map((c) => c.id));
const SECTION_IDS = BUILT_SECTIONS.map((s) => s.id).join("', '");

/** One section of the dashboard, as a table, cards, or split into current and past. */
export function createPhrSectionPlugin(phrRecords: Records, healthRecordsOn: HealthRecordsOn): SimplePlugin {
  return phrWidget('PhrSection', phrRecords, healthRecordsOn, async ({ phr, caller, esc, arg }) => {
    const info = BUILT_SECTIONS.find((s) => s.id === arg('section'));
    if (!info) return `<p class="phr-note-line">This health widget needs a section: '${esc(SECTION_IDS)}'.</p>`;
    const id: SectionId = info.id;
    const view = ['cards', 'split'].includes(arg('view')) ? arg('view') : 'table';
    const status = (STATUS_IDS.has(arg('status')) ? arg('status') : 'all') as StatusFilter;
    const limit = intArg(arg('limit'), 10, 1, 50);
    const d = await phr.widget(caller, 'section', { sections: [id], notes: true });
    const s = d.sections[0]!;
    const style = SECTION_STYLE[id] ?? SECTION_STYLE.other!;
    const hasStatus = id !== 'other';
    const wid = uid(`section-${id}`);
    const question = `<p class="phr-section-question">${esc(info.question)}</p>`;
    const rows = arrange(s.rows, viewOf, { status, filter: '', dir: 'asc' });
    const see = (n: number) => `<p class="phr-section-more"><a class="btn btn-outline-primary" href="${dashboardLink({ section: id, status })}">See all ${n}</a></p>`;
    let body: string;
    if (rows.length === 0) {
      body = s.count === 0
        ? `<p class="phr-section-empty">${id === 'other' ? 'Nothing else is in your records.' : `No ${esc(info.many)} in your records.`}</p>`
        : '<p class="phr-section-empty">None of these records has that status.</p>';
    } else if (view === 'split') {
      const parts: [string, StatusBucket[]][] = [['Active, or another stated state', ['active', 'other']], ['Resolved or finished', ['finished']], ['Ruled out or withdrawn', ['excluded']]];
      const columns = parts.map(([label, buckets]) => {
        const list = rows.filter((r) => buckets.includes(viewOf(r).status.bucket));
        if (list.length === 0) return '';
        const shown = list.slice(0, limit);
        const rest = list.length - shown.length;
        return `<div class="phr-split-col"><h3 class="phr-split-head">${label} <span class="phr-count">${list.length}</span></h3><ul class="phr-cardlist">${shown.map((r) => listItem(r, esc, hasStatus)).join('')}</ul>${rest > 0 ? `<p class="phr-hint">and ${rest} more</p>` : ''}</div>`;
      }).join('');
      body = `<div class="phr-split">${columns}</div>` + see(s.count);
    } else {
      const shown = rows.slice(0, limit);
      const list = view === 'cards'
        ? `<ul class="phr-cardlist">${shown.map((r) => listItem(r, esc, hasStatus)).join('')}</ul>`
        : recordTable(shown, esc, d.notes, { status: hasStatus, grouped: true, label: info.label, base: DASHBOARD_PAGE });
      body = `<p class="phr-filter-count">Showing ${shown.length} of ${rows.length}</p>${list}${rows.length > shown.length || status !== 'all' ? see(s.count) : ''}`;
    }
    return widgetCard(wid, id, style, esc(info.label), esc(countWords(info, s.count)), question + body, `phr-section-widget phr-view-${view}`);
  });
}

// ---------------------------------------------------------------------------
// [{PhrVisitSummary}]
// ---------------------------------------------------------------------------

const VISIT_MAX = 50;

/** A simple What / Status / Date table for the printed sheet, at most VISIT_MAX rows, with what is left out counted. */
function visitTable(caption: string, list: readonly StoredRecord[], esc: Esc, none: string): string {
  if (list.length === 0) return `<p class="phr-section-empty">${esc(none)}</p>`;
  const shown = list.slice(0, VISIT_MAX);
  const rows = shown.map((r) => {
    const v = viewOf(r);
    return `<tr><td><a class="phr-row-title" href="${recordHref(r, false, DASHBOARD_PAGE)}"><strong>${titleOf(r, esc)}</strong></a>${v.w.detail ? ` <span class="phr-row-detail">${esc(v.w.detail)}</span>` : ''}</td><td>${pill(v.status, esc)}</td><td>${v.date ? esc(v.date) : 'Not stated'}</td></tr>`;
  }).join('');
  const more = list.length > shown.length ? `<p class="phr-hint">and ${list.length - shown.length} more on your health dashboard</p>` : '';
  return `<div class="phr-table-wrap"><table class="table phr-table phr-visit-table"><caption class="visually-hidden">${esc(caption)}</caption><thead><tr><th scope="col">What</th><th scope="col">Status</th><th scope="col">Date</th></tr></thead><tbody>${rows}</tbody></table></div>${more}`;
}

/** "3 resolved concerns are not listed here." Nothing is left out without saying so. */
const leftOut = (n: number, what: string): string => (n > 0 ? `<p class="phr-hint">${n} ${what} ${n === 1 ? 'is' : 'are'} not listed here; they are on your health dashboard.</p>` : '');

/**
 * A one-page sheet to take to a visit: health concerns and medications that
 * are active or in another stated state (with each record's own words, such
 * as "Do not take"), every allergy statement, the newest vaccinations, and
 * room for questions. Ruled-out and withdrawn records are never listed as
 * current; everything left out is counted.
 */
export function createPhrVisitSummaryPlugin(phrRecords: Records, healthRecordsOn: HealthRecordsOn): SimplePlugin {
  return phrWidget('PhrVisitSummary', phrRecords, healthRecordsOn, async ({ phr, caller, esc }) => {
    const d = await phr.widget(caller, 'visit-summary', { sections: ['concerns', 'medications', 'allergies', 'immunizations'] });
    const by = new Map(d.sections.map((s) => [s.id, s.rows] as const));
    const bucket = (r: StoredRecord) => viewOf(r).status.bucket;
    const split = (id: SectionId) => {
      const rows = by.get(id) ?? [];
      return {
        current: rows.filter((r) => bucket(r) === 'active' || bucket(r) === 'other'),
        finished: rows.filter((r) => bucket(r) === 'finished'),
        excluded: rows.filter((r) => bucket(r) === 'excluded')
      };
    };
    const concerns = split('concerns');
    const meds = split('medications');
    const allergies = split('allergies');
    const shots = split('immunizations');
    const given = shots.finished.slice(0, 10);
    const excluded = concerns.excluded.length + meds.excluded.length + allergies.excluded.length + shots.excluded.length;
    // The server's own calendar day (not UTC), so an evening print isn't dated tomorrow.
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const id = uid('visit');
    const block = (title: string, html: string) => `<section class="phr-visit-block" aria-label="${esc(title)}"><h3 class="phr-visit-head">${esc(title)}</h3>${html}</section>`;
    const body = [
      `<p class="phr-visit-intro">Prepared ${esc(today)} from your health records. It lists what your records state, each with its own status. Anything left out is counted under its list.</p>`,
      '<p class="phr-visit-print"><button type="button" class="btn btn-primary" data-phr-print hidden>Print this summary</button> <span class="phr-hint">Or use your browser\'s Print command.</span></p>',
      block('Health concerns', visitTable('Health concerns', concerns.current, esc, 'No current health concerns are in your records.') + leftOut(concerns.finished.length, concerns.finished.length === 1 ? 'resolved concern' : 'resolved concerns')),
      block('Medications', visitTable('Medications', meds.current, esc, 'No current medications are in your records.') + leftOut(meds.finished.length, meds.finished.length === 1 ? 'finished or stopped medication' : 'finished or stopped medications')),
      block('Allergies', visitTable('Allergies', [...allergies.current, ...allergies.finished], esc, 'No allergy records are in your records.')),
      block('Vaccinations (newest 10 given)', visitTable('Vaccinations', given, esc, 'No given vaccinations are in your records.') + leftOut(shots.finished.length - given.length + shots.current.length, 'other vaccination records')),
      excluded > 0 ? `<p class="phr-hint">${excluded} ruled-out or withdrawn ${excluded === 1 ? 'record is' : 'records are'} not listed; your provider marked ${excluded === 1 ? 'it' : 'them'} so.</p>` : '',
      '<section class="phr-visit-block phr-visit-questions" aria-label="Questions for this visit"><h3 class="phr-visit-head">Questions or notes for this visit</h3><div class="phr-visit-lines" aria-hidden="true"><span></span><span></span><span></span><span></span></div></section>'
    ].join('\n');
    return widgetCard(id, 'concerns', { icon: 'fas fa-clipboard-list', badge: 'Summary' }, 'Visit summary', '', body, 'phr-visit') + '\n' + DASHBOARD_SCRIPT;
  });
}

// ---------------------------------------------------------------------------
// [{PhrBodyMap}]
// ---------------------------------------------------------------------------

/** One region's outline on one figure: shapes and where its dot goes. */
interface Shape { region: RegionId | null; el: string; dot?: [number, number] }

const torso = 'M64 88 Q100 80 136 88 L140 160 L136 236 Q100 246 64 236 L60 160 Z';
const ARMS: Shape[] = [
  { region: 'arms', el: '<path d="M136 90 Q152 92 156 110 L166 230 L170 262 L156 264 L150 232 L140 150 Z"/>', dot: [154, 176] },
  { region: 'arms', el: '<path d="M64 90 Q48 92 44 110 L34 230 L30 262 L44 264 L50 232 L60 150 Z"/>', dot: [46, 176] }
];
const LEGS: Shape[] = [
  { region: 'legs', el: '<path d="M64 238 Q82 246 98 244 L96 330 L92 420 L72 420 L70 330 Z"/>', dot: [82, 330] },
  { region: 'legs', el: '<path d="M136 238 Q118 246 102 244 L104 330 L108 420 L128 420 L130 330 Z"/>', dot: [118, 330] }
];
const FRONT: Shape[] = [
  { region: 'head', el: '<ellipse cx="100" cy="38" rx="24" ry="28"/>', dot: [100, 18] },
  { region: 'ent', el: '<path d="M88 64 L112 64 L112 86 L88 86 Z M100 26 A13 15 0 1 1 99.9 26 Z"/>', dot: [100, 76] },
  { region: 'chest', el: '<path d="M64 88 Q100 80 136 88 L140 160 L60 160 Z"/>', dot: [100, 124] },
  { region: 'abdomen', el: '<path d="M60 160 L140 160 L136 236 Q100 246 64 236 Z"/>', dot: [100, 200] },
  ...ARMS, ...LEGS
];
const BACK: Shape[] = [
  { region: 'head', el: '<ellipse cx="100" cy="38" rx="24" ry="28"/>', dot: [100, 38] },
  { region: null, el: '<path d="M88 64 L112 64 L112 86 L88 86 Z"/>' },
  { region: 'back', el: `<path d="${torso}"/>`, dot: [100, 170] },
  ...ARMS, ...LEGS
];

type BodyView = 'now' | 'everything';

function figure(name: 'front' | 'back', shapes: Shape[], counts: Map<RegionId, number>, selected: RegionId | undefined, bodyview: BodyView): string {
  const parts = shapes.map((s) => {
    const n = s.region ? counts.get(s.region) ?? 0 : 0;
    const cls = `phr-bm-region${n > 0 ? ' has-records' : ''}${s.region && s.region === selected ? ' is-selected' : ''}`;
    const shape = s.el.replace(/^<(\w+)/, `<${'$1'} class="${cls}"${s.region ? ` data-phr-shape="${s.region}"` : ''}`);
    if (!s.region || n === 0) return shape;
    const dot = s.dot ? `<circle class="phr-bm-dot" cx="${s.dot[0]}" cy="${s.dot[1]}" r="7"/>` : '';
    return `<a class="phr-bm-link" href="${linkQuery({ region: s.region, bodyview: bodyview === 'now' ? undefined : bodyview })}" data-phr-region="${s.region}" aria-label="${regionLabel(s.region)}: ${records(n)}">${shape}${dot}</a>`;
  }).join('');
  const spine = name === 'back' ? '<path class="phr-bm-spine" d="M100 92 L100 236" aria-hidden="true"/>' : '';
  const title = name === 'front' ? 'Front of the body' : 'Back of the body';
  return `<figure class="phr-bm-figure"><svg class="phr-bm-svg" viewBox="0 0 200 430" width="200" height="430" role="group" aria-label="${title}" focusable="false" xmlns="http://www.w3.org/2000/svg">${parts}${spine}</svg><figcaption>${name === 'front' ? 'Front' : 'Back'}</figcaption></figure>`;
}

/** Each stated site of a record, in its own words, with its side. */
function siteCell(sites: readonly StatedSite[], esc: Esc): { where: string; side: string } {
  return {
    where: sites.map((s) => esc(s.words)).join('; '),
    side: [...new Set(sites.map((s) => SIDE_WORDS[s.side]))].map(esc).join('; ')
  };
}

function placementTable(caption: string, list: readonly BodyPlacement<StoredRecord>[], esc: Esc, region?: RegionId): string {
  const rows = list.map((p) => {
    const r = p.item;
    const v = viewOf(r);
    const sites = region ? p.sites.filter((s) => s.region === region) : p.sites;
    const c = siteCell(sites, esc);
    return `<tr class="phr-row" data-bucket="${v.status.bucket}"><td class="phr-cell-what" data-label="What">${kindMarks(r.resourceType, esc)}<a class="phr-row-title" href="${recordHref(r, false, DASHBOARD_PAGE)}"><strong>${titleOf(r, esc)}</strong></a></td><td data-label="Body site, as stated">${c.where || 'Not stated'}</td><td data-label="Side">${c.side || SIDE_WORDS.unstated}</td><td class="phr-cell-status" data-label="Status">${pill(v.status, esc)}</td><td class="phr-cell-date" data-label="Date">${v.date ? esc(v.date) : 'Not stated'}</td><td class="phr-cell-actions" data-label="Actions">${actions(r, esc, DASHBOARD_PAGE)}</td></tr>`;
  }).join('');
  return `<div class="phr-table-wrap"><table class="table table-striped phr-table phr-table-typed phr-bm-table"><caption class="visually-hidden">${esc(caption)}</caption><thead><tr><th scope="col">What</th><th scope="col">Body site, as stated</th><th scope="col">Side</th><th scope="col">Status</th><th scope="col">Date</th><th scope="col"><span class="visually-hidden">Actions</span></th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

function simpleTable(caption: string, list: readonly StoredRecord[], esc: Esc): string {
  return placementTable(caption, list.map((item) => ({ item, sites: [], regions: [] })), esc);
}

/**
 * The body map: front and back outlines with each region a record's stated
 * body site names highlighted, a list of every region with its count (the
 * keyboard and screen-reader way in, the same links), and the records by
 * region. ?region=<id> shows one region (links, so it works without the
 * script); ?bodyview=everything adds resolved concerns, procedures and imaging.
 */
export function createPhrBodyMapPlugin(phrRecords: Records, healthRecordsOn: HealthRecordsOn): SimplePlugin {
  return phrWidget('PhrBodyMap', phrRecords, healthRecordsOn, async ({ phr, caller, esc, param }) => {
    const bodyview: BodyView = param('bodyview') === 'everything' ? 'everything' : 'now';
    const asked = param('region');
    const selected = isRegion(asked) ? asked : undefined;
    const d = await phr.widget(caller, 'body-map', { kinds: BODY_MAP_KINDS });
    const all = BODY_MAP_KINDS.flatMap((k) => d.kinds.get(k) ?? []);
    const excluded = all.filter((r) => viewOf(r).status.bucket === 'excluded');
    const shown = all.filter((r) => {
      const b = viewOf(r).status.bucket;
      if (b === 'excluded') return false;
      if (bodyview === 'everything') return true;
      return r.resourceType === 'Condition' && (b === 'active' || b === 'other');
    });
    const g = groupByRegion(shown, (r) => r.resource);
    const counts = new Map<RegionId, number>([...g.byRegion].map(([k, v]) => [k, v.length]));
    const placed = new Set([...g.byRegion.values()].flat().map((p) => p.item)).size;
    const named = placed + g.unplaced.length;
    const id = uid('bodymap');
    const viewLink = (v: BodyView) => linkQuery({ bodyview: v === 'now' ? undefined : v, region: selected });
    const views = `<nav class="phr-chips" aria-label="What the map shows">${([['now', 'Health concerns now'], ['everything', 'Everything: past concerns, procedures and imaging']] as [BodyView, string][]).map(([v, label]) =>
      `<a class="phr-chip${v === bodyview ? ' is-active' : ''}" href="${viewLink(v)}"${v === bodyview ? ' aria-current="true"' : ''}>${label}</a>`).join('')}</nav>`;
    const lead = `<p class="phr-section-question">Which parts of your body do your records name?</p>
<p class="phr-hint">A record is placed only where it states a body site; nothing is placed from a condition's name. A side (left or right) is shown only when the record states it.</p>`;
    const figures = `<div class="phr-bm-figures">${figure('front', FRONT, counts, selected, bodyview)}${figure('back', BACK, counts, selected, bodyview)}</div>`;
    const regionLinks = REGIONS.map((r) => {
      const n = counts.get(r.id) ?? 0;
      if (n === 0) return `<li class="phr-bm-place is-empty"><span>${esc(r.label)}</span> <span class="phr-chip-count">0</span></li>`;
      const on = r.id === selected;
      return `<li class="phr-bm-place"><a class="phr-chip${on ? ' is-active' : ''}" href="${linkQuery({ region: r.id, bodyview: bodyview === 'now' ? undefined : bodyview })}" data-phr-region="${r.id}"${on ? ' aria-current="true"' : ''}>${esc(r.label)} <span class="phr-chip-count">${n}</span></a></li>`;
    }).join('');
    const showAll = `<p class="phr-bm-showall"${selected ? '' : ' hidden'}><a class="btn btn-outline-primary" href="${linkQuery({ bodyview: bodyview === 'now' ? undefined : bodyview })}" data-phr-region="">Show all places</a></p>`;
    const places = `<nav class="phr-bm-places" aria-label="Places on your body"><ul>${regionLinks}</ul>${showAll}</nav>`;
    const coverage = `<p class="phr-filter-count phr-bm-coverage" role="status" aria-live="polite">${named} of ${records(shown.length)} ${named === 1 ? 'names' : 'name'} a body site; ${placed} ${placed === 1 ? 'is' : 'are'} on the map.</p>`;
    const groups: string[] = [];
    for (const r of REGIONS) {
      const list = g.byRegion.get(r.id)!;
      if (list.length === 0) continue;
      groups.push(`<section class="phr-bm-group" data-phr-group="${r.id}"${selected && selected !== r.id ? ' hidden' : ''} aria-labelledby="${id}-${r.id}"><h3 class="phr-bm-group-head" id="${id}-${r.id}" tabindex="-1">${esc(r.label)} <span class="phr-count">${records(list.length)}</span></h3>${placementTable(r.label, list, esc, r.id)}</section>`);
    }
    if (g.unplaced.length) groups.push(`<section class="phr-bm-group" data-phr-group="unplaced"${selected ? ' hidden' : ''} aria-labelledby="${id}-unplaced"><h3 class="phr-bm-group-head" id="${id}-unplaced" tabindex="-1">Body site stated but not placed on the map <span class="phr-count">${records(g.unplaced.length)}</span></h3>${placementTable('Body site stated but not placed on the map', g.unplaced, esc)}</section>`);
    if (g.noSite.length) groups.push(`<section class="phr-bm-group" data-phr-group="none"${selected ? ' hidden' : ''} aria-labelledby="${id}-none"><h3 class="phr-bm-group-head" id="${id}-none" tabindex="-1">Whole body, or no body site recorded <span class="phr-count">${records(g.noSite.length)}</span></h3>${simpleTable('Whole body, or no body site recorded', g.noSite.map((p) => p.item), esc)}</section>`);
    if (selected && (counts.get(selected) ?? 0) === 0) groups.push(`<p class="phr-section-empty">None of these records names ${esc(regionLabel(selected).toLowerCase())}.</p>`);
    if (shown.length === 0) groups.push(`<p class="phr-section-empty">${bodyview === 'now' ? 'No current health concerns are in your records. Choose “Everything” to see past concerns, procedures and imaging.' : 'No health concerns, procedures or imaging are in your records.'}</p>`);
    const excludedHtml = excluded.length
      ? `<details class="phr-bm-excluded"><summary>Ruled out or withdrawn, not placed on the map (${excluded.length})</summary>${simpleTable('Ruled out or withdrawn', excluded, esc)}</details>`
      : '';
    const body = `<div class="phr-bodymap" data-phr-bodymap>${lead}${views}${figures}${places}${coverage}<div class="phr-bm-groups">${groups.join('')}</div>${excludedHtml}</div>`;
    return widgetCard(id, 'concerns', { icon: 'fas fa-person', badge: 'Body map' }, 'Where on your body', '', body, 'phr-bodymap-card') + '\n' + DASHBOARD_SCRIPT;
  });
}
