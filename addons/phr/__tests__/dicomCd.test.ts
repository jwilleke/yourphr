/**
 * yourphr#1171: DICOM CD zip handling and normalization.
 *
 * Synthetic, PHI-free fixtures only: no real patient, no real imaging study.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { buildAddonHost, openAddonTestDatabase } from '@jwilleke/ngdpbase-types/testing';
import type { ActorContext, Decision, IceItem, OriginalKeep, ReceiveInfo } from '@jwilleke/ngdpbase-types';
import { PHR_MIGRATIONS, PHR_LEDGER_TABLE } from '../managers/migrations.js';
import { PhrRecordStore, type Db } from '../managers/PhrRecordStore.js';
import { PhrManager } from '../managers/PhrManager.js';
import { healthRecordsReceiver } from '../importers/receiver.js';
import {
  DICOM_TYPE,
  documentKind,
  documentReference,
  documentShim,
  isCdViewerJunk,
  isDicomDir,
  normalizeDicomFilename,
  dicomFilename,
  type PhrDocumentData
} from '../importers/documents.js';
import { readFolderFile } from '../importers/recordsFolder.js';

const defaults = JSON.parse(readFileSync(new URL('../config/default-config.json', import.meta.url), 'utf8')) as Record<string, unknown>;
const user = (username: string): ActorContext => ({ username, roles: ['reader'], isAuthenticated: true } as unknown as ActorContext);
const tools = { options: {}, fetch: async (): Promise<never> => { throw new Error('no fetch in tests'); } };
const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

function syntheticDicom(tag: number): Buffer {
  return Buffer.concat([Buffer.alloc(128, 0), Buffer.from('DICM'), Buffer.from('SYNTHETIC_SLICE_' + tag)]);
}

describe('DICOM CD viewer junk and DICOMDIR filtering (yourphr#1171)', () => {
  it('recognizes imaging-CD viewer junk, and leaves OS noise to the engine', () => {
    expect(isCdViewerJunk('AUTORUN.INF')).toBe(true);
    expect(isCdViewerJunk('imaging-cd.zip/VIEWER/StartViewer.exe')).toBe(true);
    expect(isCdViewerJunk('VIEWER/qt5core.dll')).toBe(true);
    expect(isCdViewerJunk('launch.bat')).toBe(true);
    expect(isCdViewerJunk('settings.ini')).toBe(true);
    // OS noise is dropped by the engine (ngdpbase.import.engine.noise), not here.
    expect(isCdViewerJunk('__MACOSX/DICOM/._IM00001')).toBe(false);
    expect(isCdViewerJunk('DICOM/.DS_Store')).toBe(false);
    expect(isCdViewerJunk('Thumbs.db')).toBe(false);
    expect(isCdViewerJunk('DICOM/STUDY1/IM00001')).toBe(false);
    expect(isCdViewerJunk('IMAGES/1.2.840.10008.5.1.4.1.1.2.1')).toBe(false);
    expect(isCdViewerJunk('DICOMDIR')).toBe(false);
  });

  it('recognizes DICOMDIR index files and excludes them from documentKind', () => {
    const dicomDirBytes = syntheticDicom(99);
    expect(isDicomDir('DICOMDIR')).toBe(true);
    expect(isDicomDir('CD_ROOT/dicomdir')).toBe(true);
    expect(isDicomDir('imaging-cd.zip/DICOMDIR')).toBe(true);
    expect(isDicomDir('DICOM/IM00001')).toBe(false);
    expect(documentKind({ name: 'DICOMDIR', mediaType: 'application/octet-stream', bytes: dicomDirBytes })).toBeUndefined();
    expect(documentKind({ name: 'imaging-cd.zip/VIEWER/StartViewer.exe', mediaType: 'application/octet-stream', bytes: Buffer.from('MZ') })).toBeUndefined();
    expect(documentKind({ name: 'DICOM/IM00001', mediaType: 'application/octet-stream', bytes: dicomDirBytes })?.contentType).toBe(DICOM_TYPE);
  });

  it('classifies viewer junk and DICOMDIR cleanly in readFolderFile', () => {
    const clutter = readFolderFile('VIEWER/StartViewer.exe', Buffer.from('MZ'));
    expect(clutter.kind).toBe('unsupported');
    if (clutter.kind === 'unsupported') expect(clutter.reason).toMatch(/viewer/i);
    const dd = readFolderFile('DICOMDIR', syntheticDicom(0));
    expect(dd.kind).toBe('unsupported');
    if (dd.kind === 'unsupported') expect(dd.reason).toMatch(/DICOMDIR/i);
  });
});

describe('DICOM filename normalization without collisions (yourphr#1171)', () => {
  it('appends .dcm to extensionless and UID-only names, preserving existing .dcm/.dicom', () => {
    expect(normalizeDicomFilename('DICOM/IM00001')).toBe('IM00001.dcm');
    expect(normalizeDicomFilename('IMAGES/1.2.840.10008.5.1.4.1.1.2.1')).toBe('1.2.840.10008.5.1.4.1.1.2.1.dcm');
    expect(normalizeDicomFilename('scan.dcm')).toBe('scan.dcm');
    expect(normalizeDicomFilename('scan.DICOM')).toBe('scan.DICOM');
  });

  const view = (p: string, paths: string[]) => ({ name: 'imaging-cd.zip/' + p, archive: { name: 'imaging-cd.zip', path: p, paths } });

  it('keeps the plain basename when no other member of the archive shares it', () => {
    const paths = ['DICOM/SERIES1/IM00001', 'DICOM/SERIES1/IM00002'];
    expect(dicomFilename(view('DICOM/SERIES1/IM00001', paths))).toBe('IM00001.dcm');
    expect(dicomFilename({ name: 'IM00001' })).toBe('IM00001.dcm');
  });

  it('disambiguates colliding basenames from different subdirectories, whatever the order', () => {
    const paths = ['DICOM/SERIES1/IM00001', 'DICOM/SERIES2/IM00001', 'STUDY2/SERIES2/IM00001'];
    expect(dicomFilename(view('DICOM/SERIES1/IM00001', paths))).toBe('DICOM__SERIES1__IM00001.dcm');
    expect(dicomFilename(view('DICOM/SERIES2/IM00001', paths))).toBe('DICOM__SERIES2__IM00001.dcm');
    expect(dicomFilename(view('STUDY2/SERIES2/IM00001', [...paths].reverse()))).toBe('STUDY2__SERIES2__IM00001.dcm');
  });

  it('adds a short hash when sanitizing makes two folders equal', () => {
    const paths = ['A B/IM00001', 'A_B/IM00001'];
    const a = dicomFilename(view('A B/IM00001', paths));
    const b = dicomFilename(view('A_B/IM00001', paths));
    expect(a).not.toBe(b);
    expect(a).toMatch(/^A_B__IM00001-[0-9a-f]{8}\.dcm$/);
  });

  it('uses normalized .dcm title in DocumentReference for extensionless DICOM', () => {
    const bytes = syntheticDicom(1);
    const data: PhrDocumentData = { contentType: DICOM_TYPE, label: 'Imaging (DICOM)', size: bytes.length, sha1: 'abc' };
    const ref = documentReference(data, { ref: 'att-1', name: '1.2.840.10008.5.1.dcm', sha256: sha256(bytes) }, 'imaging-cd.zip/DICOM/1.2.840.10008.5.1');
    const att = (ref.content as Array<{ attachment: { title: string } }>)[0]!.attachment;
    expect(att.title).toBe('1.2.840.10008.5.1.dcm');
  });
});

describe('end-to-end DICOM CD import & SHA-256 dedup through documentShim + receiver', () => {
  let db: Db & { close(): void };
  let phr: PhrManager;

  beforeEach(() => {
    db = openAddonTestDatabase<Db & { close(): void }>('phr', { migrations: PHR_MIGRATIONS, ledgerTable: PHR_LEDGER_TABLE }, { slug: 'phr', defaults });
    const host = buildAddonHost('phr', defaults);
    const sink = { logAuditEvent: async () => 'id', flushAuditQueue: async () => {} };
    const decide = async (): Promise<Decision> => ({ permit: true, applicable: true, reason: 'test-allow', policyIds: [] });
    phr = new PhrManager({
      store: new PhrRecordStore(db),
      decide,
      recordAudit: (e) => host.recordAuditEvent(sink, e),
      host,
      optedIn: async () => null,
      identityOf: async (c) => 'urn:test:' + c.username,
      usernameOf: async (id) => id.replace('urn:test:', '')
    });
  });

  afterEach(() => db.close());

  it('re-importing the same DICOM CD deduplicates cleanly by SHA-256 and stores distinct .dcm vault names', async () => {
    const vault = new Map<string, { name: string; bytes: Buffer; mediaType?: string }>();
    const receiver = healthRecordsReceiver({
      records: () => phr,
      healthRecordsOn: async () => true,
      decide: async (): Promise<Decision> => ({ permit: true, applicable: true, reason: 'test-allow', policyIds: [] }),
      pendingConsent: async () => [],
      keepInVault: async (file) => {
        const id = sha256(file.bytes);
        if (!vault.has(id)) vault.set(id, { name: file.name, bytes: file.bytes, mediaType: file.mediaType });
        return id;
      }
    });
    const shim = documentShim();

    // What the engine hands phr after unpacking imaging-cd.zip (viewer junk and
    // DICOMDIR are declined by the shim; OS noise never reaches it).
    const paths = ['AUTORUN.INF', 'DICOMDIR', 'DICOM/SERIES1/IM00001', 'DICOM/SERIES2/IM00001'];
    const members = ['DICOM/SERIES1/IM00001', 'DICOM/SERIES2/IM00001'].map((p, i): IceItem => ({
      kind: 'file', name: 'imaging-cd.zip/' + p, mediaType: 'application/octet-stream', bytes: syntheticDicom(10 * (i + 1)),
      archive: { name: 'imaging-cd.zip', path: p, paths, read: () => undefined }
    }));
    for (const junk of ['AUTORUN.INF', 'DICOMDIR']) {
      expect(shim.accepts.canRead?.({ kind: 'file', name: 'imaging-cd.zip/' + junk, bytes: syntheticDicom(0) })).toBe(false);
    }

    const runImport = async (): Promise<string[]> => {
      const statuses: string[] = [];
      for (const item of members) {
        expect(shim.accepts.canRead?.(item)).toBe(true);
        const kept = await receiver.keepOriginal!(item, user('alice'), {} as OriginalKeep);
        expect(kept.status).toBe('stored');
        const readOut = await shim.read!(item, tools);
        const info: ReceiveInfo = {
          runId: 'run-dicom-cd',
          source: { name: item.name, sha256: sha256(item.bytes!) },
          chain: ['phr.document'],
          original: { name: item.name, ref: kept.ref!, sha256: sha256(item.bytes!) }
        };
        statuses.push((await receiver.receive(readOut.items[0]!, user('alice'), info)).status);
      }
      return statuses;
    };

    expect(await runImport()).toEqual(['stored', 'stored']);
    expect(vault.size).toBe(2);
    expect([...vault.values()].map((v) => v.name).sort()).toEqual(['DICOM__SERIES1__IM00001.dcm', 'DICOM__SERIES2__IM00001.dcm']);
    expect([...vault.values()].every((v) => v.mediaType === DICOM_TYPE)).toBe(true);

    expect(await runImport()).toEqual(['duplicate', 'duplicate']);
    expect(vault.size).toBe(2);
  });
});

describe('real ICE path: files as the engine unpacks them from a zip (yourphr#1171, review of #1200)', () => {
  let db: Db & { close(): void };
  let phr: PhrManager;

  beforeEach(() => {
    db = openAddonTestDatabase<Db & { close(): void }>('phr', { migrations: PHR_MIGRATIONS, ledgerTable: PHR_LEDGER_TABLE }, { slug: 'phr', defaults });
    const host = buildAddonHost('phr', defaults);
    const sink = { logAuditEvent: async () => 'id', flushAuditQueue: async () => {} };
    const decide = async (): Promise<Decision> => ({ permit: true, applicable: true, reason: 'test-allow', policyIds: [] });
    phr = new PhrManager({
      store: new PhrRecordStore(db),
      decide,
      recordAudit: (e) => host.recordAuditEvent(sink, e),
      host,
      optedIn: async () => null,
      identityOf: async (c) => 'urn:test:' + c.username,
      usernameOf: async (id) => id.replace('urn:test:', '')
    });
  });

  afterEach(() => db.close());

  /**
   * One unzipped member as ngdpbase's engine hands it on (src/ice/fileHandling.ts
   * expandUploads): named archive.zip/inner/path, with the archive view (#2118).
   */
  function member(archiveName: string, paths: string[], p: string, bytes: Buffer): IceItem {
    return {
      kind: 'file',
      name: archiveName + '/' + p,
      mediaType: 'application/octet-stream',
      bytes,
      archive: { name: archiveName, path: p, paths, read: () => undefined }
    };
  }

  async function documentTitles(): Promise<string[]> {
    const rows = db.prepare("SELECT content FROM phr_resources WHERE resource_type = 'DocumentReference' AND deleted = 0").all() as Array<{ content: string }>;
    return rows.map((r) => (JSON.parse(r.content) as { content: Array<{ attachment: { title: string } }> }).content[0]!.attachment.title);
  }

  it('gives SERIES1/IM00001 and SERIES2/IM00001 distinct vault names and titles through keepOriginal, the document shim and receive', async () => {
    const vault = new Map<string, { name: string; bytes: Buffer }>();
    const receiver = healthRecordsReceiver({
      records: () => phr,
      healthRecordsOn: async () => true,
      decide: async (): Promise<Decision> => ({ permit: true, applicable: true, reason: 'test-allow', policyIds: [] }),
      pendingConsent: async () => [],
      keepInVault: async (file) => {
        const id = sha256(file.bytes);
        if (!vault.has(id)) vault.set(id, { name: file.name, bytes: file.bytes });
        return id;
      }
    });
    const shim = documentShim();
    const paths = ['AUTORUN.INF', 'DICOMDIR', 'DICOM/SERIES1/IM00001', 'DICOM/SERIES2/IM00001'];
    const files = [
      member('imaging-cd.zip', paths, 'DICOM/SERIES1/IM00001', syntheticDicom(10)),
      member('imaging-cd.zip', paths, 'DICOM/SERIES2/IM00001', syntheticDicom(20))
    ];

    for (const file of files) {
      expect(shim.accepts.canRead?.(file)).toBe(true);
      const kept = await receiver.keepOriginal!(file, user('alice'), {} as OriginalKeep);
      expect(kept.status).toBe('stored');
      const readOut = await shim.read!(file, tools);
      const info: ReceiveInfo = {
        runId: 'run-real-path',
        source: { name: file.name, sha256: sha256(file.bytes!) },
        chain: ['phr.document'],
        original: { name: file.name, ref: kept.ref!, sha256: sha256(file.bytes!) }
      };
      expect((await receiver.receive(readOut.items[0]!, user('alice'), info)).status).toBe('stored');
    }

    const vaultNames = [...vault.values()].map((v) => v.name);
    expect(vault.size).toBe(2);
    expect(new Set(vaultNames).size).toBe(2);
    for (const n of vaultNames) expect(n).toMatch(/\.dcm$/);

    const titles = await documentTitles();
    expect(titles).toHaveLength(2);
    expect(new Set(titles).size).toBe(2);
    // The vault name and the DocumentReference title agree for each slice.
    expect([...titles].sort()).toEqual([...vaultNames].sort());
  });

  it('does not take imaging-CD viewer junk or DICOMDIR as documents', () => {
    const shim = documentShim();
    const junk: Array<[string, Buffer]> = [
      ['AUTORUN.INF', Buffer.from('[autorun]')],
      ['VIEWER/StartViewer.exe', Buffer.from('MZ_SYNTHETIC')],
      ['VIEWER/helper.dll', Buffer.from('DLL_SYNTHETIC')],
      ['DICOMDIR', syntheticDicom(0)],
      ['DICOM/DICOMDIR', syntheticDicom(0)]
    ];
    for (const [p, bytes] of junk) {
      expect(shim.accepts.canRead?.(member('imaging-cd.zip', [p], p, bytes)), p).toBe(false);
    }
    expect(shim.accepts.canRead?.(member('imaging-cd.zip', ['DICOM/IM00001'], 'DICOM/IM00001', syntheticDicom(1)))).toBe(true);
  });

  it('does not drop a dot-named folder: OS noise (__MACOSX/, ._*, .DS_Store) is the engine noise list\'s', () => {
    const pdf = Buffer.from('%PDF-1.4 synthetic');
    expect(documentKind({ name: 'records/.notes/report.pdf', mediaType: 'application/pdf', bytes: pdf })?.contentType).toBe('application/pdf');
    expect(isCdViewerJunk('records/.notes/report.pdf')).toBe(false);
    expect(isCdViewerJunk('__MACOSX/DICOM/._IM00001')).toBe(false);
    expect(isCdViewerJunk('DICOM/.DS_Store')).toBe(false);
  });

  it('has no zip reader of its own: the engine unpacks zips', async () => {
    const docs = await import('../importers/documents.js') as Record<string, unknown>;
    const cd = await import('../importers/dicomCd.js') as Record<string, unknown>;
    for (const name of ['readZipEntries', 'inspectDicomCdZip', 'inspectDicomCdEntries', 'isZip']) {
      expect(docs[name], name).toBeUndefined();
      expect(cd[name], name).toBeUndefined();
    }
  });
});
