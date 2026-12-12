/**
 * [{PhrRecords}] — a user's health dashboard, inside ngdpbase's own page
 * layout (yourphr#1095, slice 1 of docs/design/phr-health-dashboard.md):
 * search, the newest records, then sections in the patient's own words
 * (Medical Concerns, Medications, Allergies, Immunizations), and
 * "Everything else" so nothing provided is hidden.
 *
 * Everything comes through PhrManager's one door, so a user sees only their
 * own records (or those of someone they act for by proxy). Server-rendered,
 * no client script; every value is escaped. The page reads:
 *
 *   ?q=words                         search results in place of Newest records
 *   ?section=<id>&page=<n>           one section, 50 rows a page
 *   ?record=Type/id                  one record in plain words, with your notes
 *   ?record=Type/id&view=technical   the stored FHIR record, exactly as kept
 *
 * Every row and every detail view offers "Show raw data" (the record's FHIR
 * JSON exactly as stored, never re-worded); a kept file (a DocumentReference
 * pointing into the vault) also offers "Open file" (Jim, 2026-12-11).
 * Anything that doesn't check out draws the dashboard.
 */
import type { ActorContext, PermissionSubject, SimplePlugin } from '@jwilleke/ngdpbase-types';
import type { DashboardSection, PhrCaller, PhrManager } from '../managers/PhrManager.js';
import type { StoredRecord } from '../managers/PhrRecordStore.js';
import type { HealthRecordsOn } from '../preferences.js';
import { noteText } from '../managers/notes.js';
import { PHR_RECEIVER } from '../importers/shims.js';
import {
  BUILT_SECTIONS, RECORD_REF, detailFields, providerNotes, rowWords, sectionInfo, sourceWords, uploadedFileUrl,
  type SectionId, type SectionInfo
} from '../sections.js';

interface Viewer { username?: string | null; isAuthenticated?: boolean; ipAddress?: string }
type Esc = (s: string) => string;

class NotAllowed extends Error {}

const recordHref = (r: StoredRecord, technical = false): string =>
  `?record=${encodeURIComponent(`${r.resourceType}/${r.id}`)}${technical ? '&amp;view=technical' : ''}`;

/** "12 medication records", "1 vaccination". */
const countWords = (s: SectionInfo, n: number): string => `${n} ${n === 1 ? s.one : s.many}`;

export function createPhrRecordsPlugin(records: () => PhrManager | null, healthRecordsOn: HealthRecordsOn): SimplePlugin {
  return {
    name: 'PhrRecords',
    // Who is looking decides what shows, so the page is never cached.
    volatile: true,
    async execute(context): Promise<string> {
      const esc = context.formatters.escapeHtml;
      const who = (context as { userContext?: Viewer }).userContext;
      if (!who?.isAuthenticated || !who.username) return '';
      if (!(await healthRecordsOn(who as unknown as ActorContext))) return '';
      const phr = records();
      if (!phr) return '<p class="text-muted">Health records aren\'t available right now.</p>';

      const caller: PhrCaller = {
        subject: who as unknown as PermissionSubject,
        ipAddress: who.ipAddress,
        enforceDeny: async () => { throw new NotAllowed(); }
      };
      const query = (context.query ?? {}) as Record<string, unknown>;
      const param = (k: string): string => (typeof query[k] === 'string' ? (query[k] as string).trim() : '');
      const q = param('q').slice(0, 200);

      try {
        const ref = param('record').match(RECORD_REF);
        if (ref) return await recordPage(phr, caller, ref[1]!, ref[2]!, param('view') === 'technical', esc);
        const section = BUILT_SECTIONS.find((s) => s.id === param('section'));
        if (section && !q) return await sectionPage(phr, caller, section.id, Number.parseInt(param('page'), 10) || 1, esc);
        return await dashboardPage(phr, caller, q, esc);
      } catch (err) {
        if (err instanceof NotAllowed) return '<p class="text-muted">You can\'t see these health records.</p>';
        // Never echo details: they could carry health data.
        return '<p class="text-muted">Your health records couldn\'t be shown right now.</p>';
      }
    }
  };
}

function searchForm(q: string, esc: Esc): string {
  return `<form method="get" class="phr-records-search my-3" role="search">
  <label for="phr-q" class="form-label">Find in your records</label>
  <div class="input-group"><input type="search" class="form-control" id="phr-q" name="q" value="${esc(q)}" placeholder="for example: glucose, prediabetes, 2019">
  <button class="btn btn-primary" type="submit">Find</button></div>
</form>`;
}

async function dashboardPage(phr: PhrManager, caller: PhrCaller, q: string, esc: Esc): Promise<string> {
  const d = await phr.dashboard(caller, { perSection: 5, recent: 10, ...(q ? { query: q } : {}) });
  const parts: string[] = [];
  if (d.recordTotal === 0) parts.push('<p class="phr-records-empty">You don\'t have any health records here yet.</p>');
  // Core's import screen (ngdpbase#2021), opened on phr's receiver.
  parts.push(`<p class="phr-records-import"><a class="btn btn-outline-primary btn-sm" href="/import?receiver=${encodeURIComponent(PHR_RECEIVER)}">Add records from a download</a> <span class="text-muted small">FHIR or C-CDA files, PDFs and images, or a zip of them</span></p>`);
  parts.push(searchForm(q, esc));
  if (q) {
    // Hidden kinds are left out first, so a hidden-only hit says "nothing matches" (yourphr#1105).
    const found = d.found ?? [];
    parts.push(found.length === 0
      ? `<p class="phr-records-none">Nothing in your records matches “${esc(q)}”.</p>`
      : `<h2 class="h5">Matching “${esc(q)}”</h2>${rowList(found, esc, d.notes)}`);
  } else if (d.recordTotal > 0) {
    parts.push(`<h2 class="h5">Newest records</h2>${rowList(d.recent, esc, d.notes)}`);
  }
  if (q) {
    // A search shows only its results, as the page always has; the sections are one click back.
    parts.push('<p class="phr-back"><a href="?">Back to your health dashboard</a></p>');
  } else if (d.recordTotal > 0) {
    for (const s of d.sections) parts.push(sectionBlock(s, esc, d.notes));
    parts.push(d.placedTotal === d.recordTotal
      ? `<p class="phr-records-countline text-muted">All ${d.recordTotal} of your records are in the sections above.</p>`
      : '<p class="phr-records-countline text-muted">Some records could not be placed in a section yet; they are still in your records and can be found with the search above.</p>');
  }
  return `<div class="phr-records phr-dashboard">${parts.join('\n')}</div>`;
}

function sectionBlock(s: DashboardSection, esc: Esc, notes: Map<string, StoredRecord[]>): string {
  const info = sectionInfo(s.id)!;
  const head = `<h2 class="h5 phr-section-title">${esc(info.label)} <span class="text-muted small">${esc(countWords(info, s.count))}</span></h2><p class="phr-section-question text-muted small">${esc(info.question)}</p>`;
  const body = s.count === 0
    ? `<p class="phr-section-empty">${s.id === 'other' ? 'Nothing else is in your records.' : `No ${esc(info.many)} in your records.`}</p>`
    : rowList(s.rows, esc, notes, true);
  const more = s.count > s.rows.length ? `<p class="phr-section-more"><a href="?section=${encodeURIComponent(s.id)}">See all ${s.count}</a></p>` : '';
  return `<section class="phr-section" id="phr-section-${esc(s.id)}">${head}${body}${more}</section>`;
}

async function sectionPage(phr: PhrManager, caller: PhrCaller, id: SectionId, page: number, esc: Esc): Promise<string> {
  const p = await phr.section(caller, id, page);
  const info = sectionInfo(id)!;
  const pages = Math.max(1, Math.ceil(p.count / p.pageSize));
  const parts = [
    '<p class="phr-back"><a href="?">Back to your health dashboard</a></p>',
    `<h2 class="h4">${esc(info.label)} <span class="text-muted small">${esc(countWords(info, p.count))}</span></h2>`,
    `<p class="text-muted">${esc(info.question)}</p>`
  ];
  if (p.count === 0) parts.push(`<p class="phr-section-empty">${id === 'other' ? 'Nothing else is in your records.' : `No ${esc(info.many)} in your records.`}</p>`);
  else if (p.rows.length === 0) parts.push('<p class="phr-section-empty">There is nothing on this page.</p>');
  else parts.push(rowList(p.rows, esc, p.notes, true));
  if (pages > 1) {
    const link = (n: number, label: string) => `<a href="?section=${encodeURIComponent(id)}&amp;page=${n}">${label}</a>`;
    parts.push(`<p class="phr-pages">${p.page > 1 ? `${link(p.page - 1, 'Previous')} ` : ''}Page ${Math.min(p.page, pages)} of ${pages}${p.page < pages ? ` ${link(p.page + 1, 'Next')}` : ''}</p>`);
  }
  return `<div class="phr-records phr-dashboard-section">${parts.join('\n')}</div>`;
}

/** The two actions every row and detail view offers: Open file (a kept file only) and Show raw data. */
function actions(r: StoredRecord, esc: Esc): string {
  return `<span class="phr-row-actions">${openFile(r, esc, 'btn btn-outline-primary btn-sm')}<a class="btn btn-link btn-sm phr-show-raw" href="${recordHref(r, true)}">Show raw data</a></span>`;
}

/** "Open file" for a record that is a file kept in the user's vault; '' for any other record. */
function openFile(r: StoredRecord, esc: Esc, cls: string): string {
  const file = uploadedFileUrl(r.resource);
  return file ? `<a class="${cls} phr-open-file" href="${esc(file)}" target="_blank" rel="noopener">Open file</a> ` : '';
}

function ownNotes(list: readonly StoredRecord[], esc: Esc): string {
  return list
    .map((n) => `<li class="phr-note"><span class="badge bg-info text-dark">Your note</span> ${esc(String(n.resource.sent ?? '').slice(0, 10))}: ${esc(noteText(n.resource) ?? '')}</li>`)
    .join('');
}

/**
 * Rows in one shape: what it is, phr's words for its state and date, who it
 * came from; then the actions. With `grouped`, ruled-out and withdrawn
 * records (already last, by the store's order) get their own sub-heading.
 */
function rowList(rows: readonly StoredRecord[], esc: Esc, notes: Map<string, StoredRecord[]> = new Map(), grouped = false): string {
  const out: string[] = [];
  let open = false;
  let group: string | undefined;
  const startList = () => { out.push('<ul class="phr-records-list">'); open = true; };
  for (const r of rows) {
    const w = rowWords(r.resource);
    if (grouped && w.group !== group) {
      group = w.group;
      if (open) out.push('</ul>');
      if (group) out.push(`<h3 class="h6 phr-group">${group === 'withdrawn' ? 'Withdrawn by your provider (entered in error)' : 'Ruled out'}</h3>`);
      startList();
    } else if (!open) startList();
    const title = w.titleFrom === 'narrative'
      ? `<span class="text-muted">In your provider's words:</span> ${esc(w.title)}`
      : esc(w.title);
    const mine = ownNotes(notes.get(`${r.resourceType}/${r.id}`) ?? [], esc);
    out.push(`<li class="phr-row"><a class="phr-row-title" href="${recordHref(r)}"><strong>${title}</strong></a>${w.detail ? `: ${esc(w.detail)}` : ''} <span class="text-muted phr-row-source">· ${esc(sourceWords(r.resource))}</span> ${actions(r, esc)}${mine ? `<ul class="phr-notes">${mine}</ul>` : ''}</li>`);
  }
  if (open) out.push('</ul>');
  return out.join('');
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
 * The stored JSON, indented, for a `<pre>`: escaped by the caller; brackets
 * and braces are also written as character references so the wiki's markup
 * never reads a record's text as plugin or variable syntax. Shows the same.
 */
const rawJson = (value: unknown, esc: Esc): string =>
  esc(JSON.stringify(value, null, 2)).replace(/\[/g, '&#91;').replace(/\]/g, '&#93;').replace(/\{/g, '&#123;').replace(/\}/g, '&#125;');

async function recordPage(phr: PhrManager, caller: PhrCaller, resourceType: string, id: string, technical: boolean, esc: Esc): Promise<string> {
  const v = await phr.recordView(caller, resourceType, id);
  const back = '<p class="phr-back"><a href="?">Back to your health dashboard</a></p>';
  if (!v.record) return `<div class="phr-records phr-record">${back}<p class="phr-records-none">That record was not found in your health records.</p></div>`;
  const r = v.record;
  const w = rowWords(r.resource);
  const title = w.titleFrom === 'narrative' ? `In your provider's words: ${w.title}` : w.title;
  const raw = `<pre class="phr-raw-json"><code>${rawJson(r.resource, esc)}</code></pre>`;
  const rawProvenance = v.provenance.length
    ? `<h3 class="h6">Where it came from (its Provenance record, as stored)</h3>${v.provenance.map((p) => `<pre class="phr-raw-json"><code>${rawJson(p.resource, esc)}</code></pre>`).join('')}`
    : '';
  if (technical) {
    return `<div class="phr-records phr-record phr-record-technical">
<p class="phr-back"><a href="${recordHref(r)}">Back to this record in plain words</a> · <a href="?">Back to your health dashboard</a></p>
<h2 class="h4">Raw data: ${esc(title)}</h2>
<p class="text-muted">This is the record exactly as it is stored in your health records, as your provider or you sent it.</p>
${uploadedFileUrl(r.resource) ? `<p>${openFile(r, esc, 'btn btn-primary')}</p>` : ''}
${raw}
${rawProvenance}
</div>`;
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
  return `<div class="phr-records phr-record">
${back}
<h2 class="h4 phr-record-title">${esc(title)}</h2>
${w.detail ? `<p class="lead phr-record-summary">${esc(w.detail)}</p>` : ''}
${file ? `<p>${openFile(r, esc, 'btn btn-primary')}</p>` : ''}
${fields ? `<dl class="row phr-record-fields">${fields}</dl>` : ''}
${theirs ? `<h3 class="h6">Your provider's note</h3>${theirs}` : ''}
<h3 class="h6">Your notes</h3>
${mine ? `<ul class="phr-notes">${mine}</ul>` : '<p class="text-muted">You haven\'t added a note to this record. Use “Add a note” below.</p>'}
<h3 class="h6">Where this came from</h3>
<p class="phr-record-source">${esc(where)}</p>
<details class="phr-raw"><summary>Show raw data</summary>
<p class="text-muted small">Exactly as stored in your health records. <a href="${recordHref(r, true)}">Open on its own page</a></p>
${raw}
${rawProvenance}
</details>
</div>`;
}
