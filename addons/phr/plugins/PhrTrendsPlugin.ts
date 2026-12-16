/**
 * [{PhrTrends}] — lab and vital trends over time (yourphr#940, slice 1): one
 * chart per lab or measurement, grouped only by the LOINC code each record
 * states (trends.ts says how, and what is never merged).
 *
 * Server-rendered inline SVG and HTML, no script at all: no inline script, no
 * on*= handler, no javascript: URL (ngdpbase's CSP contract). Every chart has
 * a table of the exact numbers under it (for screen readers, keyboards and
 * print), and every reading links to its record on My Health Records.
 *
 *   ?code=<loinc>          one lab or measurement (also the plugin's code='…')
 *
 * One door call (PhrManager.observations), one audit event per view.
 */
import type { ActorContext, PermissionSubject, SimplePlugin } from '@jwilleke/ngdpbase-types';
import type { PhrCaller, PhrManager } from '../managers/PhrManager.js';
import type { HealthRecordsOn } from '../preferences.js';
import {
  BP_PANEL_CODES, DIASTOLIC_CODE, LOINC_CODE, SYSTOLIC_CODE, TRENDS_LIMIT, buildTrends, gapsOf, joinedRuns, pointWords, rangeWords, readingCount, spanWords,
  type TrendLine, type TrendPoint, type TrendSeries, type Trends, type UnchartedItem
} from '../trends.js';

interface Viewer { username?: string | null; isAuthenticated?: boolean; ipAddress?: string }
export type Esc = (s: string) => string;
class NotAllowed extends Error {}

/** The wiki reads [ ] { } in a plugin's output as its own markup, so record text never carries them raw. */
const bracketSafe = (s: string): string => s.replace(/\[/g, '&#91;').replace(/\]/g, '&#93;').replace(/\{/g, '&#123;').replace(/\}/g, '&#125;');

/** Where a reading's record opens: the dashboard's detail view. */
export const RECORDS_PAGE = '/view/my-health-records';
export const recordLink = (ref: string): string => RECORDS_PAGE + '?record=' + encodeURIComponent(ref);
const DAY_MS = 86_400_000;

export function createPhrTrendsPlugin(records: () => PhrManager | null, healthRecordsOn: HealthRecordsOn): SimplePlugin {
  return {
    name: 'PhrTrends',
    // Who is looking decides what shows, so the page is never cached.
    volatile: true,
    async execute(context, params): Promise<string> {
      const esc: Esc = (s) => bracketSafe(context.formatters.escapeHtml(s));
      const who = (context as { userContext?: Viewer }).userContext;
      if (!who?.isAuthenticated || !who.username) return '';
      if (!(await healthRecordsOn(who as unknown as ActorContext))) return '';
      const phr = records();
      if (!phr) return '<p class="phr-note-line">Health records aren\'t available right now.</p>';
      const caller: PhrCaller = {
        subject: who as unknown as PermissionSubject,
        ipAddress: who.ipAddress,
        enforceDeny: async () => { throw new NotAllowed(); }
      };
      const query = (context.query ?? {}) as Record<string, unknown>;
      const fromQuery = typeof query.code === 'string' ? query.code.trim() : '';
      const fromParam = typeof (params as Record<string, unknown> | undefined)?.code === 'string' ? String((params as Record<string, unknown>).code).trim() : '';
      const asked = (fromQuery || fromParam).slice(0, 20);
      try {
        const read = await phr.observations(caller, TRENDS_LIMIT);
        return renderTrends(buildTrends(read.records, read.truncated), asked, esc);
      } catch (err) {
        if (err instanceof NotAllowed) return '<p class="phr-note-line">You can\'t see these health records.</p>';
        // Never echo details: they could carry health data.
        return '<p class="phr-note-line">Your health trends couldn\'t be shown right now.</p>';
      }
    }
  };
}

/** Does a series answer ?code=? Any blood pressure code finds the blood pressure chart. */
function answers(s: TrendSeries, code: string): boolean {
  if (s.code === code) return true;
  return s.kind === 'bp' && [...BP_PANEL_CODES, SYSTOLIC_CODE, DIASTOLIC_CODE].includes(code);
}

const STATUS_WORDS: Record<string, string> = {
  final: 'Final', amended: 'Amended', corrected: 'Corrected', preliminary: 'Preliminary (not final)',
  registered: 'Registered (no final result yet)', unknown: 'Unknown', 'not stated': 'Not stated', '': 'Not stated'
};
export const statusWords = (s: string): string => STATUS_WORDS[s] ?? s;

/** The whole trends page, from grouped trends. Exported for tests. */
export function renderTrends(t: Trends, asked: string, esc: Esc): string {
  const parts: string[] = [];
  parts.push('<p class="phr-back"><a href="' + RECORDS_PAGE + '">Back to your health dashboard</a></p>');
  parts.push('<p class="phr-trends-intro">Each chart shows one lab test or measurement over time, exactly as your providers sent it. Results are put together only when they carry the same standard lab code (LOINC) and the same unit; nothing is converted or estimated. Each dot opens its record.</p>');
  if (t.truncated) parts.push('<p class="phr-note-line">You have more than ' + TRENDS_LIMIT.toLocaleString('en-US') + ' results; these charts use the newest ' + TRENDS_LIMIT.toLocaleString('en-US') + '.</p>');

  const charted = t.series.filter((s) => readingCount(s) >= 2);
  const single = t.series.filter((s) => readingCount(s) === 1);
  let focus = '';
  if (asked) {
    if (!LOINC_CODE.test(asked)) {
      parts.push('<p class="phr-note-line">“' + esc(asked) + '” isn\'t a lab code. Showing all your trends.</p>');
    } else if (!t.series.some((s) => answers(s, asked))) {
      parts.push('<p class="phr-note-line">None of your results carry the lab code ' + esc(asked) + '. <a href="?">Show all your trends</a></p>');
    } else {
      focus = asked;
    }
  }
  if (t.series.length === 0 && t.uncoded.length === 0 && t.uncharted.length === 0 && t.excluded.length === 0) {
    parts.push('<p class="phr-records-empty">You don\'t have any lab results or measurements here yet.</p>');
    return wrap(parts);
  }
  if (t.series.length > 0) parts.push(picker(t.series, focus, esc));

  const shownCharts = focus ? charted.filter((s) => answers(s, focus)) : charted;
  const shownSingle = focus ? single.filter((s) => answers(s, focus)) : single;
  shownCharts.forEach((s, i) => parts.push(chartCard(s, i, esc)));
  if (charted.length === 0 && !focus && t.series.length > 0) parts.push('<p class="phr-section-empty">None of your labs or measurements has two readings yet, so there is nothing to chart. Each one is listed below.</p>');
  if (shownSingle.length > 0) parts.push(singleCard(shownSingle, esc));
  if (!focus) parts.push(notChartedBlock(t, esc));
  else parts.push('<p class="phr-back"><a href="?">Show all your trends</a></p>');
  return wrap(parts);
}

function wrap(parts: string[]): string {
  return '<div class="phr-records phr-trends">' + parts.join('\n') + '</div>';
}

/** Plain links, one per lab or measurement: no script needed. */
function picker(series: readonly TrendSeries[], focus: string, esc: Esc): string {
  const items = series.map((s) => {
    const on = focus !== '' && answers(s, focus);
    const label = s.name + (s.unit ? ' (' + s.unit + ')' : '');
    return '<li><a class="phr-chip' + (on ? ' is-active' : '') + '" href="?code=' + encodeURIComponent(s.code) + '"' + (on ? ' aria-current="true"' : '') + '>' + esc(label) + ' <span class="phr-chip-count">' + readingCount(s) + '</span></a></li>';
  }).join('');
  const all = '<li><a class="phr-chip' + (focus ? '' : ' is-active') + '" href="?"' + (focus ? '' : ' aria-current="true"') + '>All</a></li>';
  return '<nav class="phr-trend-picker" aria-label="Choose a lab or measurement"><p class="phr-hint">Choose one to see it on its own:</p><ul class="phr-chips">' + all + items + '</ul></nav>';
}

const fmt = (n: number): string => (Math.abs(n) >= 100 ? String(Math.round(n)) : String(Number(n.toPrecision(3))));
const px = (n: number): string => n.toFixed(1);

/** About five round numbers across [lo, hi]. */
export function niceTicks(lo: number, hi: number, want = 5): number[] {
  if (!(hi > lo)) return [lo];
  const raw = (hi - lo) / want;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(Number(v.toPrecision(12)));
  return out;
}

/** Date ticks on month boundaries, at most six. */
export function dateTicks(t0: number, t1: number): { t: number; label: string }[] {
  const months = (t1 - t0) / (30.44 * DAY_MS);
  const step = [1, 2, 3, 6, 12, 24, 60, 120].find((s) => months / s <= 6) ?? 240;
  const d = new Date(t0);
  const startOfMonth = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  const idx = d.getUTCFullYear() * 12 + d.getUTCMonth() + (t0 > startOfMonth ? 1 : 0);
  const out: { t: number; label: string }[] = [];
  for (let n = Math.ceil(idx / step) * step; out.length < 12; n += step) {
    const t = Date.UTC(Math.floor(n / 12), n % 12, 1);
    if (t > t1) break;
    out.push({ t, label: step >= 12 ? String(Math.floor(n / 12)) : new Date(t).toISOString().slice(0, 7) });
  }
  return out;
}

const VB = { w: 640, h: 280, l: 64, r: 20, t: 20, b: 44 };

/** One series as an inline SVG: proportional dates, broken at gaps, stated ranges only. */
export function chartSvg(s: TrendSeries, idBase: string, esc: Esc): string {
  const pts = s.lines.flatMap((l) => l.points);
  let t0 = Math.min(...pts.map((p) => p.time));
  let t1 = Math.max(...pts.map((p) => p.time));
  if (t1 === t0) { t0 -= DAY_MS; t1 += DAY_MS; }
  const values = pts.flatMap((p) => [p.value, ...(p.range?.low !== undefined ? [p.range.low] : []), ...(p.range?.high !== undefined ? [p.range.high] : [])]);
  let v0 = Math.min(...values);
  let v1 = Math.max(...values);
  const pad = (v1 - v0) * 0.1 || Math.abs(v1) * 0.1 || 1;
  v0 -= pad; v1 += pad;
  const ticks = niceTicks(v0, v1);
  v0 = Math.min(v0, ticks[0]!); v1 = Math.max(v1, ticks[ticks.length - 1]!);
  const iw = VB.w - VB.l - VB.r;
  const ih = VB.h - VB.t - VB.b;
  const x = (t: number): number => VB.l + ((t - t0) / (t1 - t0)) * iw;
  const y = (v: number): number => VB.t + (1 - (v - v0) / (v1 - v0)) * ih;
  const out: string[] = [];
  const latest = s.lines.map((l) => l.points[l.points.length - 1]).filter((p): p is TrendPoint => p !== undefined);
  const first = pts.reduce((a, b) => (b.time < a.time ? b : a));
  const desc = s.name + ': ' + readingCount(s) + ' readings from ' + first.date.slice(0, 10) + ' to ' + latest[0]!.date.slice(0, 10) + '. Latest: '
    + latest.map((p, i) => (s.kind === 'bp' ? (i === 0 ? 'systolic ' : 'diastolic ') : '') + pointWords(p)).join(', ') + '. Every reading is in the table below.';
  out.push('<svg class="phr-trend-svg" viewBox="0 0 ' + VB.w + ' ' + VB.h + '" role="img" aria-labelledby="' + idBase + '-t ' + idBase + '-d" preserveAspectRatio="xMidYMid meet">');
  out.push('<title id="' + idBase + '-t">' + esc(s.name + (s.unit ? ' (' + s.unit + ')' : '')) + '</title><desc id="' + idBase + '-d">' + esc(desc) + '</desc>');
  // Grid and axes.
  for (const v of ticks) out.push('<line class="phr-trend-grid" x1="' + VB.l + '" x2="' + (VB.w - VB.r) + '" y1="' + px(y(v)) + '" y2="' + px(y(v)) + '"/><text class="phr-trend-tick" x="' + (VB.l - 8) + '" y="' + px(y(v) + 4) + '" text-anchor="end">' + esc(fmt(v)) + '</text>');
  for (const d of dateTicks(t0, t1)) out.push('<line class="phr-trend-grid" x1="' + px(x(d.t)) + '" x2="' + px(x(d.t)) + '" y1="' + VB.t + '" y2="' + (VB.h - VB.b) + '"/><text class="phr-trend-tick" x="' + px(x(d.t)) + '" y="' + (VB.h - VB.b + 18) + '" text-anchor="middle">' + d.label + '</text>');
  out.push('<line class="phr-trend-axis" x1="' + VB.l + '" x2="' + (VB.w - VB.r) + '" y1="' + (VB.h - VB.b) + '" y2="' + (VB.h - VB.b) + '"/>');
  if (s.unit) out.push('<text class="phr-trend-tick" x="' + (VB.l - 8) + '" y="' + (VB.t - 6) + '" text-anchor="end">' + esc(s.unit) + '</text>');
  // Stated ranges: one band when every reading states the same one, else a bar at each reading that states one.
  if (s.kind === 'single') {
    const line = s.lines[0]!;
    const r0 = line.points[0]?.range;
    const same = r0?.low !== undefined && r0.high !== undefined && line.points.every((p) => p.range?.low === r0.low && p.range?.high === r0.high);
    if (same) {
      out.push('<rect class="phr-trend-band" x="' + px(x(line.points[0]!.time)) + '" width="' + px(Math.max(x(line.points[line.points.length - 1]!.time) - x(line.points[0]!.time), 2)) + '" y="' + px(y(r0.high!)) + '" height="' + px(Math.max(y(r0.low!) - y(r0.high!), 1)) + '"><title>' + esc('Normal range stated by the lab: ' + rangeWords(r0, s.unit)) + '</title></rect>');
    } else {
      for (const p of line.points) {
        if (p.range?.low === undefined || p.range.high === undefined) continue;
        out.push('<line class="phr-trend-rangebar" x1="' + px(x(p.time)) + '" x2="' + px(x(p.time)) + '" y1="' + px(y(p.range.high)) + '" y2="' + px(y(p.range.low)) + '"/>');
      }
    }
  }
  // Gaps longer than GAP_DAYS: the line breaks, and a dashed mark on the axis says so.
  for (const g of gapsOf(s.lines[0]!.points)) {
    out.push('<line class="phr-trend-gap" x1="' + px(x(g.from.time)) + '" x2="' + px(x(g.to.time)) + '" y1="' + (VB.h - VB.b - 4) + '" y2="' + (VB.h - VB.b - 4) + '"><title>' + esc('No readings for ' + spanWords(g.days)) + '</title></line>');
  }
  s.lines.forEach((l, li) => {
    for (const run of joinedRuns(l.points)) {
      out.push('<polyline class="phr-trend-line phr-trend-line-' + (li + 1) + '" points="' + run.map((p) => px(x(p.time)) + ',' + px(y(p.value))).join(' ') + '"/>');
    }
    for (const p of l.points) out.push(marker(p, l, li, x(p.time), y(p.value), s, esc));
  });
  out.push('</svg>');
  return out.join('');
}

/** One reading: a dot (a square for diastolic), open when not final or a limit, ringed when out of range. Links to its record. */
function marker(p: TrendPoint, l: TrendLine, li: number, cx: number, cy: number, s: TrendSeries, esc: Esc): string {
  const cls = 'phr-trend-pt phr-trend-pt-' + (li + 1) + (p.joined ? '' : ' phr-trend-open');
  const shape = li === 1
    ? '<rect class="' + cls + '" x="' + px(cx - 5) + '" y="' + px(cy - 5) + '" width="10" height="10"/>'
    : '<circle class="' + cls + '" cx="' + px(cx) + '" cy="' + px(cy) + '" r="5"/>';
  const ring = p.flag?.out ? '<circle class="phr-trend-flag" cx="' + px(cx) + '" cy="' + px(cy) + '" r="9"/>' : '';
  const words = (s.kind === 'bp' ? l.label + ': ' : '') + pointWords(p) + ' on ' + p.date.slice(0, 10) + (p.flag ? ', ' + p.flag.words : '') + (p.joined ? '' : ', ' + (p.comparator ? 'stated as a limit' : statusWords(p.status))) + '. ' + p.source;
  return '<a href="' + recordLink(p.ref) + '" tabindex="-1">' + ring + shape + '<title>' + esc(words) + '</title></a>';
}

/** A chart, its plain-words notes, and every reading as a table. */
function chartCard(s: TrendSeries, i: number, esc: Esc): string {
  const id = 'phr-trend-' + (i + 1);
  const pts = s.lines[0]!.points;
  const span = Math.round((pts[pts.length - 1]!.time - pts[0]!.time) / DAY_MS);
  const notes: string[] = [];
  notes.push(readingCount(s) + ' readings from ' + esc(pts[0]!.date.slice(0, 10)) + ' to ' + esc(pts[pts.length - 1]!.date.slice(0, 10)) + (span > 0 ? ' (' + spanWords(span) + ')' : '') + '.');
  for (const g of gapsOf(pts)) notes.push('No readings between ' + esc(g.from.date.slice(0, 10)) + ' and ' + esc(g.to.date.slice(0, 10)) + ' (' + spanWords(g.days) + '): the line is broken there.');
  const open = s.lines.flatMap((l) => l.points).filter((p) => !p.joined);
  if (open.length) notes.push('Open markers are readings that are not final or are stated as a limit (for example “&lt;5”); they are not joined into the line.');
  if (s.otherUnits.length) notes.push('This test is also reported in ' + esc(s.otherUnits.join(', ')) + '; that is shown separately and never converted.');
  const ranged = pts.some((p) => p.range?.low !== undefined && p.range.high !== undefined);
  if (ranged && s.kind === 'single') notes.push('The shaded area or bars are the normal range the lab stated with each result.');
  if (s.kind === 'bp') notes.push('Dots are the top number (systolic); squares are the bottom number (diastolic).');
  const head = '<header class="phr-card-head"><span class="phr-icon-tile" aria-hidden="true"><i class="fas fa-chart-line"></i></span><h2 class="phr-card-title" id="' + id + '-h">' + esc(s.name) + '</h2><span class="phr-count">' + esc((s.unit ? s.unit + ' · ' : '') + 'LOINC ' + s.code) + '</span></header>';
  return '<section class="phr-card phr-accent-trends phr-trend" id="' + id + '" aria-labelledby="' + id + '-h" data-code="' + esc(s.code) + '">' + head
    + '<figure class="phr-trend-figure">' + chartSvg(s, id, esc) + '<figcaption class="phr-trend-notes">' + notes.map((n) => '<span>' + n + '</span>').join(' ') + '</figcaption></figure>'
    + '<details class="phr-trend-data"><summary>Every reading, as a table</summary>' + seriesTable(s, esc) + '</details></section>';
}

function flagCell(p: TrendPoint, esc: Esc): string {
  if (!p.flag) return 'None stated';
  return esc(p.flag.words) + (p.flag.from === 'range' ? ' <span class="phr-hint">(compared with the stated range)</span>' : '');
}

/** Every reading of a series, newest first, exact as stated. */
function seriesTable(s: TrendSeries, esc: Esc): string {
  const bp = s.kind === 'bp';
  const head = '<thead><tr><th scope="col">Date</th>' + (bp ? '<th scope="col">Systolic</th><th scope="col">Diastolic</th>' : '<th scope="col">Value</th><th scope="col">Normal range stated</th>') + '<th scope="col">Flag</th><th scope="col">Status</th><th scope="col">From</th><th scope="col"><span class="visually-hidden">Record</span></th></tr></thead>';
  const rows: string[] = [];
  const main = s.lines[0]!.points;
  for (let i = main.length - 1; i >= 0; i--) {
    const p = main[i]!;
    const d = bp ? s.lines[1]!.points.find((q) => q.ref === p.ref) : undefined;
    const flags = bp ? [p, d].filter((q): q is TrendPoint => !!q?.flag).map((q) => flagCell(q, esc)).join('; ') || 'None stated' : flagCell(p, esc);
    rows.push('<tr><td>' + esc(p.date.slice(0, 10)) + '</td>' + (bp
      ? '<td>' + esc(pointWords(p)) + '</td><td>' + (d ? esc(pointWords(d)) : 'Not stated') + '</td>'
      : '<td>' + esc(pointWords(p)) + '</td><td>' + (esc(rangeWords(p.range, p.unit)) || 'Not stated') + '</td>')
      + '<td>' + flags + '</td><td>' + esc(statusWords(p.status)) + '</td><td>' + esc(p.source) + '</td><td><a href="' + recordLink(p.ref) + '">Open record</a></td></tr>');
  }
  return '<div class="phr-table-wrap"><table class="table table-striped phr-table"><caption class="visually-hidden">' + esc(s.name + ', every reading') + '</caption>' + head + '<tbody>' + rows.join('') + '</tbody></table></div>';
}

/** Labs and measurements with one reading: listed, so nothing is hidden. */
function singleCard(list: readonly TrendSeries[], esc: Esc): string {
  const rows = list.map((s) => {
    const p = s.lines[0]!.points[0]!;
    const d = s.kind === 'bp' ? s.lines[1]!.points[0] : undefined;
    const value = d ? pointWords(p) + ' / ' + pointWords(d) : pointWords(p);
    return '<tr><td><strong>' + esc(s.name) + '</strong> <span class="phr-hint">LOINC ' + esc(s.code) + '</span></td><td>' + esc(value) + '</td><td>' + esc(p.date.slice(0, 10)) + '</td><td>' + (esc(rangeWords(p.range, p.unit)) || 'Not stated') + '</td><td>' + flagCell(p, esc) + '</td><td>' + esc(statusWords(p.status)) + '</td><td>' + esc(p.source) + '</td><td><a href="' + recordLink(p.ref) + '">Open record</a></td></tr>';
  }).join('');
  return '<section class="phr-card phr-accent-trends phr-trend-single" id="phr-trend-single" aria-labelledby="phr-trend-single-h"><header class="phr-card-head"><span class="phr-icon-tile" aria-hidden="true"><i class="fas fa-vial"></i></span><h2 class="phr-card-title" id="phr-trend-single-h">Labs and measurements with one reading</h2><span class="phr-count">' + list.length + '</span></header>'
    + '<p class="phr-section-question">A chart needs two readings. These have one so far.</p>'
    + '<div class="phr-table-wrap"><table class="table table-striped phr-table"><caption class="visually-hidden">Labs and measurements with one reading</caption><thead><tr><th scope="col">What</th><th scope="col">Value</th><th scope="col">Date</th><th scope="col">Normal range stated</th><th scope="col">Flag</th><th scope="col">Status</th><th scope="col">From</th><th scope="col"><span class="visually-hidden">Record</span></th></tr></thead><tbody>' + rows + '</tbody></table></div></section>';
}

function itemTable(items: readonly UnchartedItem[], label: string, esc: Esc): string {
  const rows = items.map((it) => '<tr><td>' + esc(it.name) + '</td><td>' + esc(it.value) + '</td><td>' + (it.date ? esc(it.date) : 'Not stated') + '</td><td>' + esc(it.why) + '</td><td>' + esc(it.source) + '</td><td><a href="' + recordLink(it.ref) + '">Open record</a></td></tr>').join('');
  return '<div class="phr-table-wrap"><table class="table table-striped phr-table"><caption class="visually-hidden">' + esc(label) + '</caption><thead><tr><th scope="col">What</th><th scope="col">Value</th><th scope="col">Date</th><th scope="col">Why it isn\'t charted</th><th scope="col">From</th><th scope="col"><span class="visually-hidden">Record</span></th></tr></thead><tbody>' + rows + '</tbody></table></div>';
}

/** Everything that isn't on a chart, and why: never silently dropped. */
function notChartedBlock(t: Trends, esc: Esc): string {
  const blocks: string[] = [];
  if (t.uncoded.length) blocks.push('<details class="phr-trend-uncoded"><summary>Results without a standard lab code: ' + t.uncoded.length + ' (not grouped)</summary><p class="phr-hint">These numbers carry no LOINC code, so they are not put together with anything, even when the names look alike.</p>' + itemTable(t.uncoded, 'Results without a standard lab code', esc) + '</details>');
  if (t.uncharted.length) blocks.push('<details class="phr-trend-uncharted"><summary>Results that can\'t be charted: ' + t.uncharted.length + '</summary><p class="phr-hint">Words rather than numbers, or no date stated.</p>' + itemTable(t.uncharted, 'Results that can\'t be charted', esc) + '</details>');
  if (t.excluded.length) blocks.push('<details class="phr-trend-excluded"><summary>Left out of the charts: ' + t.excluded.length + ' withdrawn or cancelled</summary><p class="phr-hint">Your provider marked these as entered in error or cancelled, so they are not drawn as readings. They are still in your records.</p>' + itemTable(t.excluded, 'Results left out of the charts', esc) + '</details>');
  if (!blocks.length) return '';
  return '<section class="phr-card phr-accent-trends phr-trend-other" aria-labelledby="phr-trend-other-h"><header class="phr-card-head"><span class="phr-icon-tile" aria-hidden="true"><i class="fas fa-list"></i></span><h2 class="phr-card-title" id="phr-trend-other-h">Not on a chart</h2></header>' + blocks.join('') + '</section>';
}

