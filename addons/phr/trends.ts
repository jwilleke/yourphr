/**
 * Lab and vital trends (yourphr#940, slice 1): a user's numeric Observations,
 * grouped into one series per stated LOINC code and unit, ready to draw.
 *
 * Clinical honesty rules (Jim, 2026-12-11; yourphr#1093):
 *   - Grouped only by the LOINC code the record states (code.coding with
 *     system http://loinc.org). Nothing is matched by name, so a result
 *     without a LOINC code is never merged with anything: it is listed on its
 *     own under "not grouped".
 *   - One code reported in two units is two series. Nothing is converted.
 *   - Entered-in-error and cancelled results are left out of every chart and
 *     counted (and listed), never drawn as normal points. Results that are not
 *     final (preliminary, registered, no status) and values stated as a limit
 *     ("<5") are drawn as open markers and never joined into the line.
 *   - A reference band is drawn only from a stated referenceRange low/high in
 *     the value's own unit. A flag is the record's own interpretation, or a
 *     plain comparison with that stated range, labelled as such.
 *   - Blood pressure panels (85354-9, 55284-4) pair the systolic (8480-6) and
 *     diastolic (8462-4) components of the same Observation.
 *
 * Pure: no database, no HTML. The plugin (plugins/PhrTrendsPlugin.ts) draws it.
 */
import type { StoredRecord } from './managers/PhrRecordStore.js';
import { recordName } from './display.js';
import { sourceWords } from './sections.js';

/** The most Observations one trends page reads, in one audited call: plenty for a household. */
export const TRENDS_LIMIT = 2000;
export const LOINC_SYSTEM = 'http://loinc.org';
/** Blood pressure panels whose components are paired on one chart. */
export const BP_PANEL_CODES: readonly string[] = ['85354-9', '55284-4'];
export const SYSTOLIC_CODE = '8480-6';
export const DIASTOLIC_CODE = '8462-4';
/** A gap between two readings longer than this breaks the line (and is said in words). */
export const GAP_DAYS = 365;
/** Statuses that take a result out of the charts altogether. */
export const EXCLUDED_STATUSES: readonly string[] = ['entered-in-error', 'cancelled'];
/** Statuses drawn as ordinary, joined points. Anything else is drawn open and never joined. */
export const FINAL_STATUSES: readonly string[] = ['final', 'amended', 'corrected'];

const DAY_MS = 86_400_000;
/** A LOINC code's shape: digits, a dash, one check digit (LP part codes are not results). */
export const LOINC_CODE = /^\d{1,7}-\d$/;

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? v as Json : undefined);
const arr = (v: unknown): Json[] => (Array.isArray(v) ? v.map(obj).filter((x): x is Json => x !== undefined) : []);
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** The first LOINC coding a code states: its code and display, or undefined. */
export function loincOf(code: unknown): { code: string; display?: string } | undefined {
  for (const c of arr(obj(code)?.coding)) {
    const value = str(c.code);
    if (str(c.system) === LOINC_SYSTEM && LOINC_CODE.test(value)) {
      const display = str(c.display);
      return display ? { code: value, display } : { code: value };
    }
  }
  return undefined;
}

/** The date a measurement states it was taken (effective[x] only, never when it was filed). */
export function effectiveDate(resource: Json): string | undefined {
  for (const v of [resource.effectiveDateTime, resource.effectiveInstant, obj(resource.effectivePeriod)?.start]) {
    const s = str(v);
    if (/^\d{4}(-\d{2}(-\d{2})?)?/.test(s)) return s;
  }
  return undefined;
}

/**
 * A stated date as a time for the x-axis. A dateTime with a time and an
 * explicit zone (Z or +hh:mm) is that exact instant, so two readings on one
 * day keep their order; a time with no zone is read as stated (UTC wall
 * clock); a partial date counts from its start.
 */
export function dateTime(date: string): number | undefined {
  const m = date.match(/^(\d{4})(?:-(\d{2}))?(?:-(\d{2}))?(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?/);
  if (!m) return undefined;
  if (m[4] && m[7]) {
    const instant = Date.parse(date);
    if (Number.isFinite(instant)) return instant;
  }
  const t = Date.UTC(Number(m[1]), m[2] ? Number(m[2]) - 1 : 0, m[3] ? Number(m[3]) : 1,
    m[4] ? Number(m[4]) : 0, m[5] ? Number(m[5]) : 0, m[6] ? Number(m[6]) : 0);
  return Number.isFinite(t) ? t : undefined;
}

const INTERPRETATION_WORDS: Record<string, string> = {
  H: 'High', HH: 'Critically high', HU: 'Very high', L: 'Low', LL: 'Critically low', LU: 'Very low',
  A: 'Abnormal', AA: 'Critically abnormal', N: 'Normal', POS: 'Positive', NEG: 'Negative'
};

export interface Flag {
  words: string;
  /** 'record': the record's own interpretation. 'range': compared here with its stated range. */
  from: 'record' | 'range';
  /** Outside its normal range, by the record's word or the comparison. */
  out: boolean;
}

/** The record's own interpretation, in words, or undefined. */
function statedFlag(resource: Json): Flag | undefined {
  for (const i of arr(resource.interpretation)) {
    for (const c of arr(i.coding)) {
      const code = str(c.code).toUpperCase();
      if (INTERPRETATION_WORDS[code]) return { words: INTERPRETATION_WORDS[code]!, from: 'record', out: code !== 'N' && code !== 'NEG' };
    }
    const text = str(i.text) || str(arr(i.coding)[0]?.display);
    if (text) return { words: text, from: 'record', out: !/^normal$/i.test(text) };
  }
  return undefined;
}

export interface StatedRange { low?: number; high?: number; text?: string }

/** The first stated reference range, with its low/high kept only when they are in the value's unit. */
function statedRange(resource: Json, unit: string): StatedRange | undefined {
  const r = arr(resource.referenceRange)[0];
  if (!r) return undefined;
  const bound = (q: Json | undefined): number | undefined => {
    const v = num(q?.value);
    if (v === undefined) return undefined;
    const u = str(q?.unit) || str(q?.code);
    return u === '' || u === unit ? v : undefined;
  };
  const low = bound(obj(r.low));
  const high = bound(obj(r.high));
  const text = str(r.text);
  if (low === undefined && high === undefined && !text) return undefined;
  return { ...(low !== undefined ? { low } : {}), ...(high !== undefined ? { high } : {}), ...(text ? { text } : {}) };
}

function comparedFlag(value: number, range: StatedRange | undefined): Flag | undefined {
  if (!range || (range.low === undefined && range.high === undefined)) return undefined;
  if (range.high !== undefined && value > range.high) return { words: 'Above the stated range', from: 'range', out: true };
  if (range.low !== undefined && value < range.low) return { words: 'Below the stated range', from: 'range', out: true };
  return { words: 'Within the stated range', from: 'range', out: false };
}

export interface TrendPoint {
  /** Observation/<id>, for the link to its record. */
  ref: string;
  /** The date as stated. */
  date: string;
  time: number;
  value: number;
  /** '<', '<=', '>=', '>' when the value is stated as a limit. */
  comparator?: string;
  unit: string;
  status: string;
  /** Drawn as a joined point: a final result with an exact value. */
  joined: boolean;
  range?: StatedRange;
  flag?: Flag;
  source: string;
}

export interface TrendLine { label: string; points: TrendPoint[] }

export interface TrendSeries {
  /** Unique: LOINC code (or "bp:" panel) and unit. */
  key: string;
  /** The LOINC code the series is grouped by (the panel code for blood pressure). */
  code: string;
  name: string;
  unit: string;
  kind: 'single' | 'bp';
  /** One line, or two for blood pressure (systolic, diastolic), oldest first. */
  lines: TrendLine[];
  /** The same code appears in another unit too: that is its own series, not converted. */
  otherUnits: string[];
}

export interface UnchartedItem { ref: string; name: string; value: string; date?: string; status: string; source: string; why: string }

export interface Trends {
  series: TrendSeries[];
  /** Numeric results without a LOINC code: listed, never grouped. */
  uncoded: UnchartedItem[];
  /** Coded results that can't go on a chart: no stated date, or not a number. */
  uncharted: UnchartedItem[];
  /** Entered-in-error and cancelled results, left out of every chart. */
  excluded: UnchartedItem[];
  /** How many Observations were read. */
  read: number;
  /** More Observations exist than were read. */
  truncated: boolean;
}

/** Where a result came from, in words: the performer it names, else phr's own words. */
function sourceOf(resource: Json): string {
  const performer = arr(resource.performer).map((p) => str(p.display)).find((d) => d !== '');
  return performer ? 'From ' + performer : sourceWords(resource);
}

const valueText = (q: Json | undefined): string => {
  if (!q) return '';
  const v = num(q.value);
  return v === undefined ? '' : [str(q.comparator), String(v), ' ', str(q.unit) || str(q.code)].join('').trim();
};

function statedValueWords(resource: Json): string {
  const q = valueText(obj(resource.valueQuantity));
  if (q) return q;
  if (typeof resource.valueString === 'string') return resource.valueString;
  const cc = obj(resource.valueCodeableConcept);
  if (cc) return str(cc.text) || str(arr(cc.coding)[0]?.display) || 'A coded value';
  const comps = arr(resource.component).map((c) => valueText(obj(c.valueQuantity))).filter((x) => x);
  if (comps.length) return comps.join(' / ');
  return str(obj(resource.dataAbsentReason)?.text) || 'No value stated';
}

/** One numeric value from a valueQuantity: the number, its unit and any comparator. */
function quantity(q: Json | undefined): { value: number; unit: string; comparator?: string } | undefined {
  const value = num(q?.value);
  if (!q || value === undefined) return undefined;
  const comparator = str(q.comparator);
  return { value, unit: str(q.unit) || str(q.code), ...(comparator ? { comparator } : {}) };
}

function point(r: StoredRecord, date: string, time: number, q: { value: number; unit: string; comparator?: string }, rangeFrom: Json): TrendPoint {
  const status = str(r.resource.status);
  const range = statedRange(rangeFrom, q.unit);
  const flag = statedFlag(rangeFrom) ?? (q.comparator ? undefined : comparedFlag(q.value, range));
  return {
    ref: 'Observation/' + r.id, date, time, value: q.value, ...(q.comparator ? { comparator: q.comparator } : {}),
    unit: q.unit, status, joined: FINAL_STATUSES.includes(status) && !q.comparator,
    ...(range ? { range } : {}), ...(flag ? { flag } : {}), source: sourceOf(r.resource)
  };
}

/** The blood pressure components of one panel Observation, or undefined when it doesn't state both. */
function bpComponents(resource: Json): { sys: Json; dia: Json } | undefined {
  let sys: Json | undefined;
  let dia: Json | undefined;
  for (const c of arr(resource.component)) {
    const code = loincOf(c.code)?.code;
    if (code === SYSTOLIC_CODE && !sys) sys = c;
    if (code === DIASTOLIC_CODE && !dia) dia = c;
  }
  return sys && dia ? { sys, dia } : undefined;
}

/**
 * Group a user's Observations (newest first, as the store returns them) into
 * series. read is how many came back; truncated says there were more.
 */
export function buildTrends(records: readonly StoredRecord[], truncated = false): Trends {
  const series = new Map<string, TrendSeries>();
  const uncoded: UnchartedItem[] = [];
  const uncharted: UnchartedItem[] = [];
  const excluded: UnchartedItem[] = [];
  const item = (r: StoredRecord, why: string): UnchartedItem => {
    const date = effectiveDate(r.resource);
    return {
      ref: 'Observation/' + r.id, name: recordName(r.resource) ?? 'A result with no name stated', value: statedValueWords(r.resource),
      ...(date ? { date: date.slice(0, 10) } : {}), status: str(r.resource.status) || 'not stated', source: sourceOf(r.resource), why
    };
  };

  for (const r of records) {
    if (r.resourceType !== 'Observation' || r.deleted) continue;
    const res = r.resource;
    const status = str(res.status);
    if (EXCLUDED_STATUSES.includes(status)) {
      excluded.push(item(r, status === 'cancelled' ? 'Cancelled' : 'Withdrawn by your provider (entered in error)'));
      continue;
    }
    const loinc = loincOf(res.code);
    const date = effectiveDate(res);
    const time = date ? dateTime(date) : undefined;
    const name = str(obj(res.code)?.text) || loinc?.display || recordName(res) || (loinc ? 'LOINC ' + loinc.code : 'A result with no name stated');

    // Blood pressure: both components of the same panel, on one chart.
    if (loinc && BP_PANEL_CODES.includes(loinc.code)) {
      const bp = bpComponents(res);
      const sys = bp ? quantity(obj(bp.sys.valueQuantity)) : undefined;
      const dia = bp ? quantity(obj(bp.dia.valueQuantity)) : undefined;
      if (!bp || !sys || !dia) { uncharted.push(item(r, 'A blood pressure without both numbers stated')); continue; }
      if (!date || time === undefined) { uncharted.push(item(r, 'No date stated')); continue; }
      const unit = sys.unit === dia.unit ? sys.unit : sys.unit + ' / ' + dia.unit;
      const key = 'bp:' + unit;
      let s = series.get(key);
      if (!s) {
        s = { key, code: loinc.code, name: 'Blood pressure', unit, kind: 'bp', lines: [{ label: 'Systolic (top number)', points: [] }, { label: 'Diastolic (bottom number)', points: [] }], otherUnits: [] };
        series.set(key, s);
      }
      s.lines[0]!.points.push(point(r, date, time, sys, bp.sys));
      s.lines[1]!.points.push(point(r, date, time, dia, bp.dia));
      continue;
    }

    const q = quantity(obj(res.valueQuantity));
    if (!loinc) {
      if (q) uncoded.push(item(r, 'No standard lab code (LOINC) stated'));
      // Text and coded results without a LOINC code aren't trends; they stay on the dashboard.
      continue;
    }
    if (!q) { uncharted.push(item(r, 'Not a number')); continue; }
    if (!date || time === undefined) { uncharted.push(item(r, 'No date stated')); continue; }
    const key = loinc.code + '|' + q.unit;
    let s = series.get(key);
    if (!s) {
      s = { key, code: loinc.code, name, unit: q.unit, kind: 'single', lines: [{ label: name, points: [] }], otherUnits: [] };
      series.set(key, s);
    }
    s.lines[0]!.points.push(point(r, date, time, q, res));
  }

  const all = [...series.values()];
  for (const s of all) {
    for (const l of s.lines) l.points.sort((a, b) => a.time - b.time || a.ref.localeCompare(b.ref));
    s.otherUnits = all.filter((o) => o !== s && (s.kind === 'bp' ? o.kind === 'bp' : o.kind === 'single' && o.code === s.code)).map((o) => o.unit);
  }
  all.sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) || a.unit.localeCompare(b.unit));
  return { series: all, uncoded, uncharted, excluded, read: records.length, truncated };
}

/** How many readings a series has (blood pressure counts one per panel). */
export const readingCount = (s: TrendSeries): number => s.lines[0]?.points.length ?? 0;

/** The gaps in one line longer than GAP_DAYS, between consecutive readings. */
export function gapsOf(points: readonly TrendPoint[]): { from: TrendPoint; to: TrendPoint; days: number }[] {
  const out: { from: TrendPoint; to: TrendPoint; days: number }[] = [];
  for (let i = 1; i < points.length; i++) {
    const days = Math.round((points[i]!.time - points[i - 1]!.time) / DAY_MS);
    if (days > GAP_DAYS) out.push({ from: points[i - 1]!, to: points[i]!, days });
  }
  return out;
}

/**
 * The runs of a line to draw joined: consecutive joined points, broken at a
 * point that isn't joined and at a gap longer than GAP_DAYS.
 */
export function joinedRuns(points: readonly TrendPoint[]): TrendPoint[][] {
  const runs: TrendPoint[][] = [];
  let run: TrendPoint[] = [];
  for (const p of points) {
    const prev = run[run.length - 1];
    if (!p.joined || (prev && (p.time - prev.time) / DAY_MS > GAP_DAYS)) {
      if (run.length) runs.push(run);
      run = p.joined ? [p] : [];
      continue;
    }
    run.push(p);
  }
  if (run.length) runs.push(run);
  return runs.filter((r) => r.length >= 2);
}

/** "2 years", "8 months", "12 days": a span in plain words. */
export function spanWords(days: number): string {
  if (days >= 730) return Math.round(days / 365) + ' years';
  if (days >= 60) return Math.round(days / 30.4) + ' months';
  return days + (days === 1 ? ' day' : ' days');
}

/** The stated range in words: "4.0 to 5.6 %", "below 100 mg/dL", or its text. */
export function rangeWords(range: StatedRange | undefined, unit: string): string {
  if (!range) return '';
  const u = unit ? ' ' + unit : '';
  if (range.low !== undefined && range.high !== undefined) return range.low + ' to ' + range.high + u;
  if (range.high !== undefined) return 'up to ' + range.high + u;
  if (range.low !== undefined) return 'at least ' + range.low + u;
  return range.text ?? '';
}

/** A value as stated: comparator, number, unit. */
export const pointWords = (p: TrendPoint): string => ((p.comparator ?? '') + p.value + (p.unit ? ' ' + p.unit : ''));
