/**
 * yourphr#1171: DICOM CD zip handling and normalization.
 *
 * Synthetic, PHI-free fixtures only: no real patient, no real imaging study.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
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
  isArchiveClutter,
  isDicomDir,
  normalizeDicomFilename,
  inspectDicomCdZip,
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

function buildZip(files: Array<{ path: string; bytes: Buffer; compress?: boolean }>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const f of files) {
    const nameBuf = Buffer.from(f.path, 'utf8');
    const method = f.compress ? 8 : 0;
    const payload = f.compress ? deflateRawSync(f.bytes) : f.bytes;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(f.bytes.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lfh, nameBuf, payload);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(payload.length, 20);
    cdh.writeUInt32LE(f.bytes.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE(offset, 42);
    cdParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + payload.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

describe('DICOM CD clutter and DICOMDIR filtering (yourphr#1171)', () => {
  it('recognizes macOS and Windows imaging-CD clutter', () => {
    expect(isArchiveClutter('__MACOSX/DICOM/._IM00001')).toBe(true);
    expect(isArchiveClutter('DICOM/.DS_Store')).toBe(true);
    expect(isArchiveClutter('.hidden')).toBe(true);
    expect(isArchiveClutter('AUTORUN.INF')).toBe(true);
    expect(isArchiveClutter('VIEWER/StartViewer.exe')).toBe(true);
    expect(isArchiveClutter('VIEWER/qt5core.dll')).toBe(true);
    expect(isArchiveClutter('launch.bat')).toBe(true);
    expect(isArchiveClutter('settings.ini')).toBe(true);
    expect(isArchiveClutter('Thumbs.db')).toBe(true);
    expect(isArchiveClutter('DICOM/STUDY1/IM00001')).toBe(false);
    expect(isArchiveClutter('IMAGES/1.2.840.10008.5.1.4.1.1.2.1')).toBe(false);
    expect(isArchiveClutter('DICOMDIR')).toBe(false);
  });

  it('recognizes DICOMDIR index files and excludes them from documentKind', () => {
    const dicomDirBytes = syntheticDicom(99);
    expect(isDicomDir('DICOMDIR')).toBe(true);
    expect(isDicomDir('CD_ROOT/dicomdir')).toBe(true);
    expect(isDicomDir('DICOM/IM00001')).toBe(false);
    expect(documentKind({ name: 'DICOMDIR', mediaType: 'application/octet-stream', bytes: dicomDirBytes })).toBeUndefined();
    expect(documentKind({ name: '__MACOSX/._IM00001', mediaType: 'application/octet-stream', bytes: dicomDirBytes })).toBeUndefined();
    expect(documentKind({ name: 'DICOM/IM00001', mediaType: 'application/octet-stream', bytes: dicomDirBytes })?.contentType).toBe(DICOM_TYPE);
  });

  it('classifies clutter and DICOMDIR cleanly in readFolderFile', () => {
    const clutter = readFolderFile('VIEWER/StartViewer.exe', Buffer.from('MZ'));
    expect(clutter.kind).toBe('unsupported');
    if (clutter.kind === 'unsupported') expect(clutter.reason).toMatch(/clutter/i);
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

  it('disambiguates colliding basenames from different subdirectories', () => {
    const used = new Set<string>();
    expect(normalizeDicomFilename('DICOM/SERIES1/IM00001', used)).toBe('IM00001.dcm');
    expect(normalizeDicomFilename('DICOM/SERIES2/IM00001', used)).toBe('SERIES2__IM00001.dcm');
    expect(normalizeDicomFilename('STUDY2/SERIES2/IM00001', used)).toBe('STUDY2__SERIES2__IM00001.dcm');
    expect(normalizeDicomFilename('STUDY2/SERIES2/IM00001', used)).toBe('SERIES2__IM00001-2.dcm');
  });

  it('uses normalized .dcm title in DocumentReference for extensionless DICOM', () => {
    const bytes = syntheticDicom(1);
    const data: PhrDocumentData = { contentType: DICOM_TYPE, label: 'Imaging (DICOM)', size: bytes.length, sha1: 'abc' };
    const ref = documentReference(data, { ref: 'att-1', name: '1.2.840.10008.5.1.dcm', sha256: sha256(bytes) }, 'DICOM/1.2.840.10008.5.1');
    const att = (ref.content as Array<{ attachment: { title: string } }>)[0]!.attachment;
    expect(att.title).toBe('1.2.840.10008.5.1.dcm');
  });
});

describe('inspectDicomCdZip (yourphr#1171)', () => {
  it('detects nested extensionless slices, skips clutter & DICOMDIR, avoids collisions, and summarizes cleanly', () => {
    const sliceA = syntheticDicom(1);
    const sliceB = syntheticDicom(2);
    const sliceC = syntheticDicom(3);
    const zip = buildZip([
      { path: 'AUTORUN.INF', bytes: Buffer.from('[autorun]\nopen=viewer.exe') },
      { path: 'VIEWER/Viewer.exe', bytes: Buffer.from('MZ_SYNTHETIC') },
      { path: 'VIEWER/helper.dll', bytes: Buffer.from('DLL_SYNTHETIC') },
      { path: '__MACOSX/DICOM/._IM00001', bytes: syntheticDicom(1) },
      { path: 'DICOM/.DS_Store', bytes: Buffer.from('mac') },
      { path: 'DICOMDIR', bytes: syntheticDicom(0) },
      { path: 'DICOM/STUDY1/SERIES1/IM00001', bytes: sliceA, compress: true },
      { path: 'DICOM/STUDY1/SERIES2/IM00001', bytes: sliceB, compress: true },
      { path: 'IMAGES/1.2.840.10008.5.1.4.1.1.2.1', bytes: sliceC },
      { path: 'BACKUP/IM00001', bytes: sliceA }
    ]);

    const result = inspectDicomCdZip(zip);
    expect(result.isDicomCd).toBe(true);
    expect(result.slices).toHaveLength(3);
    expect(result.duplicates).toBe(1);
    expect(result.skippedDicomDir).toBe(1);
    expect(result.skippedClutter).toBe(5);
    expect(result.otherFiles).toHaveLength(0);
    expect(result.slices.map((s) => s.normalizedName)).toEqual([
      'IM00001.dcm',
      'SERIES2__IM00001.dcm',
      '1.2.840.10008.5.1.4.1.1.2.1.dcm'
    ]);
    expect(result.slices[0]!.bytes.equals(sliceA)).toBe(true);
    expect(result.slices[1]!.bytes.equals(sliceB)).toBe(true);
    expect(result.slices[2]!.bytes.equals(sliceC)).toBe(true);
    expect(result.summary).toContain('3 imaging slices');
    expect(result.summary).toContain('1 duplicate slice skipped');
    expect(result.summary).toContain('1 DICOMDIR index skipped');
    expect(result.summary).toContain('5 viewer/OS files skipped');
  });

  it('reports non-DICOM zips cleanly', () => {
    const zip = buildZip([{ path: 'readme.txt', bytes: Buffer.from('hello') }]);
    const result = inspectDicomCdZip(zip);
    expect(result.isDicomCd).toBe(false);
    expect(result.slices).toHaveLength(0);
    expect(result.otherFiles).toEqual(['readme.txt']);
    expect(result.summary).toMatch(/Not a DICOM CD archive/);
  });
});

describe('end-to-end DICOM CD zip import & SHA-256 dedup through documentShim + receiver', () => {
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

  it('re-importing the same DICOM CD zip deduplicates cleanly by SHA-256 and stores .dcm vault names', async () => {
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

    const zip = buildZip([
      { path: 'AUTORUN.INF', bytes: Buffer.from('[autorun]') },
      { path: 'DICOMDIR', bytes: syntheticDicom(0) },
      { path: 'DICOM/SERIES1/IM00001', bytes: syntheticDicom(10) },
      { path: 'DICOM/SERIES2/IM00001', bytes: syntheticDicom(20) }
    ]);

    const runImport = async (): Promise<string[]> => {
      const inspected = inspectDicomCdZip(zip);
      const statuses: string[] = [];
      for (const slice of inspected.slices) {
        const item: IceItem = { kind: 'file', name: slice.normalizedName, mediaType: 'application/octet-stream', bytes: slice.bytes };
        expect(shim.accepts.canRead?.(item)).toBe(true);
        const kept = await receiver.keepOriginal!(item, user('alice'), {} as OriginalKeep);
        expect(kept.status).toBe('stored');
        const readOut = await shim.read!(item, tools);
        const info: ReceiveInfo = {
          runId: 'run-dicom-cd',
          source: { name: slice.normalizedName, sha256: slice.sha256 },
          chain: ['phr.document'],
          original: { name: slice.normalizedName, ref: kept.ref!, sha256: slice.sha256 }
        };
        const outcome = await receiver.receive(readOut.items[0]!, user('alice'), info);
        statuses.push(outcome.status);
      }
      return statuses;
    };

    const first = await runImport();
    expect(first).toEqual(['stored', 'stored']);
    expect(vault.size).toBe(2);
    expect([...vault.values()].map((v) => v.name).sort()).toEqual(['IM00001.dcm', 'SERIES2__IM00001.dcm']);

    const second = await runImport();
    expect(second).toEqual(['duplicate', 'duplicate']);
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
    expect(isArchiveClutter('records/.notes/report.pdf')).toBe(false);
    expect(isArchiveClutter('__MACOSX/DICOM/._IM00001')).toBe(false);
    expect(isArchiveClutter('DICOM/.DS_Store')).toBe(false);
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
