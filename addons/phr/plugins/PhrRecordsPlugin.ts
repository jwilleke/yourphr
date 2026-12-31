/**
 * [{PhrRecords}] — a user's health dashboard, inside ngdpbase's own page
 * layout (yourphr#1095, slice 1 of docs/design/phr-health-dashboard.md;
 * yourphr#1173, slice 1.5: icons, status pills, sortable tables): search,
 * the newest records, then sections in the patient's own words (Medical
 * Concerns, Medications, Allergies, Immunizations), and "Everything else" so
 * nothing provided is hidden.
 *
 * Everything comes through PhrManager's one door, so a user sees only their
 * own records (or those of someone they act for by proxy). Server-rendered;
 * every value is escaped. The only script is one same-origin file,
 * /addons/phr/js/phr-dashboard.js, loaded with <script src>: no inline
 * script, no on*= handler, no javascript: URL (ngdpbase's CSP contract). Every
 * sort, filter and page also works without it, as links and a plain form.
 * The page reads:
 *
 *   ?q=words                         search results in place of Newest records
 *   ?section=<id>&page=<n>           one section, 50 rows a page
 *   ...&status=&filter=&sort=&dir=   that section filtered by state or words, and sorted
 *   ?record=Type/id                  one record in plain words, with your notes
 *   ?record=Type/id&view=technical   the stored FHIR record, exactly as kept
 *
 * Every row and every detail view offers "Show raw data" (the record's FHIR
 * JSON exactly as stored, never re-worded); a kept file (a DocumentReference
 * pointing into the vault) also offers "Open file" (Jim, 2026-12-11).
 * Anything that doesn't check out draws the dashboard.
 */
import type { SimplePlugin } from '@jwilleke/ngdpbase-types';
import type { DashboardSection, PhrCaller, PhrManager } from '../managers/PhrManager.js';
import type { StoredRecord } from '../managers/PhrRecordStore.js';
import type { HealthRecordsOn } from '../preferences.js';
import { NOTE_MAX_CHARS, noteText } from '../managers/notes.js';
import { PREVIEW_TYPES } from '../routes/files.js';
import { PHR_RECEIVER } from '../importers/shims.js';
import { recordDate } from '../display.js';
import {
  BUILT_SECTIONS, FILE_ROUTE, RECORD_REF, detailFields, fileOpenUrl, placement, providerNotes, recordStatus, rowWords, sectionInfo, sourceWords, uploadedFile, uploadedFileUrl,
  type RecordStatus, type RowWords, type SectionId, type SectionInfo
} from '../sections.js';
import {
  NEWEST_STYLE, SECTION_STYLE, STATUS_CHIPS, arrange, bucketCounts, iconTile, kindMarks, linkQuery, parseTableQuery, pill,
  type SectionStyle, type SortKey, type TableQuery, type TableRow
} from '../dashboardUi.js';
import { phrWidget, type Esc } from './widgetShell.js';
import { deleteDocumentBlock, deletedDocumentsBlock } from './documentActions.js';
import { PDF_TEXT_DISPLAY_MAX, pageList, pdfTextMatches, readPdfText, readableText, type KeptPdfText, type PdfText } from '../pdfText.js';

/** The dashboard's one script, a file ngdpbase serves from this add-on's public/ folder. */
export const DASHBOARD_SCRIPT = '<script src="/addons/phr/js/phr-dashboard.js" defer><\/script>';

/**
 * A record's own view. `base` is '' on the dashboard page itself, or the
 * dashboard page's path when a widget draws the row on another page.
 */
export const recordHref = (r: StoredRecord, technical = false, base = ''): string =>
  `${base}?record=${encodeURIComponent(`${r.resourceType}/${r.id}`)}${technical ? '&amp;view=technical' : ''}`;

/** "12 medication records", "1 vaccination". */
export const countWords = (s: SectionInfo, n: number): string => `${n} ${n === 1 ? s.one : s.many}`;

/**
 * `pdfText` is core's AttachmentManager, which reads back the text ngdpbase
 * kept for a PDF (yourphr#1186). Without it, pages draw as before.
 */
export function createPhrRecordsPlugin(records: () => PhrManager | null, healthRecordsOn: HealthRecordsOn, pdfText: () => KeptPdfText | null = () => null): SimplePlugin {
  return phrWidget('PhrRecords', records, healthRecordsOn, async ({ phr, caller, esc, param }) => {
    const q = param('q').slice(0, 200);
    const ref = param('record').match(RECORD_REF);
    if (ref) return recordPage(phr, caller, ref[1]!, ref[2]!, param('view') === 'technical', esc, pdfText);
    if (param('deleted') === '1') {
      const deleted = await phr.deletedDocuments(caller);
      return '<div class="phr-records phr-record"><p class="phr-back"><a href="?">Back to your health dashboard</a></p>'
        + '<h2 class="h4">Deleted documents</h2>' + deletedDocumentsBlock(deleted, esc) + '</div>' + DASHBOARD_SCRIPT;
    }
    const section = BUILT_SECTIONS.find((s) => s.id === param('section'));
    if (section && !q) return sectionPage(phr, caller, section.id, Number.parseInt(param('page'), 10) || 1, parseTableQuery(param), esc);
    return dashboardPage(phr, caller, q, esc, pdfText);
  });
}

/** The kept PDF a record points at, or undefined (not a document, or not a PDF). */
function keptPdf(r: StoredRecord): { id: string } | undefined {
  const f = uploadedFile(r.resource);
  return f && f.contentType === 'application/pdf' ? { id: f.id } : undefined;
}

/**
 * "What this file says": the PDF's text as ngdpbase read it, marked as read
 * from the file, with the pages that have too little text to read named.
 */
function pdfTextBlock(pdf: { id: string } | undefined, t: PdfText | null, esc: Esc): string {
  if (!pdf) return '';
  const head = '<summary>What this file says</summary>';
  if (!t) {
    return `<details class="phr-pdf-text" open>${head}
<p class="phr-hint">No text was read from this PDF. It may have been added before yourPHR could read PDF text, it may be a scan, or it may be too large to read. You can still open the file itself.</p>
</details>`;
  }
  const shown = readableText(t.text);
  const cut = shown.length > PDF_TEXT_DISPLAY_MAX;
  const body = shown === ''
    ? '<p class="phr-hint">No text could be read from this PDF. It may be a scan or a picture of a page.</p>'
    : `<p class="phr-hint">The text as read from the file, not checked or reworded.</p>
<pre class="phr-pdf-text-body">${esc(cut ? shown.slice(0, PDF_TEXT_DISPLAY_MAX) : shown)}</pre>${cut ? '<p class="phr-hint">Only the first part of the text is shown here. Open the file to read all of it.</p>' : ''}`;
  const ocr = t.needsOcr.length
    ? `<p class="phr-hint">${t.needsOcr.length === 1 ? 'Page' : 'Pages'} ${esc(pageList(t.needsOcr))} ${t.needsOcr.length === 1 ? 'has' : 'have'} too little text to read, and may be scanned.</p>`
    : '';
  return `<details class="phr-pdf-text" open>${head}
${body}
${ocr}
</details>`;
}

function searchForm(q: string, esc: Esc): string {
  return `<form method="get" class="phr-records-search my-3" role="search">
  <label for="phr-q" class="form-label">Find in your records</label>
  <div class="input-group"><input type="search" class="form-control" id="phr-q" name="q" value="${esc(q)}" placeholder="for example: glucose, prediabetes, 2019">
  <button class="btn btn-primary" type="submit">Find</button></div>
</form>`;
}

async function dashboardPage(phr: PhrManager, caller: PhrCaller, q: string, esc: Esc, pdfText: () => KeptPdfText | null): Promise<string> {
  const d = await phr.dashboard(caller, { perSection: 5, recent: 10, ...(q ? { query: q } : {}) });
  const parts: string[] = [];
  if (d.recordTotal === 0) parts.push('<p class="phr-records-empty">You don\'t have any health records here yet.</p>');
  // Core's import screen (ngdpbase#2021), opened on phr's receiver.
  parts.push(`<p class="phr-records-import"><a class="btn btn-outline-primary" href="/import?receiver=${encodeURIComponent(PHR_RECEIVER)}">Add records from a download</a> <span class="phr-hint">FHIR or C-CDA files, PDFs and images, or a zip of them</span></p>`);
  parts.push(searchForm(q, esc));
  if (q) {
    // Hidden kinds are left out first, so a hidden-only hit says "nothing matches" (yourphr#1105).
    const found = [...(d.found ?? [])];
    // A kept PDF is also found by the words inside it (yourphr#1186). Its text
    // is read from the viewer's own vault for this search only, never indexed.
    const seen = new Set(found.map((r) => [r.resourceType, r.id].join('/')));
    for (const doc of d.documents ?? []) {
      const pdf = keptPdf(doc);
      const key = [doc.resourceType, doc.id].join('/');
      if (!pdf || seen.has(key)) continue;
      const t = await readPdfText(pdfText(), pdf.id, caller.subject);
      if (t && pdfTextMatches(t.text, q)) { found.push(doc); seen.add(key); }
    }
    parts.push(found.length === 0
      ? `<p class="phr-records-none">Nothing in your records matches “${esc(q)}”.</p>`
      : card('newest', NEWEST_STYLE, `Matching “${esc(q)}”`, '', recordTable(found, esc, d.notes, { status: false, label: `Records matching ${q}` })));
  } else if (d.recordTotal > 0) {
    parts.push(card('newest', NEWEST_STYLE, 'Newest records', '', recordTable(d.recent, esc, d.notes, { status: false, label: 'Newest records' })));
  }
  if (!q) parts.push('<p class="phr-deleted-link"><a href="?deleted=1">Deleted documents</a></p>');
  if (q) {
    // A search shows only its results, as the page always has; the sections are one click back.
    parts.push('<p class="phr-back"><a href="?">Back to your health dashboard</a></p>');
  } else if (d.recordTotal > 0) {
    for (const s of d.sections) parts.push(sectionBlock(s, esc, d.notes));
    parts.push(d.placedTotal === d.recordTotal
      ? `<p class="phr-records-countline">All ${d.recordTotal} of your records are in the sections above.</p>`
      : '<p class="phr-records-countline">Some records could not be placed in a section yet; they are still in your records and can be found with the search above.</p>');
  }
  return `<div class="phr-records phr-dashboard">${parts.join('\n')}</div>\n${DASHBOARD_SCRIPT}`;
}

/** Format A, a card header: the 28px icon tile, the label, the count. The newest-records card is a region; sections are <section>s. */
export function card(kind: SectionId | 'newest', style: SectionStyle, label: string, count: string, body: string, question = ''): string {
  const head = `<header class="phr-card-head">${iconTile(style)}<h2 class="phr-card-title" id="phr-title-${kind}">${label}</h2>${count ? `<span class="phr-count">${count}</span>` : ''}</header>${question}`;
  if (kind === 'newest') return `<div class="phr-card phr-accent-newest phr-newest" role="region" aria-labelledby="phr-title-newest">${head}${body}</div>`;
  return `<section class="phr-section phr-card phr-accent-${kind}" id="phr-section-${kind}" aria-labelledby="phr-title-${kind}">${head}${body}</section>`;
}

function sectionBlock(s: DashboardSection, esc: Esc, notes: Map<string, StoredRecord[]>): string {
  const info = sectionInfo(s.id)!;
  const style = SECTION_STYLE[s.id] ?? SECTION_STYLE.other!;
  const question = `<p class="phr-section-question">${esc(info.question)}</p>`;
  const body = s.count === 0
    ? `<p class="phr-section-empty">${s.id === 'other' ? 'Nothing else is in your records.' : `No ${esc(info.many)} in your records.`}</p>`
    : recordTable(s.rows, esc, notes, { status: s.id !== 'other', grouped: true, label: info.label });
  const more = s.count > s.rows.length ? `<p class="phr-section-more"><a class="btn btn-outline-primary" href="?section=${encodeURIComponent(s.id)}">See all ${s.count}</a></p>` : '';
  return card(s.id, style, esc(info.label), esc(countWords(info, s.count)), body + more, question);
}

/** What a row shows, worked out once: its words, state, date and group. */
interface RowView extends TableRow { w: RowWords }
const views = new WeakMap<StoredRecord, RowView>();
export function viewOf(r: StoredRecord): RowView {
  let v = views.get(r);
  if (!v) {
    const w = rowWords(r.resource);
    const status = recordStatus(r.resource);
    v = {
      w, status, title: w.title, date: recordDate(r.resource) ?? '', group: placement(r.resource)?.rank ?? 2,
      text: [w.title, w.detail ?? '', status.label, sourceWords(r.resource)].join(' ')
    };
    views.set(r, v);
  }
  return v;
}

async function sectionPage(phr: PhrManager, caller: PhrCaller, id: SectionId, page: number, q: TableQuery, esc: Esc): Promise<string> {
  const p = await phr.section(caller, id, page, undefined, { all: true });
  const info = sectionInfo(id)!;
  const style = SECTION_STYLE[id] ?? SECTION_STYLE.other!;
  const hasStatus = id !== 'other';
  const parts: string[] = ['<p class="phr-back"><a href="?">Back to your health dashboard</a></p>'];
  const question = `<p class="phr-section-question">${esc(info.question)}</p>`;

  if (p.count === 0) {
    const none = `<p class="phr-section-empty">${id === 'other' ? 'Nothing else is in your records.' : `No ${esc(info.many)} in your records.`}</p>`;
    return wrap('phr-dashboard-section', card(id, style, esc(info.label), esc(countWords(info, 0)), none, question), parts);
  }

  let shown: StoredRecord[] = p.rows;
  let total = p.count;
  let current = p.page;
  let tools = '';
  let sortLinks = false;
  let complete = false;
  if (p.loadedAll) {
    // Every row is here, so the page can filter and sort them all and still say how many there are.
    const counts = bucketCounts(arrange(p.rows, viewOf, { ...q, status: 'all', filter: q.filter, sort: undefined }), viewOf);
    const result = arrange(p.rows, viewOf, q);
    total = result.length;
    const pages = Math.max(1, Math.ceil(total / p.pageSize));
    current = Math.min(Math.max(page, 1), pages);
    shown = result.slice((current - 1) * p.pageSize, current * p.pageSize);
    sortLinks = true;
    // The script may filter and sort in place only when this page holds every row there is.
    complete = q.status === 'all' && q.filter === '' && p.count <= p.pageSize;
    tools = listTools(id, q, counts, hasStatus, total, p.count, esc);
  }
  const pagesCount = Math.max(1, Math.ceil(total / p.pageSize));
  let body: string;
  if (shown.length === 0) {
    body = total === 0 && p.loadedAll ? '<p class="phr-section-empty">Nothing in this list matches. Choose “All” or clear the words.</p>' : '<p class="phr-section-empty">There is nothing on this page.</p>';
  } else {
    body = recordTable(shown, esc, p.notes, { status: hasStatus, grouped: true, label: info.label, ...(sortLinks ? { sort: { section: id, q } } : {}), complete });
  }
  if (pagesCount > 1) {
    const link = (n: number, label: string) => `<a class="btn btn-outline-primary" href="${linkQuery({ section: id, status: q.status, filter: q.filter, sort: q.sort, dir: q.sort ? q.dir : undefined, page: n })}">${label}</a>`;
    body += `<p class="phr-pages">${current > 1 ? `${link(current - 1, 'Previous')} ` : ''}Page ${Math.min(current, pagesCount)} of ${pagesCount}${current < pagesCount ? ` ${link(current + 1, 'Next')}` : ''}</p>`;
  }
  const list = `<div class="phr-list"${complete ? ' data-phr-complete="true"' : ''}>${tools}${body}</div>`;
  return wrap('phr-dashboard-section', card(id, style, esc(info.label), esc(countWords(info, p.count)), list, question), parts);
}

/** The page around one card: the back link first, the card, and the one script. */
function wrap(cls: string, cardHtml: string, before: string[]): string {
  return `<div class="phr-records ${cls}">${before.join('\n')}\n${cardHtml}</div>\n${DASHBOARD_SCRIPT}`;
}

/**
 * Above a section's table: one labelled "Filter this list" box (a plain GET
 * form, so it works without the script), the status chips (links, same),
 * and the "Showing X of Y" line, read out when it changes.
 */
function listTools(id: SectionId, q: TableQuery, counts: Record<string, number>, hasStatus: boolean, shown: number, all: number, esc: Esc): string {
  const hidden = [['section', id], ['status', q.status === 'all' ? '' : q.status], ['sort', q.sort ?? ''], ['dir', q.sort ? q.dir : '']]
    .filter(([, v]) => v !== '')
    .map(([k, v]) => `<input type="hidden" name="${k}" value="${esc(v!)}">`).join('');
  const form = `<form method="get" class="phr-filter-form" role="search" aria-label="Filter this list">${hidden}
  <label for="phr-filter-${id}" class="form-label">Filter this list</label>
  <div class="input-group"><input type="search" class="form-control phr-filter-input" id="phr-filter-${id}" name="filter" value="${esc(q.filter)}" placeholder="a name, a word or a year" autocomplete="off">
  <button class="btn btn-primary" type="submit">Filter</button></div>
</form>`;
  const chips = hasStatus
    ? `<nav class="phr-chips" aria-label="Show by status">${STATUS_CHIPS
        .filter((c) => c.id !== 'other' || (counts.other ?? 0) > 0 || q.status === 'other')
        .map((c) => {
          const n = c.id === 'all' ? Object.values(counts).reduce((a, b) => a + b, 0) : (counts[c.id] ?? 0);
          const on = q.status === c.id;
          return `<a class="phr-chip${on ? ' is-active' : ''}" data-status="${c.id}" href="${linkQuery({ section: id, status: c.id, filter: q.filter, sort: q.sort, dir: q.sort ? q.dir : undefined })}"${on ? ' aria-current="true"' : ''}>${c.label} <span class="phr-chip-count">${n}</span></a>`;
        }).join('')}</nav>`
    : '';
  const count = `<p class="phr-filter-count" role="status" aria-live="polite" data-phr-count data-total="${all}">Showing ${shown} of ${all}</p>`;
  return `<div class="phr-tools">${form}${chips}${count}</div>`;
}

/** The two actions every row and detail view offers: Open file (a kept file only) and Show raw data. 44px targets. */
export function actions(r: StoredRecord, esc: Esc, base = ''): string {
  return `<span class="phr-row-actions">${openFile(r, esc, 'btn btn-outline-primary')}<a class="btn btn-link phr-show-raw" href="${recordHref(r, true, base)}">Show raw data</a></span>`;
}

/** "Open file" for a record that is a file kept in the user's vault; '' for any other record. */
function openFile(r: StoredRecord, esc: Esc, cls: string): string {
  // phr's own file route (routes/files.ts) opens a viewable file in the browser; core's /attachments link only downloads it.
  const file = fileOpenUrl(r.resource);
  return file ? `<a class="${cls} phr-open-file" href="${esc(file)}" target="_blank" rel="noopener">Open file</a> ` : '';
}

/** A picture's preview on the record's own page: only a type a browser shows as a picture, from phr's file route. */
function filePreview(r: StoredRecord, title: string, esc: Esc): string {
  const f = uploadedFile(r.resource);
  if (!f || !PREVIEW_TYPES.includes(f.contentType)) return '';
  return `<p class="phr-record-preview"><a href="${esc(`${FILE_ROUTE}${f.id}`)}" target="_blank" rel="noopener"><img class="phr-preview-img" src="${esc(`${FILE_ROUTE}${f.id}`)}" alt="Preview of ${esc(title)}" loading="lazy"></a></p>`;
}

/** The "Download" link beside "Open file" on a record's own page. */
function downloadFile(r: StoredRecord, esc: Esc): string {
  const file = fileOpenUrl(r.resource);
  return file ? `<a class="btn btn-outline-secondary phr-download-file" href="${esc(file)}?download=1">Download</a> ` : '';
}

/**
 * The "Add a note" form of one record (yourphr#1178): on that record's own page only,
 * bound to that record. phr-dashboard.js sends it to POST /api/phr/notes (CSRF and
 * sign-in as for any API call); the server checks the record is the user's own, so a
 * changed attribute only ever gets a "not found".
 */
function noteForm(r: StoredRecord, esc: Esc): string {
  const id = `phr-note-${r.id}`;
  return `<form class="phr-note-form" data-phr-note-form data-resource-type="${esc(r.resourceType)}" data-record-id="${esc(r.id)}" aria-labelledby="${esc(id)}-title">
<h3 class="h6" id="${esc(id)}-title">Add a note to this record</h3>
<p class="phr-hint">Your note is kept with this record, private to you (and anyone you share your records with). It never changes what your provider sent.</p>
<label class="form-label" for="${esc(id)}">Your note</label>
<textarea class="form-control" id="${esc(id)}" name="note" rows="4" maxlength="${NOTE_MAX_CHARS}" required placeholder="for example: ask Dr. X about this at my next visit"></textarea>
<div class="form-text">Up to ${NOTE_MAX_CHARS} characters.</div>
<button class="btn btn-primary mt-2" type="submit">Save note</button>
<p class="phr-note-status" role="status" aria-live="polite" data-phr-note-status></p>
</form>`;
}

export function ownNotes(list: readonly StoredRecord[], esc: Esc): string {
  return list
    .map((n) => `<li class="phr-note"><span class="badge bg-info text-dark">Your note</span> ${esc(String(n.resource.sent ?? '').slice(0, 10))}: ${esc(noteText(n.resource) ?? '')}</li>`)
    .join('');
}

export interface TableOptions {
  /** A status column with a pill (the four built sections). */
  status: boolean;
  /** Ruled-out and withdrawn records in their own bodies, under their own sub-headings. */
  grouped?: boolean;
  /** What the table is, for screen readers. */
  label: string;
  /** Header cells are sort links (a full section page). */
  sort?: { section: SectionId; q: TableQuery };
  /** The page holds every row, so the script may sort and filter in place. */
  complete?: boolean;
  /** Where record links go: '' (this page) or the dashboard page, for a widget on another page. */
  base?: string;
}

function headCell(label: string, key: SortKey | undefined, o: TableOptions, cls = ''): string {
  if (!key || !o.sort) return `<th scope="col"${cls ? ` class="${cls}"` : ''}>${label}</th>`;
  const { section, q } = o.sort;
  const on = q.sort === key;
  const next = on ? (q.dir === 'asc' ? 'desc' : 'asc') : (key === 'date' ? 'desc' : 'asc');
  const href = linkQuery({ section, status: q.status, filter: q.filter, sort: key, dir: next });
  return `<th scope="col" data-key="${key}" aria-sort="${on ? (q.dir === 'asc' ? 'ascending' : 'descending') : 'none'}"><a class="phr-sort" href="${href}">${label}</a></th>`;
}

/**
 * Rows in one table: what it is (icon, words, state in the record's own
 * words, "More about this"), a status pill, its stated date, who it came
 * from, and the actions. With `grouped`, ruled-out and withdrawn records
 * (already last, by the store's order) get their own body and sub-heading,
 * so sorting reorders inside a body and never mixes them with current ones.
 */
export function recordTable(rows: readonly StoredRecord[], esc: Esc, notes: Map<string, StoredRecord[]> = new Map(), o: TableOptions): string {
  const cols = o.status ? 5 : 4;
  const head = `<thead><tr>${headCell('What', 'name', o)}${o.status ? headCell('Status', 'status', o) : ''}${headCell('Date', 'date', o)}${headCell('From', undefined, o)}<th scope="col"><span class="visually-hidden">Actions</span></th></tr></thead>`;
  const bodies: string[] = [];
  let open = false;
  let group: string | undefined = '\0';
  for (const r of rows) {
    const v = viewOf(r);
    if (!open || (o.grouped && v.w.group !== group)) {
      if (open) bodies.push('</tbody>');
      group = v.w.group;
      const name = group === 'withdrawn' ? 'withdrawn' : group === 'ruled-out' ? 'ruled-out' : 'current';
      bodies.push(`<tbody class="phr-group phr-group-${name}" data-group="${name}">`);
      if (o.grouped && group) bodies.push(`<tr class="phr-group-head"><th colspan="${cols}" scope="colgroup">${group === 'withdrawn' ? 'Withdrawn by your provider (entered in error)' : 'Ruled out'}</th></tr>`);
      open = true;
    }
    bodies.push(rowHtml(r, v, esc, notes, o));
  }
  if (open) bodies.push('</tbody>');
  return `<div class="phr-table-wrap"><table class="table table-striped phr-table${o.status ? ' phr-table-typed' : ''}" data-phr-sortable${o.complete ? ' data-phr-complete="true"' : ''}><caption class="visually-hidden">${esc(o.label)}</caption>${head}${bodies.join('')}</table></div>`;
}

function rowHtml(r: StoredRecord, v: RowView, esc: Esc, notes: Map<string, StoredRecord[]>, o: TableOptions): string {
  const w = v.w;
  const title = w.titleFrom === 'narrative'
    ? `<span class="phr-prefix">In your provider's words:</span> ${esc(w.title)}`
    : esc(w.title);
  const mine = ownNotes(notes.get(`${r.resourceType}/${r.id}`) ?? [], esc);
  const fields = detailFields(r.resource).map((f) => `<dt>${esc(f.label)}</dt><dd>${esc(f.value)}</dd>`).join('');
  const theirs = providerNotes(r.resource).map((n) => `<blockquote class="phr-provider-note">${esc(n)}</blockquote>`).join('');
  const more = fields || theirs
    ? `<details class="phr-row-more"><summary>More about this</summary>${fields ? `<dl class="phr-more-fields">${fields}</dl>` : ''}${theirs}<p><a href="${recordHref(r, false, o.base)}">Open the full record</a></p></details>`
    : '';
  const date = v.date;
  return `<tr class="phr-row" data-bucket="${v.status.bucket}"><td class="phr-cell-what" data-label="What" data-sort="${esc(v.title.toLowerCase())}">${kindMarks(r.resourceType, esc)}<a class="phr-row-title" href="${recordHref(r, false, o.base)}"><strong>${title}</strong></a>${w.detail ? ` <span class="phr-row-detail">${esc(w.detail)}</span>` : ''}${more}${mine ? `<ul class="phr-notes">${mine}</ul>` : ''}</td>${o.status ? `<td class="phr-cell-status" data-label="Status" data-sort="${v.status.rank}">${pill(v.status, esc)}</td>` : ''}<td class="phr-cell-date" data-label="Date" data-sort="${esc(date)}">${date ? esc(date) : 'Not stated'}</td><td class="phr-cell-from" data-label="From">${esc(sourceWords(r.resource))}</td><td class="phr-cell-actions" data-label="Actions">${actions(r, esc, o.base)}</td></tr>`;
}

/** Where phr's Provenance says a record came from, in words: a provider's server by its host, never a guess. */
function cameFrom(provenance: readonly StoredRecord[]): { origin?: string; received?: string } {
  const p = provenance[0]?.resource as { recorded?: unknown; entity?: { what?: { identifier?: { system?: unknown } } }[] } | undefined;
  if (!p) return {};
  const system = typeof p.entity?.[0]?.what?.identifier?.system === 'string' ? p.entity[0].what.identifier.system : '';
  let origin: string | undefined;
  if (/^https?:\/\//.test(system)) {
    try { origin = new URL(system).host; } catch { origin = undefined; }
  }
  const received = typeof p.recorded === 'string' ? p.recorded.slice(0, 10) : undefined;
  return { ...(origin ? { origin } : {}), ...(received ? { received } : {}) };
}

/**
 * The stored JSON, indented, for a <pre>: escaped by the caller (whose
 * escape also writes brackets and braces as character references, so the
 * wiki's markup never reads a record's text as plugin or variable syntax).
 * Shows the same.
 */
const rawJson = (value: unknown, esc: Esc): string => esc(JSON.stringify(value, null, 2));

/**
 * One stored record's JSON in a <pre>, with a "Copy raw data" button
 * (yourphr#1187). The button starts hidden: the dashboard script shows it and
 * copies the <pre>'s text exactly (the JSON as stored, unescaped by the
 * browser), so without the script there is no button that does nothing.
 */
export const rawBlock = (value: unknown, esc: Esc, label = 'Copy raw data'): string =>
  `<div class="phr-raw-block"><p class="phr-raw-tools"><button type="button" class="btn btn-outline-secondary phr-copy-raw" data-phr-copy-raw hidden>${esc(label)}</button> <span class="phr-copy-status" role="status" aria-live="polite"></span></p><pre class="phr-raw-json"><code>${rawJson(value, esc)}</code></pre></div>`;

async function recordPage(phr: PhrManager, caller: PhrCaller, resourceType: string, id: string, technical: boolean, esc: Esc, pdfText: () => KeptPdfText | null): Promise<string> {
  const v = await phr.recordView(caller, resourceType, id);
  const back = '<p class="phr-back"><a href="?">Back to your health dashboard</a></p>';
  if (!v.record) return `<div class="phr-records phr-record">${back}<p class="phr-records-none">That record was not found in your health records.</p></div>\n${DASHBOARD_SCRIPT}`;
  const r = v.record;
  const w = rowWords(r.resource);
  const title = w.titleFrom === 'narrative' ? `In your provider's words: ${w.title}` : w.title;
  const raw = rawBlock(r.resource, esc);
  const rawProvenance = v.provenance.length
    ? `<h3 class="h6">Where it came from (its Provenance record, as stored)</h3>${v.provenance.map((p) => rawBlock(p.resource, esc, 'Copy this Provenance record')).join('')}`
    : '';
  if (technical) {
    return `<div class="phr-records phr-record phr-record-technical">
<p class="phr-back"><a href="${recordHref(r)}">Back to this record in plain words</a> · <a href="?">Back to your health dashboard</a></p>
<h2 class="h4">Raw data: ${esc(title)}</h2>
<p>This is the record exactly as it is stored in your health records, as your provider or you sent it.</p>
${uploadedFileUrl(r.resource) ? `<p>${openFile(r, esc, 'btn btn-primary')}</p>` : ''}
${raw}
${rawProvenance}
${deleteDocumentBlock(r, title, esc)}
</div>\n${DASHBOARD_SCRIPT}`;
  }
  const fields = detailFields(r.resource).map((f) => `<dt class="col-sm-3">${esc(f.label)}</dt><dd class="col-sm-9">${esc(f.value)}</dd>`).join('');
  const theirs = providerNotes(r.resource).map((n) => `<blockquote class="phr-provider-note">${esc(n)}</blockquote>`).join('');
  const mine = ownNotes(v.notes, esc);
  const from = cameFrom(v.provenance);
  const where = [
    sourceWords(r.resource),
    from.origin ? `Sent by ${from.origin}` : '',
    from.received ? `received ${from.received}` : ''
  ].filter((x) => x !== '').join(', ');
  const file = uploadedFileUrl(r.resource) !== undefined;
  const pdf = keptPdf(r);
  const pdfTextRead = pdf ? await readPdfText(pdfText(), pdf.id, caller.subject) : null;
  const status: RecordStatus = recordStatus(r.resource);
  return `<div class="phr-records phr-record">
${back}
<h2 class="h4 phr-record-title">${kindMarks(r.resourceType, esc)} ${esc(title)}</h2>
${w.detail ? `<p class="lead phr-record-summary">${pill(status, esc)} ${esc(w.detail)}</p>` : ''}
${file ? `<p>${openFile(r, esc, 'btn btn-primary')}${downloadFile(r, esc)}</p>` : ''}
${filePreview(r, title, esc)}
${pdfTextBlock(pdf, pdfTextRead, esc)}
${fields ? `<dl class="row phr-record-fields">${fields}</dl>` : ''}
${theirs ? `<h3 class="h6">Your provider's note</h3>${theirs}` : ''}
<h3 class="h6">Your notes</h3>
${mine ? `<ul class="phr-notes">${mine}</ul>` : '<p>You haven\'t added a note to this record. Use “Add a note” below.</p>'}
${noteForm(r, esc)}
${deleteDocumentBlock(r, title, esc)}
<h3 class="h6">Where this came from</h3>
<p class="phr-record-source">${esc(where)}</p>
<details class="phr-raw"><summary>Show raw data</summary>
<p class="phr-hint">Exactly as stored in your health records. <a href="${recordHref(r, true)}">Open on its own page</a></p>
${raw}
${rawProvenance}
</details>
</div>\n${DASHBOARD_SCRIPT}`;
}
