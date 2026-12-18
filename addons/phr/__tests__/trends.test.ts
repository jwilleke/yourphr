/**
 * Lab and vital trends, slice 1 (yourphr#940): grouping by stated LOINC code
 * and unit only, the clinical-honesty edges, the chart and its table, the one
 * audited read, CSP and contrast. Every record here is made up.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { buildAddonHost, openAddonTestDatabase, formatters } from '@jwilleke/ngdpbase-types/testing';
import type { Decision, PermissionSubject } from '@jwilleke/ngdpbase-types';
import { PHR_MIGRATIONS, PHR_LEDGER_TABLE } from '../managers/migrations.js';
import { PhrRecordStore, type Db, type StoredRecord } from '../managers/PhrRecordStore.js';
import { PhrManager, type PhrCaller } from '../managers/PhrManager.js';
import { healthRecordsOnFor } from '../preferences.js';
import { PHR_CONSENT } from '../index.js';
import { GAP_DAYS, buildTrends, dateTime, gapsOf, joinedRuns, loincOf, rangeWords, spanWords } from '../trends.js';
import { chartSvg, createPhrTrendsPlugin, dateTicks, niceTicks, recordLink, renderTrends } from '../plugins/PhrTrendsPlugin.js';

const defaults = JSON.parse(readFileSync(new URL('../config/default-config.json', import.meta.url), 'utf8')) as Record<string, unknown>;
const allowAll = async (): Promise<Decision> => ({ permit: true, applicable: true, reason: 'test-allow', policyIds: [] });
const LOINC = 'http://loinc.org';
const esc = (s: string): string => formatters.escapeHtml(s);

let n = 0;
/** A made-up numeric Observation. */
const obs = (code: string | null, value: number, unit: string, date: string | null, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  resourceType: 'Observation', id: 'obs-' + (++n), status: 'final',
  code: code ? { coding: [{ system: LOINC, code, display: 'Test ' + code }], text: extra.name ?? 'Test ' + code } : { text: extra.name ?? 'Home reading' },
  valueQuantity: { value, unit },
  ...(date ? { effectiveDateTime: date } : {}),
  ...extra
});
const stored = (r: Record<string, unknown>): StoredRecord => ({ resourceType: 'Observation', id: String(r.id), sourceId: 'synthetic', versionId: '1', lastUpdated: '2026-01-01', deleted: false, resource: r });
const trendsOf = (rs: Record<string, unknown>[]) => buildTrends(rs.map(stored));
const bp = (sys: number, dia: number, date: string, panel = '85354-9', extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  resourceType: 'Observation', id: 'bp-' + (++n), status: 'final',
  code: { coding: [{ system: LOINC, code: panel, display: 'Blood pressure panel' }] },
  effectiveDateTime: date,
  component: [
    { code: { coding: [{ system: LOINC, code: '8480-6' }] }, valueQuantity: { value: sys, unit: 'mm[Hg]' } },
    { code: { coding: [{ system: LOINC, code: '8462-4' }] }, valueQuantity: { value: dia, unit: 'mm[Hg]' } }
  ],
  ...extra
});
const A1C = '4548-4';
const range = (low: number, high: number, unit = '%') => ({ referenceRange: [{ low: { value: low, unit }, high: { value: high, unit } }] });

describe('trends: grouping by stated LOINC code and unit', () => {
  it('groups by LOINC code only, oldest first, and never by name', () => {
    const t = trendsOf([
      obs(A1C, 6.1, '%', '2024-06-01'), obs(A1C, 5.9, '%', '2020-01-15'),
      obs(null, 6.0, '%', '2022-01-01', { name: 'Test 4548-4' }),
      obs(A1C, 6.4, '%', '2022-03-01', { code: { coding: [{ system: 'http://example.org/local', code: A1C }], text: 'Test 4548-4' } })
    ]);
    expect(t.series).toHaveLength(1);
    expect(t.series[0]!.lines[0]!.points.map((p) => p.value)).toEqual([5.9, 6.1]);
    // Same name, no LOINC (or another system's code): listed on its own, never merged.
    expect(t.uncoded.map((u) => u.value)).toEqual(['6 %', '6.4 %']);
    expect(t.uncoded.every((u) => /LOINC/.test(u.why))).toBe(true);
  });

  it('reads only http://loinc.org codings in LOINC shape', () => {
    expect(loincOf({ coding: [{ system: 'http://snomed.info/sct', code: '1234-5' }, { system: LOINC, code: '2345-7', display: 'Glucose' }] })).toEqual({ code: '2345-7', display: 'Glucose' });
    expect(loincOf({ coding: [{ system: LOINC, code: 'LP12345-6' }] })).toBeUndefined();
    expect(loincOf({ text: 'Glucose' })).toBeUndefined();
  });

  it('keeps one code in two units as two series, never converted', () => {
    const t = trendsOf([obs('2345-7', 100, 'mg/dL', '2023-01-01'), obs('2345-7', 110, 'mg/dL', '2024-01-01'), obs('2345-7', 5.6, 'mmol/L', '2024-02-01')]);
    expect(t.series.map((s) => [s.unit, s.lines[0]!.points.map((p) => p.value)])).toEqual([['mg/dL', [100, 110]], ['mmol/L', [5.6]]]);
    expect(t.series[0]!.otherUnits).toEqual(['mmol/L']);
    expect(t.series[1]!.otherUnits).toEqual(['mg/dL']);
  });

  it('leaves entered-in-error and cancelled results out of every series, and lists them', () => {
    const t = trendsOf([
      obs(A1C, 5.9, '%', '2020-01-01'), obs(A1C, 9.9, '%', '2021-01-01', { status: 'entered-in-error' }),
      obs(A1C, 8.8, '%', '2021-02-01', { status: 'cancelled' }), obs(A1C, 6.0, '%', '2021-06-01')
    ]);
    expect(t.series[0]!.lines[0]!.points.map((p) => p.value)).toEqual([5.9, 6.0]);
    expect(t.excluded.map((e) => [e.value, e.why])).toEqual([['9.9 %', 'Withdrawn by your provider (entered in error)'], ['8.8 %', 'Cancelled']]);
  });

  it('draws preliminary, unstated-status and limit values open, never joined into the line', () => {
    const t = trendsOf([
      obs(A1C, 5.9, '%', '2020-01-01'), obs(A1C, 6.0, '%', '2020-03-01', { status: 'preliminary' }),
      obs(A1C, 6.1, '%', '2020-05-01', { status: undefined }), obs(A1C, 5, '%', '2020-07-01', { valueQuantity: { value: 5, unit: '%', comparator: '<' } }),
      obs(A1C, 6.2, '%', '2020-09-01')
    ]);
    const pts = t.series[0]!.lines[0]!.points;
    expect(pts.map((p) => p.joined)).toEqual([true, false, false, false, true]);
    expect(pts[3]!.comparator).toBe('<');
    expect(joinedRuns(pts)).toHaveLength(0);
  });

  it('lists coded results that are words or have no date as not charted, and ignores text results without a code', () => {
    const t = trendsOf([
      obs('5778-6', 0, '', '2024-01-01', { valueQuantity: undefined, valueString: 'Yellow' }),
      obs(A1C, 6.0, '%', null),
      { resourceType: 'Observation', id: 'txt-1', status: 'final', code: { text: 'Comment' }, valueString: 'Looks fine' }
    ]);
    expect(t.series).toHaveLength(0);
    expect(t.uncharted.map((u) => u.why).sort()).toEqual(['No date stated', 'Not a number']);
    expect(t.uncoded).toHaveLength(0);
  });
});

describe('trends: blood pressure panels', () => {
  it('pairs systolic and diastolic of the same panel, from either panel code', () => {
    const t = trendsOf([bp(128, 82, '2024-01-01'), bp(135, 88, '2023-01-01', '55284-4')]);
    expect(t.series).toHaveLength(1);
    const s = t.series[0]!;
    expect(s.kind).toBe('bp');
    expect(s.lines.map((l) => l.points.map((p) => p.value))).toEqual([[135, 128], [88, 82]]);
    expect(s.lines[0]!.points.map((p) => p.ref)).toEqual(s.lines[1]!.points.map((p) => p.ref));
  });

  it('keeps a standalone systolic reading in its own series, and a panel missing a number off the chart', () => {
    const half = bp(120, 80, '2024-01-01');
    (half.component as unknown[]).pop();
    const t = trendsOf([bp(128, 82, '2024-01-01'), obs('8480-6', 140, 'mm[Hg]', '2024-02-01'), half]);
    expect(t.series.map((s) => [s.kind, s.code])).toEqual([['bp', '85354-9'], ['single', '8480-6']]);
    expect(t.uncharted.map((u) => u.why)).toEqual(['A blood pressure without both numbers stated']);
  });

  it('draws diastolic as squares, labelled in words', () => {
    const t = trendsOf([bp(128, 82, '2024-01-01'), bp(135, 88, '2024-03-01')]);
    const html = renderTrends(t, '', esc);
    expect(html.match(/<rect class="phr-trend-pt phr-trend-pt-2/g)).toHaveLength(2);
    expect(html).toContain('Dots are the top number (systolic); squares are the bottom number (diastolic).');
    expect(html).toMatch(/<th scope="col">Systolic<\/th><th scope="col">Diastolic<\/th>/);
    expect(html).toContain('<td>135 mm[Hg]</td><td>88 mm[Hg]</td>');
  });
});

describe('trends: honest time and gaps', () => {
  it('breaks the line across a gap longer than a year and says so', () => {
    const t = trendsOf([obs(A1C, 5.9, '%', '2015-01-01'), obs(A1C, 6.0, '%', '2015-06-01'), obs(A1C, 6.3, '%', '2019-06-01'), obs(A1C, 6.4, '%', '2019-12-01')]);
    const pts = t.series[0]!.lines[0]!.points;
    expect(GAP_DAYS).toBe(365);
    expect(gapsOf(pts).map((g) => g.days)).toEqual([1461]);
    expect(joinedRuns(pts).map((r) => r.length)).toEqual([2, 2]);
    const html = renderTrends(t, '', esc);
    expect(html.match(/<polyline /g)).toHaveLength(2);
    expect(html).toMatch(/<line class="phr-trend-gap"[^>]*><title>No readings for 4 years<\/title>/);
    expect(html).toContain('No readings between 2015-06-01 and 2019-06-01 (4 years): the line is broken there.');
  });

  it('places points in proportion to their dates', () => {
    const t = trendsOf([obs(A1C, 5, '%', '2020-01-01'), obs(A1C, 5, '%', '2020-01-11'), obs(A1C, 5, '%', '2020-12-31')]);
    const xs = [...chartSvg(t.series[0]!, 'c', esc).matchAll(/<circle class="phr-trend-pt[^"]*" cx="([\d.]+)"/g)].map((m) => Number(m[1]));
    expect(xs).toHaveLength(3);
    const frac = (xs[1]! - xs[0]!) / (xs[2]! - xs[0]!);
    expect(frac).toBeCloseTo(10 / 365, 2);
  });

  it('orders two readings on one day by their stated time, whatever their ids', () => {
    for (const [morning, evening] of [['z', 'a'], ['a', 'z']] as const) {
      const t = trendsOf([
        obs(A1C, 20, '%', '2024-03-05T18:00:00Z', { id: evening }),
        obs(A1C, 10, '%', '2024-03-05T08:00:00Z', { id: morning })
      ]);
      const pts = t.series[0]!.lines[0]!.points;
      expect(pts.map((p) => p.value)).toEqual([10, 20]);
      expect(pts[0]!.time).toBeLessThan(pts[1]!.time);
      expect(chartSvg(t.series[0]!, 'c', esc)).toMatch(/Latest: 20/);
      // The table lists newest first.
      const table = renderTrends(t, '', esc).split('<details class="phr-trend-data">')[1]!;
      const at = (id: string) => table.indexOf('href="' + recordLink('Observation/' + id) + '"');
      expect(at(evening)).toBeGreaterThan(-1);
      expect(at(evening)).toBeLessThan(at(morning));
    }
  });

  it('works out dates, spans and ticks', () => {
    expect(dateTime('2020')).toBe(Date.UTC(2020, 0, 1));
    expect(dateTime('2020-05')).toBe(Date.UTC(2020, 4, 1));
    expect(dateTime('2024-03-05T08:00:00Z')).toBe(Date.UTC(2024, 2, 5, 8));
    // The same instant stated in two zones is one time.
    expect(dateTime('2024-03-05T03:00:00-05:00')).toBe(dateTime('2024-03-05T08:00:00Z'));
    expect(dateTime('2024-03-05T18:30')).toBe(Date.UTC(2024, 2, 5, 18, 30));
    expect(spanWords(1461)).toBe('4 years');
    expect(spanWords(90)).toBe('3 months');
    expect(niceTicks(0, 10)).toEqual([0, 2, 4, 6, 8, 10]);
    expect(dateTicks(Date.UTC(2015, 3, 1), Date.UTC(2024, 3, 1)).map((d) => d.label)).toEqual(['2016', '2018', '2020', '2022', '2024']);
    expect(dateTicks(Date.UTC(2024, 0, 15), Date.UTC(2024, 5, 1)).length).toBeLessThanOrEqual(6);
  });
});

describe('trends: stated reference ranges and flags only', () => {
  it('draws one band when every reading states the same range', () => {
    const t = trendsOf([obs(A1C, 5.9, '%', '2020-01-01', range(4, 5.6)), obs(A1C, 6.1, '%', '2021-01-01', range(4, 5.6))]);
    const svg = chartSvg(t.series[0]!, 'c', esc);
    expect(svg.match(/<rect class="phr-trend-band"/g)).toHaveLength(1);
    expect(svg).toContain('Normal range stated by the lab: 4 to 5.6 %');
  });

  it('draws a bar at each reading when ranges differ, and nothing when none is stated', () => {
    const t = trendsOf([obs(A1C, 5.9, '%', '2020-01-01', range(4, 5.6)), obs(A1C, 6.1, '%', '2021-01-01', range(4.2, 5.7))]);
    const svg = chartSvg(t.series[0]!, 'c', esc);
    expect(svg).not.toContain('phr-trend-band');
    expect(svg.match(/phr-trend-rangebar/g)).toHaveLength(2);
    const none = chartSvg(trendsOf([obs(A1C, 5.9, '%', '2020-01-01'), obs(A1C, 6.1, '%', '2021-01-01')]).series[0]!, 'c', esc);
    expect(none).not.toMatch(/phr-trend-band|phr-trend-rangebar/);
  });

  it('never invents a range: one stated in another unit is not drawn', () => {
    const t = trendsOf([obs('2345-7', 100, 'mg/dL', '2020-01-01', range(3.9, 5.6, 'mmol/L')), obs('2345-7', 120, 'mg/dL', '2021-01-01', range(3.9, 5.6, 'mmol/L'))]);
    const p = t.series[0]!.lines[0]!.points[0]!;
    expect(p.range).toBeUndefined();
    expect(p.flag).toBeUndefined();
    expect(chartSvg(t.series[0]!, 'c', esc)).not.toMatch(/phr-trend-band|phr-trend-rangebar/);
  });

  it("uses the record's own flag first, else compares with the stated range and says so", () => {
    const t = trendsOf([
      obs(A1C, 6.1, '%', '2020-01-01', { ...range(4, 5.6), interpretation: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation', code: 'H' }] }] }),
      obs(A1C, 5.9, '%', '2021-01-01', range(4, 5.6)),
      obs(A1C, 5.0, '%', '2022-01-01', range(4, 5.6)),
      obs(A1C, 5.2, '%', '2023-01-01')
    ]);
    const pts = t.series[0]!.lines[0]!.points;
    expect(pts.map((p) => p.flag && [p.flag.words, p.flag.from])).toEqual([['High', 'record'], ['Above the stated range', 'range'], ['Within the stated range', 'range'], undefined]);
    const html = renderTrends(t, '', esc);
    expect(html).toContain('Above the stated range <span class="phr-hint">(compared with the stated range)</span>');
    expect(html).toContain('<td>None stated</td>');
    expect(html.match(/<circle class="phr-trend-flag"/g)).toHaveLength(2);
    expect(rangeWords({ high: 100 }, 'mg/dL')).toBe('up to 100 mg/dL');
  });
});

describe('trends: the page', () => {
  const sample = () => trendsOf([
    obs(A1C, 5.9, '%', '2020-01-01', range(4, 5.6)), obs(A1C, 6.1, '%', '2021-01-01', range(4, 5.6)),
    obs('2345-7', 99, 'mg/dL', '2022-01-01'),
    obs(null, 72, '/min', '2022-01-01', { name: 'Pulse at home' }),
    obs(A1C, 9.9, '%', '2021-05-01', { status: 'entered-in-error' })
  ]);

  it('links every point and row to its record and puts every number in a table', () => {
    const t = sample();
    const html = renderTrends(t, '', esc);
    const links = (ref: string) => html.split('href="' + recordLink(ref) + '"').length - 1;
    // A charted reading: its dot and its table row. A single reading: its row.
    for (const s of t.series) for (const p of s.lines[0]!.points) expect(links(p.ref), p.ref).toBe(s.lines[0]!.points.length >= 2 ? 2 : 1);
    for (const u of [...t.uncoded, ...t.excluded]) expect(links(u.ref), u.ref).toBe(1);
    expect(recordLink('Observation/obs-1')).toBe('/view/my-health-records?record=Observation%2Fobs-1');
    expect(html).toContain('<details class="phr-trend-data"><summary>Every reading, as a table</summary>');
    expect(html).toContain('<td>5.9 %</td><td>4 to 5.6 %</td>');
    expect(html).toContain('Labs and measurements with one reading');
    expect(html).toContain('Results without a standard lab code: 1 (not grouped)');
    expect(html).toContain('Left out of the charts: 1 withdrawn or cancelled');
    expect(html).toMatch(/<svg class="phr-trend-svg"[^>]*role="img" aria-labelledby="phr-trend-1-t phr-trend-1-d"/);
  });

  it('is CSP-safe: no script, no on*= handler, no javascript: URL, no positive tabindex', () => {
    const t = trendsOf([obs(A1C, 5.9, '%', '2020-01-01', { name: '<script>alert(1)<\/script>' }), obs(A1C, 6.1, '%', '2021-01-01', { name: 'x" onload="y' })]);
    const html = renderTrends(t, '', esc);
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toMatch(/javascript:/i);
    expect(html).not.toMatch(/tabindex="[1-9]/);
    expect(html).not.toMatch(/style=/);
  });

  it('never lets record text carry the wiki markup characters raw', () => {
    const t = trendsOf([obs(A1C, 5.9, '%', '2020-01-01', { name: '[{Danger}]' }), obs(A1C, 6.1, '%', '2021-01-01')]);
    const plugin = createPhrTrendsPlugin(() => null, async () => true);
    expect(plugin.name).toBe('PhrTrends');
    const bracketSafe = (s: string) => esc(s).replace(/\[/g, '&#91;').replace(/\]/g, '&#93;').replace(/\{/g, '&#123;').replace(/\}/g, '&#125;');
    expect(renderTrends(t, '', bracketSafe)).not.toContain('[{Danger}]');
  });

  it('focuses one code, and refuses a code that is not a LOINC code', () => {
    const t = trendsOf([obs(A1C, 5.9, '%', '2020-01-01'), obs(A1C, 6.1, '%', '2021-01-01'), obs('2345-7', 99, 'mg/dL', '2022-01-01'), obs('2345-7', 101, 'mg/dL', '2023-01-01'), bp(128, 82, '2024-01-01'), bp(130, 80, '2024-02-01')]);
    const one = renderTrends(t, '2345-7', esc);
    expect(one.match(/<section class="phr-card phr-accent-trends phr-trend" /g)).toHaveLength(1);
    expect(one).toContain('data-code="2345-7"');
    expect(one).toMatch(/class="phr-chip is-active" href="\?code=2345-7" aria-current="true"/);
    expect(renderTrends(t, '8480-6', esc)).toContain('data-code="85354-9"');
    const bad = renderTrends(t, 'glucose', esc);
    expect(bad).toContain('isn\'t a lab code');
    expect(bad.match(/<section class="phr-card phr-accent-trends phr-trend" /g)).toHaveLength(3);
    expect(renderTrends(t, '1234-5', esc)).toContain('None of your results carry the lab code 1234-5');
  });

  it('says so when there is nothing yet', () => {
    expect(renderTrends(trendsOf([]), '', esc)).toContain("You don't have any lab results or measurements here yet.");
  });
});

describe('trends: through PhrManager', () => {
  let db: Db & { close(): void };
  let phr: PhrManager;
  let audit: Record<string, unknown>[];
  const caller = (username: string): PhrCaller => ({
    subject: { username, roles: ['reader'], isAuthenticated: true } as unknown as PermissionSubject,
    ipAddress: '127.0.0.1', enforceDeny: async () => { throw new Error('refused'); }
  });
  const on = healthRecordsOnFor(() => ({ enabledAddonsFor: async () => ['phr'] }));
  const view = (who: unknown, query: Record<string, string> = {}, params: Record<string, unknown> = {}) =>
    createPhrTrendsPlugin(() => phr, on).execute!({ pageName: 'My Health Trends', linkGraph: {}, formatters, userContext: who, query } as never, params as never) as Promise<string>;
  const alice = { username: 'alice', isAuthenticated: true, roles: ['reader'] };

  beforeEach(() => {
    db = openAddonTestDatabase<Db & { close(): void }>('phr', { migrations: PHR_MIGRATIONS, ledgerTable: PHR_LEDGER_TABLE }, { slug: 'phr', defaults });
    audit = [];
    const host = buildAddonHost('phr', defaults);
    const sink = { logAuditEvent: async (e: Record<string, unknown>) => { audit.push(e); return 'id'; }, flushAuditQueue: async () => {} };
    phr = new PhrManager({
      store: new PhrRecordStore(db), decide: allowAll, recordAudit: (e) => host.recordAuditEvent(sink, e), host,
      optedIn: async () => null, identityOf: async (c) => 'urn:test:' + c.username, usernameOf: async (id) => id.replace('urn:test:', '')
    });
  });
  afterEach(() => db.close());

  it("reads a user's own observations in one audited read, and draws them", async () => {
    for (const r of [obs(A1C, 5.9, '%', '2020-01-01'), obs(A1C, 6.1, '%', '2021-01-01')]) await phr.write(caller('alice'), r, 'synthetic');
    await phr.write(caller('bob'), obs(A1C, 12.5, '%', '2021-01-01'), 'synthetic');
    audit.length = 0;
    const html = await view(alice);
    expect(audit.filter((e) => e.action === 'phr-read')).toHaveLength(1);
    expect(audit[0]!.resourceType).toBe('phr-record:trends:Observation');
    expect(html).toContain('<td>5.9 %</td>');
    expect(html).not.toContain('12.5');
  });

  it("takes the code from the page's plugin parameter, and the address over it", async () => {
    for (const r of [obs(A1C, 5.9, '%', '2020-01-01'), obs(A1C, 6.1, '%', '2021-01-01'), obs('2345-7', 99, 'mg/dL', '2022-01-01'), obs('2345-7', 101, 'mg/dL', '2023-01-01')]) await phr.write(caller('alice'), r, 'synthetic');
    expect(await view(alice, {}, { code: A1C })).toContain('data-code="4548-4"');
    expect(await view(alice, {}, { code: A1C })).not.toContain('data-code="2345-7"');
    expect(await view(alice, { code: '2345-7' }, { code: A1C })).not.toContain('data-code="4548-4"');
  });

  it('bounds the read and says when there were more', async () => {
    for (let i = 0; i < 5; i++) await phr.write(caller('alice'), obs(A1C, 5 + i / 10, '%', '202' + i + '-01-01'), 'synthetic');
    const r = await phr.observations(caller('alice'), 3);
    expect(r.records).toHaveLength(3);
    expect(r.truncated).toBe(true);
    expect((await phr.observations(caller('alice'))).truncated).toBe(false);
  });

  it('shows nothing to a visitor who is not signed in', async () => {
    expect(await view({ isAuthenticated: false })).toBe('');
  });
});

describe('trends: shipped files', () => {
  it('ships the My Health Trends page in phr-pages, with both tabs off, and asks consent there', () => {
    const page = readFileSync(new URL('../pages/my-health-trends.md', import.meta.url), 'utf8');
    expect(page).toMatch(/^system-category: phr-pages$/m);
    expect(page).toMatch(/^comments: false$/m);
    expect(page).toMatch(/^footnotes: false$/m);
    expect(page).toContain('[{PhrTrends}]');
    expect(PHR_CONSENT.paths).toContain('/view/my-health-trends');
  });

  it('keeps every text and chart color of its palette readable, in both themes', () => {
    const base = readFileSync(new URL('../public/css/phr.css', import.meta.url), 'utf8');
    const css = readFileSync(new URL('../public/css/phr-trends.css', import.meta.url), 'utf8');
    const tokens = (block: string): Record<string, string> => Object.fromEntries([...block.matchAll(/--phr-([a-z0-9-]+):\s*(#[0-9a-f]{6})/g)].map((m) => [m[1]!, m[2]!]));
    const baseLight = tokens(base.slice(base.indexOf('.phr-records {'), base.indexOf('[data-bs-theme="dark"]')));
    const baseDark = { ...baseLight, ...tokens(base.slice(base.indexOf('[data-bs-theme="dark"] .phr-records'), base.indexOf('@media (prefers-color-scheme: dark)'))) };
    const light = { ...baseLight, ...tokens(css.slice(css.indexOf('.phr-trends {'), css.indexOf('[data-bs-theme="dark"]'))) };
    const darkOwn = tokens(css.slice(css.indexOf('[data-bs-theme="dark"] .phr-trends'), css.indexOf('@media (prefers-color-scheme: dark)')));
    const dark = { ...baseDark, ...darkOwn };
    expect(tokens(css.slice(css.indexOf('@media (prefers-color-scheme: dark)'), css.indexOf('/* ---- Cards')))).toEqual(darkOwn);
    const lum = (hex: string): number => {
      const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
      return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
    };
    const ratio = (a: string, b: string): number => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x! + 0.05) / (y! + 0.05); };
    for (const [name, t, surface] of [['light', light, '#ffffff'], ['dark', dark, '#161b22']] as const) {
      const fails: string[] = [];
      const check = (fg: string, bg: string, what: string, min: number) => { const r = ratio(fg, bg); if (r < min) fails.push(name + ' ' + what + ' ' + r.toFixed(2)); };
      check(t.trends!, t['trends-bg']!, 'accent on its tint', 4.5);
      check(t.trends!, surface, 'accent on surface', 4.5);
      check(t.ink!, t['trends-bg']!, 'ink on accent tint', 4.5);
      check(t['ink-2']!, surface, 'axis text on surface', 4.5);
      check(t['ink-2']!, t['trend-band']!, 'axis text on band', 4.5);
      for (const k of ['trend-1', 'trend-2', 'trend-flag', 'trend-band-edge']) check(t[k]!, surface, k + ' on surface', 3);
      for (const k of ['trend-1', 'trend-2', 'trend-flag']) check(t[k]!, t['trend-band']!, k + ' on band', 3);
      expect(fails).toEqual([]);
    }
  });
});
