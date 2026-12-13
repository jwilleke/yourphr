/**
 * yourphr#1178: record pages. Kept files open in the browser (and only safe types do),
 * a document says what it is, and "Add a note" belongs to one record's own page.
 * Synthetic names only.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { buildAddonHost, openAddonTestDatabase, formatters } from '@jwilleke/ngdpbase-types/testing';
import type { Decision, PermissionSubject } from '@jwilleke/ngdpbase-types';
import { PHR_MIGRATIONS, PHR_LEDGER_TABLE } from '../managers/migrations.js';
import { PhrRecordStore, type Db } from '../managers/PhrRecordStore.js';
import { PhrManager, type PhrCaller } from '../managers/PhrManager.js';
import { createPhrRecordsPlugin } from '../plugins/PhrRecordsPlugin.js';
import { healthRecordsOnFor } from '../preferences.js';
import { recordDate } from '../display.js';
import { rowTitle, rowWords, detailFields, fileOpenUrl } from '../sections.js';
import { bytesMatch, fileHeaders, mountFiles, safeFileName, type VaultFiles } from '../routes/files.js';

const defaults = JSON.parse(readFileSync(new URL('../config/default-config.json', import.meta.url), 'utf8')) as Record<string, unknown>;
const allowAll = async (): Promise<Decision> => ({ permit: true, applicable: true, reason: 'test-allow', policyIds: [] });
const caller = (username: string): PhrCaller => ({
  subject: { username, roles: ['reader'], isAuthenticated: true } as unknown as PermissionSubject,
  ipAddress: undefined,
  enforceDeny: async (p: string) => { throw new Error(`refused ${p}`); }
});

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('synthetic')]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('synthetic')]);
const PDF = Buffer.from('%PDF-1.4 synthetic');
const GIF = Buffer.from('GIF89a synthetic');
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBPsynthetic')]);
const TEXT = Buffer.from('plain synthetic words');
const HTML = Buffer.from('<html><script>alert(1)</script></html>');

describe('kept files: how they are served (pure)', () => {
  const disposition = (type: string, bytes: Buffer, download = false) => fileHeaders(type, 'xray-scan.jpg', bytes, download).headers;

  it('opens JPEG, PNG, GIF, WebP, PDF and plain text inline, with nosniff and a real file name', () => {
    for (const [type, bytes] of [['image/jpeg', JPEG], ['image/png', PNG], ['image/gif', GIF], ['image/webp', WEBP], ['application/pdf', PDF], ['text/plain', TEXT]] as const) {
      const h = disposition(type, bytes);
      expect(h['Content-Disposition'], type).toBe('inline; filename="xray-scan.jpg"');
      expect(h['X-Content-Type-Options'], type).toBe('nosniff');
      expect(h['Content-Type'].startsWith(type), type).toBe(true);
      expect(h['Cache-Control']).toBe('private, no-store');
    }
    expect(disposition('text/plain', TEXT)['Content-Type']).toBe('text/plain; charset=utf-8');
    expect(disposition('IMAGE/JPEG; charset=x', JPEG)['Content-Disposition']).toContain('inline');
  });

  it('sandboxes everything except a PDF (a browser will not show a sandboxed PDF)', () => {
    expect(disposition('image/png', PNG)['Content-Security-Policy']).toBe('sandbox');
    expect(disposition('application/pdf', PDF)['Content-Security-Policy']).toBeUndefined();
  });

  it('never shows a script-capable or unknown type: it is an opaque download', () => {
    for (const type of ['text/html', 'image/svg+xml', 'application/xhtml+xml', 'application/octet-stream', 'application/javascript', 'application/dicom', 'text/xml', '', undefined, 42]) {
      const h = disposition(type as string, HTML);
      expect(h['Content-Disposition'], String(type)).toBe('attachment; filename="xray-scan.jpg"');
      expect(h['Content-Type'], String(type)).toBe('application/octet-stream');
      expect(h['X-Content-Type-Options']).toBe('nosniff');
      expect(h['Content-Security-Policy']).toBe('sandbox');
    }
  });

  it('downloads a viewable type whose bytes are not that type (a page named .jpg is not a picture)', () => {
    const h = disposition('image/jpeg', HTML);
    expect(h['Content-Disposition']).toContain('attachment');
    expect(h['Content-Type']).toBe('application/octet-stream');
    expect(bytesMatch('application/pdf', JPEG)).toBe(false);
    expect(bytesMatch('text/plain', Buffer.from([65, 0, 66]))).toBe(false);
  });

  it('?download=1 forces a download, keeping the real type', () => {
    const h = disposition('application/pdf', PDF, true);
    expect(h['Content-Disposition']).toBe('attachment; filename="xray-scan.jpg"');
    expect(h['Content-Type']).toBe('application/pdf');
  });

  it('makes a file name safe for a header', () => {
    expect(safeFileName('a"b\\c/d\r\ne\u00e9.pdf')).toBe('a_b_c_d__e_.pdf');
    expect(safeFileName('')).toBe('file');
    expect(safeFileName('x'.repeat(400)).length).toBe(150);
  });
});

describe('a document says what it is (pure)', () => {
  const doc = (extra: Record<string, unknown> = {}, attachment: Record<string, unknown> = {}) => ({
    resourceType: 'DocumentReference', id: 'doc-1', status: 'current',
    content: [{ attachment: { contentType: 'image/jpeg', url: '/attachments/att-1', title: '2026-01-15-xray-scan.jpg', size: 2594816, ...attachment } }],
    ...extra
  });

  it('names a generic upload by its file, and a described one by its description first', () => {
    expect(rowTitle(doc({ type: { text: 'Image' } })).title).toBe('Image: 2026-01-15-xray-scan.jpg');
    expect(rowTitle(doc({ type: { text: 'Image' }, description: 'Left wrist X-ray' })).title).toBe('Left wrist X-ray: 2026-01-15-xray-scan.jpg');
    expect(rowTitle(doc({ type: { coding: [{ display: 'Radiology report' }] } })).title).toBe('Radiology report: 2026-01-15-xray-scan.jpg');
    expect(rowTitle(doc()).title).toBe('2026-01-15-xray-scan.jpg');
  });

  it('says its file type and size, and a date only when the record states one', () => {
    expect(rowWords(doc()).detail).toBe('JPEG image, 2.5 MB, date not stated');
    expect(rowWords(doc({ date: '2026-01-15T10:00:00Z' })).detail).toBe('JPEG image, 2.5 MB, 2026-01-15');
    expect(rowWords(doc({}, { creation: '2025-12-31' })).detail).toBe('JPEG image, 2.5 MB, 2025-12-31');
    expect(rowWords(doc({ context: { period: { start: '2025-11-02' } } })).detail).toBe('JPEG image, 2.5 MB, 2025-11-02');
  });

  it('prefers date, then the file\'s creation, then the care period; never invents one', () => {
    expect(recordDate(doc({ date: '2026-02-01', context: { period: { start: '2020-01-01' } } }, { creation: '2025-12-31' }))).toBe('2026-02-01');
    expect(recordDate(doc({ context: { period: { start: '2020-01-01' } } }, { creation: '2025-12-31T08:00:00Z' }))).toBe('2025-12-31');
    expect(recordDate(doc({ context: { period: { start: '2020-01-01' } } }))).toBe('2020-01-01');
    expect(recordDate(doc())).toBeUndefined();
    expect(recordDate(doc({}, { creation: 'not a date' }))).toBeUndefined();
  });

  it('lists the description and the stated dates on its page', () => {
    const f = Object.fromEntries(detailFields(doc({ type: { text: 'Image' }, description: 'Left wrist X-ray', context: { period: { start: '2025-11-02' } } }, { creation: '2025-12-31' })).map((x) => [x.label, x.value]));
    expect(f).toMatchObject({ 'What it is': 'Image', Description: 'Left wrist X-ray', 'File name': '2026-01-15-xray-scan.jpg', 'File created': '2025-12-31', 'Care period started': '2025-11-02' });
  });

  it('links a kept file to phr\'s own route, never core\'s download address', () => {
    expect(fileOpenUrl(doc())).toBe('/api/phr/files/att-1');
    expect(fileOpenUrl(doc({}, { url: 'https://elsewhere.example/x.jpg' }))).toBeUndefined();
  });
});

describe('record pages and the file route', () => {
  let db: Db & { close(): void };
  let phr: PhrManager;
  const on = healthRecordsOnFor(() => ({ enabledAddonsFor: async () => ['phr'] }));
  const alice = { username: 'alice', isAuthenticated: true, roles: ['reader'] };
  const view = (query: Record<string, string> = {}) =>
    createPhrRecordsPlugin(() => phr, on).execute!({ pageName: 'My Health Records', linkGraph: {}, formatters, userContext: alice, query } as never, {}) as Promise<string>;
  const photo = { resourceType: 'DocumentReference', id: 'doc-1', status: 'current', type: { text: 'Image' },
    content: [{ attachment: { contentType: 'image/jpeg', url: '/attachments/att-1', title: '2026-01-15-xray-scan.jpg', size: 2048 } }] };
  const sheet = { resourceType: 'DocumentReference', id: 'doc-2', status: 'current', type: { text: 'PDF document' },
    content: [{ attachment: { contentType: 'application/pdf', url: '/attachments/att-2', title: 'lab-report.pdf', size: 2048 } }] };
  const lab = { resourceType: 'Observation', id: 'obs-1', status: 'final', code: { text: 'Hemoglobin A1c' }, effectiveDateTime: '2024-09-03', valueQuantity: { value: 5.8, unit: '%' } };

  beforeEach(async () => {
    db = openAddonTestDatabase<Db & { close(): void }>('phr', { migrations: PHR_MIGRATIONS, ledgerTable: PHR_LEDGER_TABLE }, { slug: 'phr', defaults });
    const host = buildAddonHost('phr', defaults);
    const sink = { logAuditEvent: async () => 'id', flushAuditQueue: async () => {} };
    phr = new PhrManager({ store: new PhrRecordStore(db), decide: allowAll, recordAudit: (e) => host.recordAuditEvent(sink, e), host, optedIn: async () => null, identityOf: async (c) => `urn:test:${c.username}`, usernameOf: async (id) => id.replace('urn:test:', '') });
    for (const r of [photo, sheet, lab]) await phr.write(caller('alice'), r, r.resourceType === 'DocumentReference' ? 'folder' : 'synthetic');
  });
  afterEach(() => db.close());

  it('"Open file" opens phr\'s file route in a new tab, with no download attribute', async () => {
    const detail = await view({ record: 'DocumentReference/doc-1' });
    expect(detail).toContain('href="/api/phr/files/att-1" target="_blank" rel="noopener">Open file</a>');
    expect(detail).not.toMatch(/<a [^>]*\sdownload[\s=>]/);
    expect(detail).not.toContain('href="/attachments/');
    expect(detail).toContain('href="/api/phr/files/att-1?download=1">Download</a>');
    // Every list says the same.
    expect(await view()).toContain('href="/api/phr/files/att-1"');
  });

  it('shows a picture preview on the record\'s own page only, and none for a PDF', async () => {
    const detail = await view({ record: 'DocumentReference/doc-1' });
    expect(detail).toContain('<img class="phr-preview-img" src="/api/phr/files/att-1" alt="Preview of Image: 2026-01-15-xray-scan.jpg" loading="lazy">');
    expect(detail).not.toContain('style=');
    expect(await view()).not.toContain('<img');
    expect(await view({ record: 'DocumentReference/doc-2' })).not.toContain('<img');
  });

  it('puts "Add a note" on one record\'s page, bound to that record, with no record dropdown', async () => {
    const detail = await view({ record: 'Observation/obs-1' });
    expect(detail).toContain('<form class="phr-note-form" data-phr-note-form data-resource-type="Observation" data-record-id="obs-1"');
    expect(detail).toContain('Add a note to this record');
    expect(detail).toContain('<textarea');
    expect(detail).not.toContain('<select');
    expect(detail).not.toContain('Which record');
    expect(detail).toContain('phr-dashboard.js');
  });

  it('has no "Add a note" form on the overview, and none on the raw-data page', async () => {
    expect(await view()).not.toContain('phr-note-form');
    expect(await view({ record: 'Observation/obs-1', view: 'technical' })).not.toContain('phr-note-form');
    expect(await view({ record: 'Observation/missing' })).not.toContain('phr-note-form');
    const page = readFileSync(new URL('../pages/my-health-records.md', import.meta.url), 'utf8');
    expect(page).not.toContain("[{Form id='phr-note'}]");
    expect(page).not.toContain('Which record');
  });

  it('the page script sends the note for the bound record to the notes API (no inline script)', () => {
    const js = readFileSync(new URL('../public/js/phr-dashboard.js', import.meta.url), 'utf8');
    expect(js).toContain("'/api/phr/notes'");
    expect(js).toContain("form.getAttribute('data-record-id')");
  });

  // The route, run against a recording Express stand-in.
  const serve = async (id: string, query: Record<string, string>, who: string, vault: VaultFiles | null) => {
    let handler!: (req: unknown, res: unknown) => void;
    class ApiError extends Error {}
    const host = {
      ApiError,
      sendApiError: (res: { status(n: number): { send(b: string): void } }) => res.status(403).send('forbidden'),
      logger: { error: () => undefined },
      ApiContext: { from: () => ({ ...caller(who), requirePermission: async () => undefined }) }
    };
    mountFiles({ get: (_p: string, h: typeof handler) => { handler = h; } } as never, {} as never, host as never, () => phr, () => vault);
    return new Promise<{ status: number; headers: Record<string, string>; body: unknown }>((resolve) => {
      const out = { status: 200, headers: {} as Record<string, string> };
      const res = {
        setHeader: (k: string, v: string) => { out.headers[k] = v; },
        status(n: number) { out.status = n; return res; },
        type(t: string) { out.headers['Content-Type'] = t; return res; },
        send(body: unknown) { resolve({ ...out, body }); }
      };
      handler({ params: { id }, query }, res);
    });
  };
  const vaultOf = (files: Record<string, { buffer: Buffer; type: string; name: string }>): VaultFiles => ({
    getPrivateStoreAttachment: async (id) => { const f = files[id]; return f ? { buffer: f.buffer, metadata: { name: f.name, encodingFormat: f.type } } : null; }
  });

  it('serves a kept picture inline to its owner, as a download with ?download=1', async () => {
    const vault = vaultOf({ 'att-1': { buffer: JPEG, type: 'image/jpeg', name: '2026-01-15-xray-scan.jpg' } });
    const ok = await serve('att-1', {}, 'alice', vault);
    expect(ok.status).toBe(200);
    expect(ok.headers['Content-Disposition']).toBe('inline; filename="2026-01-15-xray-scan.jpg"');
    expect(ok.headers['X-Content-Type-Options']).toBe('nosniff');
    expect(ok.body).toBe(JPEG);
    expect((await serve('att-1', { download: '1' }, 'alice', vault)).headers['Content-Disposition']).toContain('attachment');
  });

  it('serves an HTML or SVG kept file only as a download', async () => {
    await phr.write(caller('alice'), { ...photo, id: 'doc-3', content: [{ attachment: { contentType: 'text/html', url: '/attachments/att-3', title: 'page.html' } }] }, 'folder');
    const vault = vaultOf({ 'att-3': { buffer: HTML, type: 'text/html', name: 'page.html' } });
    const r = await serve('att-3', {}, 'alice', vault);
    expect(r.headers['Content-Disposition']).toBe('attachment; filename="page.html"');
    expect(r.headers['Content-Type']).toBe('application/octet-stream');
  });

  it('answers 404 for a file no record of the user points at, and for another user', async () => {
    const vault = vaultOf({ 'att-1': { buffer: JPEG, type: 'image/jpeg', name: 'a.jpg' }, 'att-9': { buffer: JPEG, type: 'image/jpeg', name: 'b.jpg' } });
    expect((await serve('att-9', {}, 'alice', vault)).status).toBe(404);
    expect((await serve('att-1', {}, 'bob', vault)).status).toBe(404);
    expect((await serve('att-1', {}, 'alice', vaultOf({}))).status).toBe(404);
    expect((await serve('att-1', {}, 'alice', null)).status).toBe(503);
  });
});
