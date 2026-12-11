import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { buildAddonHost, openAddonTestDatabase, formatters } from '@jwilleke/ngdpbase-types/testing';
import type { Decision } from '@jwilleke/ngdpbase-types';
import { PHR_MIGRATIONS, PHR_LEDGER_TABLE } from '../managers/migrations.js';
import { PhrRecordStore, type Db } from '../managers/PhrRecordStore.js';
import { PhrManager } from '../managers/PhrManager.js';
import { createPhrRecordsPlugin } from '../plugins/PhrRecordsPlugin.js';
import { kindName, recordDate, recordName, recordValue } from '../display.js';
import { healthRecordsOnFor } from '../preferences.js';
import { SYNTHETIC_RECORDS } from '../dev/seedSynthetic.js';

const defaults = JSON.parse(readFileSync(new URL('../config/default-config.json', import.meta.url), 'utf8')) as Record<string, unknown>;
/** What a person reads: tags and attribute values (links) left out. */
const visibleText = (html: string): string => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
const allowAll = async (): Promise<Decision> => ({ permit: true, applicable: true, reason: 'test-allow', policyIds: [] });
const onFor = (...names: string[]) => healthRecordsOnFor(() => ({
  enabledAddonsFor: async (ctx) => (names.includes(String((ctx as { username?: string }).username)) ? ['phr'] : [])
}));

describe('plain-language display, nothing guessed', () => {
  it('names kinds the way users do', () => {
    expect(kindName('Observation', 2)).toBe('lab results and measurements');
    expect(kindName('Condition', 1)).toBe('condition');
    expect(kindName('ServiceRequest', 3)).toBe('service request');
  });

  it('reads name, date and value only where the record states them', () => {
    const r = SYNTHETIC_RECORDS.find((x) => x.id === 'syn-glucose-2021')!;
    expect(recordName(r)).toBe('Glucose');
    expect(recordDate(r)).toBe('2021-05-20');
    expect(recordValue(r)).toBe('112 mg/dL');
    const blank = SYNTHETIC_RECORDS.find((x) => x.id === 'syn-unnamed')!;
    expect(recordName(blank)).toBeUndefined();
    expect(recordDate(blank)).toBeUndefined();
    expect(recordName({ resourceType: 'MedicationStatement', medicationCodeableConcept: { text: 'Metformin' } })).toBe('Metformin');
  });
});

describe('[{PhrRecords}]', () => {
  let db: Db & { close(): void };
  let phr: PhrManager;
  const page = (userContext: unknown, query: Record<string, string> = {}) => ({ pageName: 'My Health Records', linkGraph: {}, formatters, userContext, query });
  const alice = { username: 'alice', isAuthenticated: true, roles: ['reader'] };

  beforeEach(async () => {
    db = openAddonTestDatabase<Db & { close(): void }>('phr', { migrations: PHR_MIGRATIONS, ledgerTable: PHR_LEDGER_TABLE }, { slug: 'phr', defaults });
    const host = buildAddonHost('phr', defaults);
    const sink = { logAuditEvent: async () => 'id', flushAuditQueue: async () => {} };
    phr = new PhrManager({ store: new PhrRecordStore(db), decide: allowAll, recordAudit: (e) => host.recordAuditEvent(sink, e), host, optedIn: async () => null, identityOf: async (c) => `urn:test:${c.username}`, usernameOf: async (id) => id.replace('urn:test:', '') });
  });
  afterEach(() => db.close());

  it('says so when there are no records yet', async () => {
    const html = await createPhrRecordsPlugin(() => phr, onFor('alice')).execute!(page(alice), {});
    expect(html).toContain("don't have any health records here yet");
  });

  it('shows what a user has by kind, their newest records, and "not stated" instead of guesses', async () => {
    for (const r of SYNTHETIC_RECORDS) await phr.write({ subject: alice as never, ipAddress: undefined, enforceDeny: async () => { throw new Error('no'); } }, r, 'synthetic');
    const html = await createPhrRecordsPlugin(() => phr, onFor('alice')).execute!(page(alice), {});
    const shown = visibleText(html);
    expect(shown).toContain('lab result or measurement');
    expect(shown).toContain('Hemoglobin A1c');
    // A record that states no name says so; nothing is guessed (requirement 9).
    expect(shown).toContain('Your provider sent a lab result or measurement without a name');
    expect(shown).not.toContain('Observation');
  });

  it('finds by words, and escapes what the user typed', async () => {
    for (const r of SYNTHETIC_RECORDS) await phr.write({ subject: alice as never, ipAddress: undefined, enforceDeny: async () => { throw new Error('no'); } }, r, 'synthetic');
    const plugin = createPhrRecordsPlugin(() => phr, onFor('alice'));
    expect(await plugin.execute!(page(alice, { q: 'prediab' }), {})).toContain('Prediabetes');
    const evil = await plugin.execute!(page(alice, { q: '<script>alert(1)</script>' }), {});
    expect(evil).not.toContain('<script>');
    expect(evil).toContain('&lt;script&gt;');
  });

  it('shows nothing to someone signed out or with health records off', async () => {
    const plugin = createPhrRecordsPlugin(() => phr, onFor('alice'));
    expect(await plugin.execute!(page(undefined), {})).toBe('');
    expect(await plugin.execute!(page({ username: 'bob', isAuthenticated: true }), {})).toBe('');
  });

  it('says nothing matched when a search only hits a hidden note', async () => {
    const caller = { subject: alice as never, ipAddress: undefined, enforceDeny: async () => { throw new Error('no'); } };
    await phr.write(caller, { resourceType: 'Observation', id: 'a1c', status: 'final', code: { text: 'Hemoglobin A1c' }, effectiveDateTime: '2024-09-03', valueQuantity: { value: 5.8, unit: '%' } }, 'synthetic');
    await phr.addNote(caller, { resourceType: 'Observation', id: 'a1c' }, 'Ask about the zwelterplan');
    const html = await createPhrRecordsPlugin(() => phr, onFor('alice')).execute!(page(alice, { q: 'zwelterplan' }), {});
    expect(html).toContain('Nothing in your records matches “zwelterplan”');
    expect(html).not.toContain('Matching “zwelterplan”');
    expect(html).not.toContain('phr-records-list');
  });

  it('still lists a visible record when a search also hits a hidden note', async () => {
    const caller = { subject: alice as never, ipAddress: undefined, enforceDeny: async () => { throw new Error('no'); } };
    await phr.write(caller, { resourceType: 'Observation', id: 'glucose', status: 'final', code: { text: 'Glucose' }, effectiveDateTime: '2021-05-20', valueQuantity: { value: 112, unit: 'mg/dL' } }, 'synthetic');
    await phr.addNote(caller, { resourceType: 'Observation', id: 'glucose' }, 'Remember this glucose reading');
    const html = await createPhrRecordsPlugin(() => phr, onFor('alice')).execute!(page(alice, { q: 'glucose' }), {});
    expect(html).toContain('Matching “glucose”');
    expect(html).toContain('Glucose');
    expect(html).toContain('phr-records-list');
    expect(html).not.toContain('Nothing in your records matches');
  });
});
