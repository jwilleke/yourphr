/**
 * yourphr#1132: PDFs, images and DICOM files kept as documents, with the type
 * from core (sniffMime, as the engine hands it over in `item.mediaType`) and
 * the bytes kept once, by SHA-256, through core's AttachmentManager.
 *
 * Synthetic bytes only: no real document, no real person.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { buildAddonHost, openAddonTestDatabase } from '@jwilleke/ngdpbase-types/testing';
import type { ActorContext, Decision, IceItem, OriginalKeep, ReceiveInfo } from '@jwilleke/ngdpbase-types';
import { PHR_MIGRATIONS, PHR_LEDGER_TABLE } from '../managers/migrations.js';
import { PhrRecordStore, type Db } from '../managers/PhrRecordStore.js';
import { PhrManager } from '../managers/PhrManager.js';
import { healthRecordsReceiver, KEPT_TYPES } from '../importers/receiver.js';
import { DOCUMENT_TYPES, PHR_DOCUMENT_KIND, documentKind, documentShim, isDicom, type PhrDocumentData } from '../importers/documents.js';
import { localId } from '../managers/localIds.js';

const defaults = JSON.parse(readFileSync(new URL('../config/default-config.json', import.meta.url), 'utf8')) as Record<string, unknown>;
const user = (username: string): ActorContext => ({ username, roles: ['reader'], isAuthenticated: true } as unknown as ActorContext);
const tools = { options: {}, fetch: async (): Promise<never> => { throw new Error('no fetch in tests'); } };
const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

// Synthetic files, each the type its first bytes say.
const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n% synthetic\n'), Buffer.alloc(58, 0x20), Buffer.from('\n%%EOF')]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32, 2)]);
const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(32, 3)]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBP'), Buffer.alloc(32, 4)]);
const DCM = Buffer.concat([Buffer.alloc(128, 0), Buffer.from('DICM'), Buffer.alloc(64, 5)]);

/**
 * A file as ngdpbase's engine hands it over: `mediaType` is core's verdict
 * (`resolveUploadMime`, which asks `sniffMime`). A DICOM file has none from
 * sniffMime, so core passes the claim on, or `application/octet-stream`.
 */
const file = (name: string, bytes: Buffer, mediaType: string): IceItem => ({ kind: 'file', name, bytes, mediaType });

describe('phr.document: the type is core\'s, never phr\'s own', () => {
  it('takes each of PDF, PNG, JPEG, GIF and WebP from core\'s type', () => {
    expect(documentKind(file('a.pdf', PDF, 'application/pdf'))).toEqual({ contentType: 'application/pdf', label: 'PDF document' });
    expect(documentKind(file('a.png', PNG, 'image/png'))?.contentType).toBe('image/png');
    expect(documentKind(file('a.jpg', JPEG, 'image/jpeg'))?.contentType).toBe('image/jpeg');
    expect(documentKind(file('a.gif', GIF, 'image/gif'))?.contentType).toBe('image/gif');
    expect(documentKind(file('a.webp', WEBP, 'image/webp'))?.contentType).toBe('image/webp');
  });

  it('follows core\'s type even where the name and the bytes say otherwise: phr has no PDF or image table of its own', () => {
    // If phr sniffed PDF or images itself, or went by the name, each of these would come out differently.
    expect(documentKind(file('scan.png', PNG, 'application/pdf'))?.contentType).toBe('application/pdf');
    expect(documentKind(file('report.pdf', PDF, 'image/webp'))?.contentType).toBe('image/webp');
    expect(documentKind(file('report.pdf', PDF, 'application/octet-stream'))).toBeUndefined();
    expect(documentKind({ bytes: PNG })).toBeUndefined();
    for (const [bytes, name] of [[PDF, 'a.pdf'], [PNG, 'a.png'], [JPEG, 'a.jpg'], [GIF, 'a.gif'], [WEBP, 'a.webp']] as const) {
      expect(documentKind(file(name, bytes, 'text/plain'))).toBeUndefined();
    }
  });

  it('never takes markup for a document: core types an SVG or an HTML page as such', () => {
    expect(documentKind(file('a.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'image/svg+xml'))).toBeUndefined();
    expect(documentKind(file('a.pdf', Buffer.from('<!doctype html><p>%PDF-</p>'), 'text/html'))).toBeUndefined();
  });

  it('DICOM is the one local check (until ngdpbase#2726): the Part 10 signature, whatever the name or claim', () => {
    expect(isDicom(DCM)).toBe(true);
    expect(isDicom(PDF)).toBe(false);
    expect(isDicom(Buffer.alloc(131))).toBe(false);
    expect(documentKind(file('IM000001', DCM, 'application/octet-stream'))).toEqual({ contentType: 'application/dicom', label: 'Imaging (DICOM)' });
    expect(documentKind(file('a.dcm', Buffer.from('not dicom'), 'application/dicom'))).toBeUndefined();
  });

  it('every document type may be kept in phr\'s own vault (core\'s keep allowance)', () => {
    for (const t of DOCUMENT_TYPES) expect(KEPT_TYPES).toContain(t);
  });
});

describe('the document shim', () => {
  const shim = documentShim();

  it('claims documents by extension and type, and an extensionless DICOM by its content', () => {
    expect(shim.accepts.extensions).toEqual(expect.arrayContaining(['.pdf', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.dcm']));
    expect(shim.accepts.canRead?.(file('IM000001', DCM, 'application/octet-stream'))).toBe(true);
    expect(shim.accepts.canRead?.(file('renamed.pdf', Buffer.from('MZ not a pdf'), 'application/octet-stream'))).toBe(false);
  });

  it('describes the file without carrying its bytes: they are kept in the vault, not in phr\'s database', async () => {
    const out = await shim.read!(file('scan.pdf', PDF, 'application/pdf'), tools);
    expect(out.items).toHaveLength(1);
    const [item] = out.items;
    expect(item.kind).toBe(PHR_DOCUMENT_KIND);
    expect(item.bytes).toBeUndefined();
    expect(item.data).toEqual({ contentType: 'application/pdf', label: 'PDF document', size: PDF.length, sha1: createHash('sha1').update(PDF).digest('base64') });
  });

  it('refuses a file it cannot read, by reason only', async () => {
    await expect(shim.read!(file('x.pdf', Buffer.from('MZ'), 'application/octet-stream'), tools)).rejects.toThrow('not a PDF, image or DICOM file');
  });
});

describe('importing documents: each stored once, by SHA-256, and a file over the size limit refused', () => {
  const MAX = 4096; // stands in for ngdpbase.attachment.maxsize
  let db: Db & { close(): void };
  let phr: PhrManager;
  /** Core's AttachmentManager into one user's store, as it behaves: one file per SHA-256, refused over maxsize. */
  let stored: Map<string, { id: string; mimeType: string; size: number }>;
  let writes: number;

  beforeEach(() => {
    db = openAddonTestDatabase<Db & { close(): void }>('phr', { migrations: PHR_MIGRATIONS, ledgerTable: PHR_LEDGER_TABLE }, { slug: 'phr', defaults });
    stored = new Map();
    writes = 0;
    const host = buildAddonHost('phr', defaults);
    const sink = { logAuditEvent: async () => 'id', flushAuditQueue: async () => {} };
    const decide = async (): Promise<Decision> => ({ permit: true, applicable: true, reason: 'test-allow', policyIds: [] });
    phr = new PhrManager({ store: new PhrRecordStore(db), decide, recordAudit: (e) => host.recordAuditEvent(sink, e), host, optedIn: async () => null, identityOf: async (c) => `urn:test:${c.username}`, usernameOf: async (id) => id.replace('urn:test:', '') });
  });
  afterEach(() => db.close());

  const receiver = () => healthRecordsReceiver({
    records: () => phr,
    healthRecordsOn: async () => true,
    decide: async () => ({ permit: true, applicable: true, reason: 'test-allow', policyIds: [] }),
    pendingConsent: async () => [],
    keepInVault: async (f, _ctx, keep?: OriginalKeep) => {
      if (f.bytes.length > MAX) throw new Error('File too large. Maximum size: 4 KB');
      const mimeType = f.mediaType ?? 'application/octet-stream';
      if (!keep?.types.includes(mimeType)) throw new Error(`File type '${mimeType}' not allowed`);
      const key = sha256(f.bytes);
      const held = stored.get(key);
      if (held) return held.id;
      writes++;
      const id = `vault-${writes}`;
      stored.set(key, { id, mimeType, size: f.bytes.length });
      return id;
    }
  });
  const keep: OriginalKeep = { receiver: 'phr.health-records', addon: 'phr', user: 'alice', types: KEPT_TYPES } as unknown as OriginalKeep;

  /** What the engine does with one uploaded file: keep the original, read it with the shim, hand the item over with the kept original. */
  async function upload(f: IceItem): Promise<{ kept: string | undefined; status: string; message?: string }> {
    const r = receiver();
    const ctx = user('alice');
    const keptOut = await r.keepOriginal!(f, ctx, keep);
    if (keptOut.status === 'refused' || !keptOut.ref) return { kept: undefined, status: 'refused', message: keptOut.message };
    const hash = sha256(f.bytes!);
    const [item] = (await documentShim().read!(f, tools)).items;
    const info: ReceiveInfo = { runId: 'run-1', source: { name: f.name, sha256: hash }, chain: ['phr.document'], original: { name: f.name, sha256: hash, ref: keptOut.ref } };
    const out = await r.receive({ ...item, name: f.name }, ctx, info);
    return { kept: keptOut.ref, status: out.status, ...(out.message ? { message: out.message } : {}) };
  }

  const caller = { subject: user('alice'), ipAddress: undefined, enforceDeny: async () => { throw new Error('refused'); } };
  const docId = (b: Buffer): string => localId('urn:yourphr:source:folder', 'DocumentReference', `upload-doc-${sha256(b).slice(0, 40)}`);

  it('keeps a PDF, a PNG and a DICOM file, each once, with a DocumentReference pointing at its vault file', async () => {
    const pdf = await upload(file('scan.pdf', PDF, 'application/pdf'));
    const png = await upload(file('photo.png', PNG, 'image/png'));
    const dcm = await upload(file('IM000001', DCM, 'application/octet-stream'));
    expect([pdf.status, png.status, dcm.status]).toEqual(['stored', 'stored', 'stored']);
    expect(writes).toBe(3);
    expect(stored.get(sha256(DCM))?.mimeType).toBe('application/dicom');

    const doc = (await phr.read(caller, 'DocumentReference', docId(PDF)))?.resource as Record<string, unknown>;
    expect(doc.status).toBe('current');
    expect(doc.type).toEqual({ text: 'PDF document' });
    expect(doc.identifier).toEqual([{ system: 'urn:ietf:rfc:6920', value: `ni:///sha-256;${Buffer.from(sha256(PDF), 'hex').toString('base64url')}` }]);
    const attachment = (doc.content as { attachment: Record<string, unknown> }[])[0].attachment;
    expect(attachment).toEqual({ contentType: 'application/pdf', url: `/attachments/${pdf.kept}`, title: 'scan.pdf', size: PDF.length, hash: createHash('sha1').update(PDF).digest('base64') });
    // The bytes are in the vault only: phr's database holds no Binary copy.
    expect(await phr.list(caller, 'Binary')).toEqual([]);
    expect((await phr.read(caller, 'DocumentReference', docId(DCM)))?.resource.type).toEqual({ text: 'Imaging (DICOM)' });
  });

  it('the same file again, under any name, is the same vault file and the same record', async () => {
    const first = await upload(file('scan.pdf', PDF, 'application/pdf'));
    const again = await upload(file('copy of scan.pdf', PDF, 'application/pdf'));
    expect(again.kept).toBe(first.kept);
    expect(writes).toBe(1);
    expect((await phr.list(caller, 'DocumentReference')).length).toBe(1);
  });

  it('refuses a file over the attachment size limit, keeping nothing and recording nothing', async () => {
    const big = Buffer.concat([PDF, Buffer.alloc(MAX, 0x20)]);
    const out = await upload(file('big.pdf', big, 'application/pdf'));
    expect(out.status).toBe('refused');
    expect(out.message).toMatch(/could not be kept in your PHR vault: File too large/);
    expect(writes).toBe(0);
    expect(await phr.list(caller, 'DocumentReference')).toEqual([]);
  });

  it('refuses a document when no original was kept: its bytes live only in the vault', async () => {
    const [item] = (await documentShim().read!(file('scan.pdf', PDF, 'application/pdf'), tools)).items;
    const info: ReceiveInfo = { runId: 'run-1', source: { name: 'scan.pdf', sha256: sha256(PDF) }, chain: ['phr.document'] };
    const out = await receiver().receive({ ...item, name: 'scan.pdf', data: item.data as PhrDocumentData }, user('alice'), info);
    expect(out.status).toBe('refused');
    expect(out.message).toMatch(/choose to keep originals/);
    expect(await phr.list(caller, 'DocumentReference')).toEqual([]);
  });
});
