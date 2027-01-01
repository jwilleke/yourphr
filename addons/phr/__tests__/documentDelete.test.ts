
/**
 * yourphr#1168: deleting and restoring documents, and protecting the vault
 * files that current health records still name. Synthetic files only.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { buildAddonHost, openAddonTestDatabase } from '@jwilleke/ngdpbase-types/testing';
import type { ActorContext, Decision, IceItem, IceRunRequest, ReceiveInfo } from '@jwilleke/ngdpbase-types';
import { PHR_MIGRATIONS, PHR_LEDGER_TABLE } from '../managers/migrations.js';
import { PhrRecordStore, type Db } from '../managers/PhrRecordStore.js';
import { PhrManager, type DocumentVault, type PhrCaller } from '../managers/PhrManager.js';
import { healthRecordsReceiver } from '../importers/receiver.js';
import { documentShim } from '../importers/documents.js';
import { localId } from '../managers/localIds.js';
import { mountDocuments } from '../routes/documents.js';
import { deleteDocumentBlock, deletedDocumentsBlock } from '../plugins/documentActions.js';

const defaults = JSON.parse(readFileSync(new URL('../config/default-config.json', import.meta.url), 'utf8')) as Record<string, unknown>;
const user = (username: string): ActorContext => ({ username, roles: ['reader'], isAuthenticated: true } as unknown as ActorContext);
const caller = (username = 'alice'): PhrCaller => ({ subject: user(username), ipAddress: undefined, enforceDeny: async () => { throw new Error('refused'); } });
const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n% synthetic delete test\n'), Buffer.alloc(58, 0x20), Buffer.from('\n%%EOF')]);
const file: IceItem = { kind: 'file', name: 'scan.pdf', bytes: PDF, mediaType: 'application/pdf' };
const DOC = localId('urn:yourphr:source:folder', 'DocumentReference', `upload-doc-${sha256(PDF).slice(0, 40)}`);
const local = (type: string, id: string, source = 'folder') => localId(`urn:yourphr:source:${source}`, type, id);

interface VaultFile { owner: string; hash: string; store: string; mentions: unknown[] }

describe('removing and restoring PHR documents', () => {
  let db: Db & { close(): void };
  let store: PhrRecordStore;
  let phr: PhrManager;
  let files: Map<string, VaultFile>;
  let counter: number;
  let locked: boolean;
  let denyDelete: boolean;
  let failDelete: boolean;
  let audits: { action?: string; result?: string; resource?: string }[];

  beforeEach(() => {
    db = openAddonTestDatabase<Db & { close(): void }>('phr', { migrations: PHR_MIGRATIONS, ledgerTable: PHR_LEDGER_TABLE }, { slug: 'phr', defaults });
    store = new PhrRecordStore(db);
    files = new Map();
    counter = 0;
    locked = false;
    denyDelete = false;
    failDelete = false;
    audits = [];
    const host = buildAddonHost('phr', defaults);
    const sink = { logAuditEvent: async () => 'id', flushAuditQueue: async () => {} };
    const vault: DocumentVault = {
      ownStoreFingerprints: async (ctx, name) => locked ? null : new Map(
        [...files].filter(([, f]) => f.owner === ctx.username && f.store === name).map(([id, f]) => [f.hash, id])),
      getPrivateStoreAttachments: async (ctx) => [...files].filter(([, f]) => f.owner === ctx.username)
        .map(([id, f]) => ({ identifier: id, store: f.store, mentions: f.mentions })),
      deleteAttachment: async (id, ctx) => {
        if (failDelete) throw new Error('vault refused');
        const f = files.get(id);
        if (!f || f.owner !== ctx.username) return false;
        if (phr.heldVaultFiles([`urn:test:${ctx.username}`], [id]).length > 0) throw new Error('file in use');
        return files.delete(id);
      }
    };
    phr = new PhrManager({
      store,
      decide: async (_ctx, req): Promise<Decision> => ({ permit: !(denyDelete && req.action === 'phr-delete'), applicable: true, reason: 'test', policyIds: [] }),
      recordAudit: (e) => { audits.push(e as never); return host.recordAuditEvent(sink, e); },
      host, optedIn: async () => null, identityOf: async (c) => `urn:test:${c.username}`, usernameOf: async (id) => id.replace('urn:test:', ''),
      vault: () => vault
    });
  });
  afterEach(() => db.close());

  function keep(bytes: Buffer, who = 'alice', name = 'phr'): string {
    const hash = sha256(bytes);
    for (const [id, f] of files) if (f.owner === who && f.hash === hash && f.store === name) return id;
    const id = `vault-${++counter}`;
    files.set(id, { owner: who, hash, store: name, mentions: [] });
    return id;
  }

  const receiver = () => healthRecordsReceiver({
    records: () => phr,
    healthRecordsOn: async () => true,
    decide: async () => ({ permit: true, applicable: true, reason: 'test', policyIds: [] }),
    pendingConsent: async () => [],
    keepInVault: async (f, ctx) => keep(f.bytes, ctx.username),
    vaultFiles: async (ctx) => locked ? null : new Map(
      [...files].filter(([, f]) => f.owner === ctx.username && f.store === 'phr').map(([id, f]) => [f.hash, id]))
  });

  async function upload(opts: { who?: string; restore?: string; previous?: string; bytes?: Buffer } = {}) {
    const who = opts.who ?? 'alice';
    const bytes = opts.bytes ?? PDF;
    const input = { ...file, bytes };
    const r = receiver();
    const ctx = user(who);
    let ref = opts.previous;
    if (!ref) {
      const kept = await r.keepOriginal!(input, ctx);
      if (kept.status === 'refused') return kept;
      ref = kept.ref;
    }
    const tools = { options: opts.restore ? { phrRestoreDocument: opts.restore } : {}, fetch: async (): Promise<never> => { throw new Error('no fetch'); } };
    const [item] = (await documentShim().read!(input, tools)).items;
    const hash = sha256(bytes);
    const info: ReceiveInfo = { runId: 'run', source: { name: input.name, sha256: hash }, chain: ['phr.document'], original: { name: input.name, sha256: hash, ref: ref! } };
    return r.receive({ ...item, name: input.name }, ctx, info);
  }

  const held = (who = 'alice') => phr.heldVaultFiles([`urn:test:${who}`], [...files.keys()]);

  it('deletes the document and its vault file, with an audit entry', async () => {
    expect((await upload()).status).toBe('stored');
    expect(held()).toEqual(['vault-1']);
    audits.length = 0;
    expect(await phr.deleteDocument(caller(), DOC)).toEqual({ deletedFiles: 1, keptFiles: 0 });
    expect(await phr.read(caller(), 'DocumentReference', DOC)).toBeUndefined();
    expect(files.size).toBe(0);
    expect(held()).toEqual([]);
    expect(audits.some((a) => a.action === 'phr-delete' && a.result === 'allow' && a.resource === `DocumentReference/${DOC}`)).toBe(true);
    expect((await phr.deletedDocuments(caller())).map((d) => d.id)).toEqual([DOC]);
  });

  it('refuses another user and a user without phr-delete', async () => {
    await upload();
    await expect(phr.deleteDocument(caller('bob'), DOC)).rejects.toMatchObject({ status: 404 });
    denyDelete = true;
    await expect(phr.deleteDocument(caller(), DOC)).rejects.toThrow('refused');
    expect(files.size).toBe(1);
    expect(await phr.read(caller(), 'DocumentReference', DOC)).toBeDefined();
    denyDelete = false;
    await phr.deleteDocument(caller(), DOC);
    await expect(phr.deletedDocument(caller('bob'), DOC)).rejects.toMatchObject({ status: 404 });
    expect(await phr.deletedDocuments(caller('bob'))).toEqual([]);
  });

  it('keeps a file while another health record names it, and deletes it with the last one', async () => {
    await upload();
    await phr.importFile(caller(), { resources: [{
      resourceType: 'DocumentReference', id: 'shared', status: 'current',
      content: [{ attachment: { url: 'https://example.test/attachments/vault-1' } }]
    }], skippedEntries: 0 });
    expect(await phr.deleteDocument(caller(), DOC)).toEqual({ deletedFiles: 0, keptFiles: 1 });
    expect(held()).toEqual(['vault-1']);
    expect(await phr.deleteDocument(caller(), local('DocumentReference', 'shared'))).toEqual({ deletedFiles: 1, keptFiles: 0 });
    expect(files.size).toBe(0);
  });

  it('keeps a file a vault page uses, and never deletes files outside the PHR vault', async () => {
    await upload();
    files.get('vault-1')!.mentions = [{ name: 'Some page' }];
    expect(await phr.deleteDocument(caller(), DOC)).toEqual({ deletedFiles: 0, keptFiles: 1 });
    expect(files.has('vault-1')).toBe(true);

    const outside = keep(Buffer.from('outside'), 'alice', 'personal');
    await phr.importFile(caller(), { resources: [{
      resourceType: 'DocumentReference', id: 'outside', status: 'current',
      content: [{ attachment: { url: `/attachments/${outside}` } }]
    }], skippedEntries: 0 });
    expect(await phr.deleteDocument(caller(), local('DocumentReference', 'outside'))).toEqual({ deletedFiles: 0, keptFiles: 0 });
    expect(files.has(outside)).toBe(true);
  });

  it('leaves everything as it was when the vault is locked or the file deletion fails', async () => {
    await upload();
    locked = true;
    await expect(phr.deleteDocument(caller(), DOC)).rejects.toMatchObject({ status: 409 });
    expect(await phr.read(caller(), 'DocumentReference', DOC)).toBeDefined();
    locked = false;
    failDelete = true;
    await expect(phr.deleteDocument(caller(), DOC)).rejects.toMatchObject({ status: 409 });
    expect(await phr.read(caller(), 'DocumentReference', DOC)).toBeDefined();
    expect(held()).toEqual(['vault-1']);
  });

  it('protects only files named by that user and by current records', async () => {
    await upload();
    keep(Buffer.from('unused'));
    const bob = await upload({ who: 'bob' });
    expect(bob.status).toBe('stored');
    expect(held('alice')).toEqual(['vault-1']);
    expect(held('bob')).toEqual(['vault-3']);
    expect(phr.heldVaultFiles(['urn:test:alice'], ['vault-2'])).toEqual([]);
    await phr.remove(caller(), 'DocumentReference', DOC);
    expect(held('alice')).toEqual([]);
  });

  it.each(['same scope ledger', 'fresh scope'])('leaves a deleted document deleted on re-import (%s)', async (mode) => {
    await upload();
    await phr.deleteDocument(caller(), DOC);
    const again = await upload(mode === 'same scope ledger' ? { previous: 'vault-1' } : {});
    expect(again.status).toBe('duplicate');
    expect(again.message).toContain('you deleted this document');
    expect(await phr.read(caller(), 'DocumentReference', DOC)).toBeUndefined();
    expect(files.size).toBe(0);
  });

  it('leaves a deleted document deleted for FHIR imports from the same source', async () => {
    const resource = { resourceType: 'DocumentReference', id: 'fhir', status: 'current', content: [{ attachment: { title: 'note' } }] };
    await phr.importFile(caller(), { resources: [resource], skippedEntries: 0 });
    const id = local('DocumentReference', 'fhir');
    await phr.deleteDocument(caller(), id);
    const report = await phr.importFile(caller(), { resources: [resource], skippedEntries: 0 });
    expect(report.deleted).toBe(1);
    expect(await phr.read(caller(), 'DocumentReference', id)).toBeUndefined();
    await phr.restoreUnlinkedDocument(caller(), id);
    expect(await phr.read(caller(), 'DocumentReference', id)).toBeDefined();
  });

  it('restores an uploaded document only when the user chooses to, with the new vault file', async () => {
    await upload();
    await phr.deleteDocument(caller(), DOC);
    await phr.beginRestore(caller(), DOC);
    locked = false;
    const r = receiver();
    const kept = await r.keepOriginal!(file, user('alice'));
    expect(kept.ref).toBe('vault-2');
    // The background run of an encrypted site cannot open the vault; the file kept at upload is used.
    locked = true;
    expect((await upload({ restore: DOC, previous: kept.ref! })).status).toBe('stored');
    locked = false;
    const doc = await phr.read(caller(), 'DocumentReference', DOC);
    expect(JSON.stringify(doc?.resource)).toContain('/attachments/vault-2');
    expect(held()).toEqual(['vault-2']);
    // An old scope still remembers the first vault id: use the file held now.
    expect((await upload({ previous: 'vault-1' })).status).toBe('duplicate');
    expect(JSON.stringify((await phr.read(caller(), 'DocumentReference', DOC))?.resource)).toContain('/attachments/vault-2');
    expect(await phr.deletedDocuments(caller())).toEqual([]);
  });

  async function request(action: 'delete' | 'restore', id: string, who = 'alice', body: Buffer = Buffer.alloc(0)) {
    const handlers = new Map<string, (req: unknown, res: unknown) => void>();
    const permissions: string[] = [];
    class ApiError extends Error {}
    let queued: IceRunRequest | undefined;
    const host = {
      ApiError,
      sendApiError: (res: { status(n: number): void }) => res.status(403),
      logger: { error: () => undefined },
      ApiContext: { from: () => ({ ...caller(who), requirePermission: async (p: string) => { permissions.push(p); } }) }
    };
    const engine = {
      getManager: (name: string) => name === 'ImportManager' ? {
        enqueueUpload: async (req: IceRunRequest) => {
          queued = req;
          const source = req.source as { files: { bytes: Buffer }[] };
          await upload({ who, bytes: source.files[0]!.bytes, restore: req.options?.phrRestoreDocument as string | undefined });
          return 'restore-run';
        }
      } : name === 'ConfigurationManager' ? { getProperty: (_k: string, d: unknown) => d } : null
    };
    mountDocuments({ post: (p: string, h: (req: unknown, res: unknown) => void) => { handlers.set(p, h); } } as never, engine as never, host as never, () => phr);
    const req = Object.assign(Readable.from(body.length ? [body] : []), { params: { id } });
    return new Promise<{ status: number; body: unknown; permissions: string[]; queued?: IceRunRequest }>((resolve) => {
      let status = 200;
      const done = () => resolve({ status, body, permissions, queued });
      const res = {
        status(n: number) { status = n; if (n === 403) done(); return res; },
        json(b: unknown) { resolve({ status, body: b, permissions, queued }); return res; }
      };
      handlers.get(`/api/phr/documents/:id/${action}`)!(req, res);
    });
  }

  it('serves delete and restore routes, and restores only the same file', async () => {
    await upload();
    expect((await request('delete', DOC, 'bob')).status).toBe(404);
    const removed = await request('delete', DOC);
    expect(removed.status).toBe(200);
    expect(removed.permissions).toEqual(['phr-delete']);

    const wrong = await request('restore', DOC, 'alice', Buffer.from('%PDF-1.7 different'));
    expect(wrong.status).toBe(400);
    expect(wrong.queued).toBeUndefined();

    const restored = await request('restore', DOC, 'alice', PDF);
    expect(restored.status).toBe(202);
    expect(restored.permissions).toEqual(['phr-write']);
    expect(restored.queued?.original).toBe('keep');
    expect(restored.queued?.scope).toMatch(/^phr-restore-/);
    expect(await phr.read(caller(), 'DocumentReference', DOC)).toBeDefined();
  });

  it('renders native dialogs and restore forms without inline handlers', async () => {
    await upload();
    const esc = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
    const doc = (await phr.read(caller(), 'DocumentReference', DOC))!;
    const html = deleteDocumentBlock(doc, '<b>doc</b>', esc);
    expect(html).toContain('<dialog');
    expect(html).toContain('&lt;b>doc');
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    await phr.deleteDocument(caller(), DOC);
    const list = deletedDocumentsBlock(await phr.deletedDocuments(caller()), esc);
    expect(list).toContain('type="file"');
    expect(list).not.toMatch(/\son[a-z]+\s*=/i);
  });
});
