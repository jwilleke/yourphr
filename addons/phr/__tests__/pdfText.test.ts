/**
 * yourphr#1186 (step b): a kept PDF's text is shown on its record's page
 * ("What this file says") and found by the dashboard search. The text comes
 * from ngdpbase (AttachmentManager.getStoreFileText), is read for the viewer
 * only, and is never stored by phr. Synthetic text only.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { buildAddonHost, openAddonTestDatabase, formatters } from '@jwilleke/ngdpbase-types/testing';
import type { ActorContext, Decision, PermissionSubject } from '@jwilleke/ngdpbase-types';
import { PHR_MIGRATIONS, PHR_LEDGER_TABLE } from '../managers/migrations.js';
import { PhrRecordStore, type Db } from '../managers/PhrRecordStore.js';
import { PhrManager, type PhrCaller } from '../managers/PhrManager.js';
import { createPhrRecordsPlugin } from '../plugins/PhrRecordsPlugin.js';
import { healthRecordsOnFor } from '../preferences.js';
import { pageList, pdfTextMatches, readPdfText, readableText, type KeptPdfText } from '../pdfText.js';

const defaults = JSON.parse(readFileSync(new URL('../config/default-config.json', import.meta.url), 'utf8')) as Record<string, unknown>;
const allowAll = async (): Promise<Decision> => ({ permit: true, applicable: true, reason: 'test-allow', policyIds: [] });
const caller = (username: string): PhrCaller => ({
  subject: { username, roles: ['reader'], isAuthenticated: true } as unknown as PermissionSubject,
  ipAddress: undefined,
  enforceDeny: async (p: string) => { throw new Error(`refused ${p}`); }
});

describe('PDF text helpers (pure)', () => {
  it('matches like the text search: every word, the last as a prefix', () => {
    const text = 'ATTEND PHY 875646 = SAMPLE, PAT\nCHARGE CODE 99213\nSERVICE DATES 2026-01-02';
    expect(pdfTextMatches(text, 'charge')).toBe(true);
    expect(pdfTextMatches(text, 'char')).toBe(true);
    expect(pdfTextMatches(text, 'sample pat')).toBe(true);
    expect(pdfTextMatches(text, 'charge missing')).toBe(false);
    expect(pdfTextMatches(text, 'harge')).toBe(false);
    expect(pdfTextMatches(text, '')).toBe(false);
    expect(pdfTextMatches('', 'charge')).toBe(false);
  });

  it('shows page breaks as blank lines and drops control characters', () => {
    expect(readableText('Page one\fPage two\r\n')).toBe('Page one\n\nPage two');
    expect(readableText('a\u0000b')).toBe('ab');
  });

  it('names pages in words', () => {
    expect(pageList([2])).toBe('2');
    expect(pageList([5, 2])).toBe('2 and 5');
    expect(pageList([4, 2, 3])).toBe('2, 3 and 4');
  });

  it('is null, never an error, when core has no text, fails, or is missing', async () => {
    const viewer = { username: 'alice' };
    expect(await readPdfText(null, 'a', viewer)).toBeNull();
    expect(await readPdfText({ getStoreFileText: async () => null }, 'a', viewer)).toBeNull();
    expect(await readPdfText({ getStoreFileText: async () => { throw new Error('locked'); } }, 'a', viewer)).toBeNull();
    expect(await readPdfText({} as KeptPdfText, 'a', viewer)).toBeNull();
  });
});

describe('a kept PDF on its record page and in search', () => {
  let db: Db & { close(): void };
  let phr: PhrManager;
  const on = healthRecordsOnFor(() => ({ enabledAddonsFor: async () => ['phr'] }));
  const alice = { username: 'alice', isAuthenticated: true, roles: ['reader'] };
  const calls: { id: string; who: string }[] = [];
  const texts: Record<string, { text: string; needsOcr: number[] } | null> = {
    'pdf-new': { text: 'ATTEND PHY 1 = SAMPLE, PAT\fCHARGE CODE 99213\nSERVICE DATES 2026-01-02 <b>x</b>', needsOcr: [3] },
    'pdf-old': null,
    'pdf-scan': { text: '', needsOcr: [1, 2] }
  };
  const vault: KeptPdfText = {
    getStoreFileText: async (id: string, ctx: ActorContext) => { calls.push({ id, who: ctx.username }); return texts[id] ?? null; }
  };
  const view = (query: Record<string, string> = {}, who: Record<string, unknown> = alice) =>
    createPhrRecordsPlugin(() => phr, on, () => vault).execute!({ pageName: 'My Health Records', linkGraph: {}, formatters, userContext: who, query } as never, {}) as Promise<string>;
  const doc = (id: string, file: string, type: string, title: string) => ({ resourceType: 'DocumentReference', id, status: 'current', type: { text: type },
    content: [{ attachment: { contentType: type === 'Image' ? 'image/jpeg' : 'application/pdf', url: `/attachments/${file}`, title, size: 2048 } }] });

  beforeEach(async () => {
    calls.length = 0;
    db = openAddonTestDatabase<Db & { close(): void }>('phr', { migrations: PHR_MIGRATIONS, ledgerTable: PHR_LEDGER_TABLE }, { slug: 'phr', defaults });
    const host = buildAddonHost('phr', defaults);
    const sink = { logAuditEvent: async () => 'id', flushAuditQueue: async () => {} };
    phr = new PhrManager({ store: new PhrRecordStore(db), decide: allowAll, recordAudit: (e) => host.recordAuditEvent(sink, e), host, optedIn: async () => null, identityOf: async (c) => `urn:test:${c.username}`, usernameOf: async (id) => id.replace('urn:test:', '') });
    const docs = [
      doc('upload-doc-1', 'pdf-new', 'PDF document', 'visit.pdf'),
      doc('upload-doc-2', 'pdf-old', 'PDF document', 'older.pdf'),
      doc('upload-doc-3', 'pdf-scan', 'PDF document', 'scan.pdf'),
      doc('upload-doc-4', 'img-1', 'Image', 'photo.jpg')
    ];
    for (const r of docs) await phr.write(caller('alice'), r, 'folder');
  });
  afterEach(() => db.close());

  it('shows "What this file says" with the text as read, escaped, and names pages that need OCR', async () => {
    const html = await view({ record: 'DocumentReference/upload-doc-1' });
    expect(html).toContain('<details class="phr-pdf-text" open><summary>What this file says</summary>');
    expect(html).toContain('The text as read from the file');
    expect(html).toContain('CHARGE CODE 99213');
    expect(html).toContain('ATTEND PHY 1 = SAMPLE, PAT\n\nCHARGE CODE');
    expect(html).not.toContain('<b>x</b>');
    expect(html).toContain('Page 3 has too little text to read');
    expect(html).not.toMatch(/\son[a-z]+=/);
    expect(calls).toEqual([{ id: 'pdf-new', who: 'alice' }]);
  });

  it('says so when no text was read (a PDF kept before core read PDF text)', async () => {
    const html = await view({ record: 'DocumentReference/upload-doc-2' });
    expect(html).toContain('No text was read from this PDF');
  });

  it('says a scan has no readable text', async () => {
    const html = await view({ record: 'DocumentReference/upload-doc-3' });
    expect(html).toContain('No text could be read from this PDF');
    expect(html).toContain('Pages 1 and 2 have too little text to read');
  });

  it('adds nothing for an image, and does not ask core for its text', async () => {
    const html = await view({ record: 'DocumentReference/upload-doc-4' });
    expect(html).not.toContain('What this file says');
    expect(calls).toEqual([]);
  });

  it('finds a PDF by words inside it, and only for its owner', async () => {
    const html = await view({ q: 'charge 99213' });
    expect(html).toContain('visit.pdf');
    expect(html).not.toContain('older.pdf');
    const none = await view({ q: 'charge' }, { username: 'bob', isAuthenticated: true, roles: ['reader'] });
    expect(none).not.toContain('visit.pdf');
    expect(none).toContain('Nothing in your records matches');
  });

  it('never writes the text into phr.db', async () => {
    await view({ record: 'DocumentReference/upload-doc-1' });
    await view({ q: 'charge' });
    const dump = JSON.stringify(db.prepare("SELECT content FROM phr_resources").all()) + JSON.stringify(db.prepare('SELECT body FROM phr_search_text').all());
    expect(dump).not.toContain('CHARGE CODE');
  });
});
