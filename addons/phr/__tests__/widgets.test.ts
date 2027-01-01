/**
 * Composable widgets and the body map (yourphr#1173 steps 3 and 4, #352).
 * Every record here is made up.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import { buildAddonHost, openAddonTestDatabase, formatters } from '@jwilleke/ngdpbase-types/testing';
import type { Decision, PermissionSubject, SimplePlugin } from '@jwilleke/ngdpbase-types';
import { PHR_MIGRATIONS, PHR_LEDGER_TABLE } from '../managers/migrations.js';
import { PhrRecordStore, type Db } from '../managers/PhrRecordStore.js';
import { PhrManager, type PhrCaller } from '../managers/PhrManager.js';
import { healthRecordsOnFor } from '../preferences.js';
import { createPhrBodyMapPlugin, createPhrGlancePlugin, createPhrNewestRecordsPlugin, createPhrSectionPlugin, createPhrVisitSummaryPlugin, monthWords } from '../plugins/PhrWidgets.js';
import { REGIONS, groupByRegion, statedSites } from '../bodyMap.js';

const defaults = JSON.parse(readFileSync(new URL('../config/default-config.json', import.meta.url), 'utf8')) as Record<string, unknown>;
const allowAll = async (): Promise<Decision> => ({ permit: true, applicable: true, reason: 'test-allow', policyIds: [] });
const denyAll = async (): Promise<Decision> => ({ permit: false, applicable: true, reason: 'test-deny', policyIds: [] });
class Refused extends Error {}
const caller = (username: string): PhrCaller => ({
  subject: { username, roles: ['reader'], isAuthenticated: true } as unknown as PermissionSubject,
  ipAddress: '127.0.0.1',
  enforceDeny: async () => { throw new Refused(); }
});
const visibleText = (html: string): string => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
const SNOMED = 'http://snomed.info/sct';
const site = (text: string, code?: string) => ({ ...(code ? { coding: [{ system: SNOMED, code, display: text }] } : {}), text });

// Made-up records.
const kneeLeft = { resourceType: 'Condition', id: 'c-knee', clinicalStatus: { coding: [{ code: 'active' }] }, code: { text: 'Osteoarthritis' }, bodySite: [site('Left knee')], onsetDateTime: '2021-04-01' };
const hipNoSide = { resourceType: 'Condition', id: 'c-hip', clinicalStatus: { coding: [{ code: 'active' }] }, code: { text: 'Hip pain' }, bodySite: [site('Hip region structure', '29836001')], recordedDate: '2022-01-01' };
const kneePainNoSite = { resourceType: 'Condition', id: 'c-kneepain', clinicalStatus: { coding: [{ code: 'active' }] }, code: { text: 'Right knee pain' }, recordedDate: '2023-03-03' };
const codeOnlySite = { resourceType: 'Condition', id: 'c-lung', clinicalStatus: { coding: [{ code: 'active' }] }, code: { text: 'Nodule' }, bodySite: [{ coding: [{ system: SNOMED, code: '39607008' }, { system: SNOMED, code: '24028007' }] }] };
const oddSite = { resourceType: 'Condition', id: 'c-odd', clinicalStatus: { coding: [{ code: 'active' }] }, code: { text: 'Example finding' }, bodySite: [{ text: 'Structure of something unusual' }] };
const resolvedWrist = { resourceType: 'Condition', id: 'c-wrist', clinicalStatus: { coding: [{ code: 'resolved' }] }, code: { text: 'Broken wrist' }, bodySite: [site('Right wrist')], onsetDateTime: '2010-06-01' };
const ruledOutChest = { resourceType: 'Condition', id: 'c-chest-ro', verificationStatus: { coding: [{ code: 'refuted' }] }, code: { text: 'Example chest finding' }, bodySite: [site('Chest')] };
const unstatedEye = { resourceType: 'Condition', id: 'c-eye', code: { text: 'Example eye finding' }, bodySite: [site('Both eyes')] };
const procBack = { resourceType: 'Procedure', id: 'p-back', status: 'completed', code: { text: 'Example spine procedure' }, bodySite: [site('Lumbar spine')], performedDateTime: '2019-09-09' };
const imaging = { resourceType: 'ImagingStudy', id: 'img-1', status: 'available', started: '2020-02-02', series: [{ uid: '1.2.3', modality: { code: 'MR' }, bodySite: { system: SNOMED, code: '72696002', display: 'Knee' }, laterality: { system: SNOMED, code: '7771000', display: 'Left' } }] };
const medDoNot = { resourceType: 'MedicationRequest', id: 'm-dnt', status: 'active', intent: 'order', doNotPerform: true, medicationCodeableConcept: { text: 'Example medicine A' }, authoredOn: '2024-01-01' };
const medActive = { resourceType: 'MedicationStatement', id: 'm-act', status: 'active', medicationCodeableConcept: { text: 'Example medicine B' }, effectiveDateTime: '2024-02-02' };
const medStopped = { resourceType: 'MedicationStatement', id: 'm-stop', status: 'stopped', medicationCodeableConcept: { text: 'Example medicine C' }, effectivePeriod: { start: '2018-01-01', end: '2019-01-01' } };
const noKnown = { resourceType: 'AllergyIntolerance', id: 'a-nka', code: { coding: [{ system: SNOMED, code: '716186003', display: 'No known allergy' }] }, recordedDate: '2023-02-10' };
const flu = { resourceType: 'Immunization', id: 'i-flu', status: 'completed', vaccineCode: { text: 'Influenza vaccine' }, occurrenceDateTime: '2023-10-05' };
const lab = { resourceType: 'Observation', id: 'o-1', status: 'final', code: { text: 'Glucose' }, valueQuantity: { value: 98, unit: 'mg/dL' }, effectiveDateTime: '2024-03-02' };
const ALL = [kneeLeft, hipNoSide, kneePainNoSite, codeOnlySite, oddSite, resolvedWrist, ruledOutChest, unstatedEye, procBack, imaging, medDoNot, medActive, medStopped, noKnown, flu, lab] as Record<string, unknown>[];

describe('body map: places only from a stated body site (pure, #352)', () => {
  it('places by the site\'s words, keeps a stated side, and never infers one', () => {
    expect(statedSites(kneeLeft)).toEqual([{ words: 'Left knee', region: 'legs', side: 'left' }]);
    expect(statedSites(hipNoSide)).toEqual([{ words: 'Hip region structure', region: 'legs', side: 'unstated' }]);
    expect(statedSites(unstatedEye)).toEqual([{ words: 'Both eyes', region: 'ent', side: 'both' }]);
    expect(statedSites(procBack)[0]).toMatchObject({ region: 'back', side: 'unstated' });
  });

  it('never places a record from its name: no bodySite is "no body site", whatever the name says', () => {
    expect(statedSites(kneePainNoSite)).toEqual([]);
    const g = groupByRegion([kneePainNoSite], (r) => r);
    expect(g.noSite).toHaveLength(1);
    expect([...g.byRegion.values()].flat()).toHaveLength(0);
  });

  it('places a code-only site from the curated SNOMED list and reads an explicit laterality qualifier', () => {
    expect(statedSites(codeOnlySite)).toEqual([{ words: 'code 39607008, 24028007', region: 'chest', side: 'right' }]);
  });

  it('keeps a stated site that matches no region, with its words', () => {
    const g = groupByRegion([oddSite], (r) => r);
    expect(g.unplaced).toHaveLength(1);
    expect(g.unplaced[0]!.sites[0]!.words).toBe('Structure of something unusual');
  });

  it('reads an ImagingStudy series body site and its laterality', () => {
    expect(statedSites(imaging)).toEqual([{ words: 'Knee', region: 'legs', side: 'left' }]);
  });

  it('puts limbs before other words ("neck of femur" is a leg, "skin of forearm" an arm)', () => {
    const c = (text: string) => statedSites({ resourceType: 'Condition', bodySite: [{ text }] })[0]!.region;
    expect(c('Neck of femur')).toBe('legs');
    expect(c('Skin of left forearm')).toBe('arms');
    expect(c('Skin structure')).toBe('skin');
    expect(c('Thyroid gland')).toBe('ent');
    expect(c('Upright posture')).toBeUndefined();
  });

  it('has one label per region, eight in all', () => {
    expect(REGIONS.map((r) => r.id)).toEqual(['head', 'ent', 'chest', 'abdomen', 'back', 'arms', 'legs', 'skin']);
  });
});

describe('widgets through the one door', () => {
  let db: Db & { close(): void };
  let phr: PhrManager;
  let audit: Record<string, unknown>[];
  const alice = { username: 'alice', isAuthenticated: true, roles: ['reader'] };
  const bob = { username: 'bob', isAuthenticated: true, roles: ['reader'] };
  const on = healthRecordsOnFor(() => ({ enabledAddonsFor: async () => ['phr'] }));
  const run = (plugin: SimplePlugin, who: unknown, params: Record<string, string> = {}, query: Record<string, string> = {}) =>
    plugin.execute!({ pageName: 'Any Page', linkGraph: {}, formatters, userContext: who, query } as never, params) as Promise<string>;
  const make = (decide = allowAll) => {
    const host = buildAddonHost('phr', defaults);
    const sink = { logAuditEvent: async (e: Record<string, unknown>) => { audit.push(e); return 'id'; }, flushAuditQueue: async () => {} };
    return new PhrManager({
      store: new PhrRecordStore(db), decide, recordAudit: (e) => host.recordAuditEvent(sink, e), host,
      optedIn: async () => null, identityOf: async (c) => `urn:test:${c.username}`, usernameOf: async (id) => id.replace('urn:test:', '')
    });
  };
  const glance = () => createPhrGlancePlugin(() => phr, on);
  const newest = () => createPhrNewestRecordsPlugin(() => phr, on);
  const section = () => createPhrSectionPlugin(() => phr, on);
  const visit = () => createPhrVisitSummaryPlugin(() => phr, on);
  const bodyMap = () => createPhrBodyMapPlugin(() => phr, on);

  beforeEach(async () => {
    db = openAddonTestDatabase<Db & { close(): void }>('phr', { migrations: PHR_MIGRATIONS, ledgerTable: PHR_LEDGER_TABLE }, { slug: 'phr', defaults });
    audit = [];
    phr = make();
    for (const r of ALL) await phr.write(caller('alice'), r, 'synthetic');
    audit = [];
  });
  afterEach(() => db.close());

  it('each widget render is one audited read, never content', async () => {
    const cases: [SimplePlugin, Record<string, string>, string][] = [
      [glance(), {}, 'dashboard:glance'], [newest(), {}, 'dashboard:newest'], [section(), { section: 'concerns' }, 'dashboard:section'],
      [visit(), {}, 'dashboard:visit-summary'], [bodyMap(), {}, 'dashboard:body-map']
    ];
    for (const [plugin, params, resource] of cases) {
      audit = [];
      await run(plugin, alice, params);
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ action: 'phr-read', result: 'allow', resource });
      expect(JSON.stringify(audit[0])).not.toMatch(/knee|Osteoarthritis|Example medicine/i);
    }
  });

  it('draws nothing for someone signed out, and nobody sees another user\'s records', async () => {
    expect(await run(bodyMap(), { isAuthenticated: false })).toBe('');
    const html = await run(bodyMap(), bob, {}, { bodyview: 'everything' });
    expect(html).not.toContain('Osteoarthritis');
    const g = await run(glance(), bob);
    expect(g).toContain('You don\'t have any health records here yet.');
  });

  it('says so calmly when the door refuses, without details', async () => {
    phr = make(denyAll);
    for (const p of [glance(), newest(), visit(), bodyMap()]) {
      expect(await run(p, alice)).toBe('<p class="phr-note-line">You can\'t see these health records.</p>');
    }
  });

  it('glance: active counts and totals per section, links to the dashboard', async () => {
    const html = await run(glance(), alice);
    const text = visibleText(html);
    expect(text).toContain('Medical Concerns 5 active 8 records in all');
    expect(text).toContain('Medications 1 active 3 records in all');
    // A "no known allergy" statement is not counted as an allergy.
    expect(text).toContain('Allergies 0 active 1 record in all');
    expect(text).toContain('Immunizations 1 given 1 record in all');
    // Procedures and Documents show their total, not an active count.
    expect(text).toContain('Procedures 1 procedure');
    expect(text).not.toContain('Procedures 0 active');
    expect(text).toContain('Documents 0 documents');
    expect(html).toContain('href="/view/my-health-records?section=procedures"');
    expect(html).toContain('href="/view/my-health-records?section=concerns&amp;status=active"');
  });

  it('glance: a kept document counts toward the Documents total', async () => {
    const doc = { resourceType: 'DocumentReference', id: 'doc-glance', status: 'current', type: { text: 'Example letter' }, date: '2024-05-05' };
    await phr.write(caller('alice'), doc, 'synthetic');
    const text = visibleText(await run(glance(), alice));
    expect(text).toContain('Documents 1 document');
    expect(text).not.toContain('Documents 0 active');
  });

  it('newest records: grouped by month, undated last, record links to the dashboard page', async () => {
    const html = await run(newest(), alice, { limit: '50' });
    const months = [...html.matchAll(/<h3 class="phr-timeline-month">([^<]+)<\/h3>/g)].map((m) => m[1]);
    expect(months[0]).toBe('March 2024');
    expect(months.at(-1)).toBe('Date not stated');
    expect(html).toContain('href="/view/my-health-records?record=Observation%2Fo-1"');
    const changed = await run(newest(), alice, { view: 'changed', limit: '3' });
    expect(changed).toMatch(/Added or updated in [A-Z][a-z]+ \d{4}/);
    expect(changed).toContain('Showing 3 records');
    expect(monthWords('2024-13')).toBe('');
  });

  it('section: table, cards and split views; a status filter; nothing invented', async () => {
    const table = await run(section(), alice, { section: 'medications' });
    expect(table).toContain('<table class="table table-striped phr-table phr-table-typed"');
    expect(visibleText(table)).toContain('Do not take');
    const cards = await run(section(), alice, { section: 'medications', view: 'cards', status: 'active' });
    expect(visibleText(cards)).toContain('Example medicine B');
    expect(visibleText(cards)).not.toContain('Example medicine C');
    expect(cards).toContain('href="/view/my-health-records?section=medications&amp;status=active"');
    const split = await run(section(), alice, { section: 'concerns', view: 'split' });
    const heads = [...split.matchAll(/<h3 class="phr-split-head">([^<]+)</g)].map((m) => m[1]!.trim());
    expect(heads).toEqual(['Active, or another stated state', 'Resolved or finished', 'Ruled out or withdrawn']);
    expect(await run(section(), alice, { section: 'nonsense' })).toContain('needs a section');
  });

  it('visit summary: current lists with the records\' own words, everything left out counted', async () => {
    const html = await run(visit(), alice);
    const text = visibleText(html);
    expect(text).toContain('Do not take');
    expect(text).toContain('Statement, not an allergy');
    expect(text).toContain('1 resolved concern is not listed here');
    expect(text).toContain('1 finished or stopped medication is not listed here');
    expect(text).toContain('1 ruled-out or withdrawn record is not listed');
    expect(text).not.toContain('Example chest finding');
    expect(html).toContain('<button type="button" class="btn btn-primary" data-phr-print hidden>');
  });

  it('body map (now): current concerns placed by stated site, the rest listed, ruled out apart', async () => {
    const html = await run(bodyMap(), alice);
    const text = visibleText(html);
    expect(html).toMatch(/<a class="phr-bm-link" href="\?region=legs" data-phr-region="legs" aria-label="Hips, legs and feet: 2 records">/);
    expect(html).toContain('data-phr-group="unplaced"');
    expect(text).toContain('Whole body, or no body site recorded 1 record');
    expect(text).toContain('Right knee pain');
    // Not a current concern: the resolved wrist, the procedure and the imaging are left for "Everything".
    expect(text).not.toContain('Broken wrist');
    expect(text).not.toContain('Example spine procedure');
    expect(text).toContain('Ruled out or withdrawn, not placed on the map (1)');
    expect(text).toContain('5 of 6 records name a body site; 4 are on the map.');
    expect(text).toContain('Side not stated');
    expect(text).toContain('Both sides');
  });

  it('body map (everything): adds resolved concerns, procedures and imaging; ?region= shows one place without the script', async () => {
    const html = await run(bodyMap(), alice, {}, { bodyview: 'everything', region: 'legs' });
    expect(html).toMatch(/<section class="phr-bm-group" data-phr-group="legs" aria-labelledby/);
    expect(html).toMatch(/<section class="phr-bm-group" data-phr-group="arms" hidden/);
    expect(html).toMatch(/class="phr-bm-region has-records is-selected" data-phr-shape="legs"/);
    expect(html).toContain('href="?region=back&amp;bodyview=everything"');
    expect(visibleText(html)).toContain('Show all places');
    const none = await run(bodyMap(), alice, {}, { region: 'skin' });
    expect(visibleText(none)).toContain('None of these records names skin.');
  });

  it('is safe for a strict script policy: no inline script, handler or javascript: link; brackets never reach the wiki raw', async () => {
    await phr.write(caller('alice'), { resourceType: 'Condition', id: 'c-brackets', clinicalStatus: { coding: [{ code: 'active' }] }, code: { text: '[{Evil}] <script>x<\/script>' }, bodySite: [{ text: 'Left hand {x}' }] }, 'synthetic');
    const pages = [
      await run(glance(), alice), await run(newest(), alice), await run(section(), alice, { section: 'concerns', view: 'split' }),
      await run(visit(), alice), await run(bodyMap(), alice), await run(bodyMap(), alice, {}, { bodyview: 'everything', region: 'arms' })
    ];
    for (const html of pages) {
      for (const tag of html.match(/<script[^>]*>/g) ?? []) expect(tag).toBe('<script src="/addons/phr/js/phr-dashboard.js" defer>');
      expect(html).not.toMatch(/<script>|<script[^>]*>[^<]+<\/script>/);
      expect(html).not.toMatch(/\son[a-z]+\s*=/i);
      expect(html).not.toMatch(/javascript:/i);
      expect(html).not.toMatch(/tabindex="[1-9]/);
      expect(html).not.toContain('[{');
      expect(html).not.toContain('{x}');
    }
  });

  it('the body map outline: every region with records is a labelled link, the rest plain shapes', async () => {
    const html = await run(bodyMap(), alice, {}, { bodyview: 'everything' });
    const svgs = html.match(/<svg class="phr-bm-svg"[^>]*>/g) ?? [];
    expect(svgs).toHaveLength(2);
    expect(svgs[0]).toContain('aria-label="Front of the body"');
    for (const link of html.match(/<a class="phr-bm-link"[^>]*>/g) ?? []) expect(link).toMatch(/aria-label="[^"]+: \d+ records?"/);
    expect(html).toMatch(/<path class="phr-bm-region" data-phr-shape="abdomen"/);
  });
});

describe('the dashboard script and styles cover the widgets', () => {
  const js = readFileSync(new URL('../public/js/phr-dashboard.js', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../public/css/phr.css', import.meta.url), 'utf8');
  it('parses, runs once per page, and uses no eval, innerHTML or javascript:', () => {
    expect(() => new Script(js)).not.toThrow();
    expect(js).not.toMatch(/\beval\s*\(|new Function|innerHTML|document\.write|javascript:/);
    expect(js).toContain('data-phr-dashboard-js');
    expect(js).toContain('[data-phr-bodymap]');
    expect(js).toContain('button[data-phr-print]');
  });
  it('styles the body map from the checked palette tokens only, and prints it in black and white', () => {
    const block = css.slice(css.indexOf('/* ==== Body map'));
    expect(block.split('@media print')[0]!.replace(/\/\*[\s\S]*?\*\//g, '')).not.toMatch(/#[0-9a-f]{3,6}\b/i);
    expect(block).toMatch(/@media print[\s\S]*\.phr-bm-region \{ fill: #fff !important; stroke: #000 !important; \}/);
  });
});
