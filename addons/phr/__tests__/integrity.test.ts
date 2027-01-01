/** Damaged files in the phr records folder (yourphr#1070). Synthetic files only. */
import { describe, expect, it } from 'vitest';
import type { IceItem } from '@jwilleke/ngdpbase-types';
import { documentShim } from '../importers/documents.js';
import { ccdaShim, fhirShim } from '../importers/shims.js';
import { readFolderFile } from '../importers/recordsFolder.js';

const fetch = async (): Promise<never> => { throw new Error('no fetch in tests'); };
const tools = { options: {}, fetch };
const item = (name: string, bytes: Buffer, mediaType?: string): IceItem => ({ kind: 'file', name, bytes, ...(mediaType ? { mediaType } : {}) });

function dicom(): Buffer {
  const element = Buffer.from([0x08, 0x00, 0x60, 0x00, 0x43, 0x53, 0x02, 0x00, 0x4d, 0x52]);
  // Dataset follows the file meta data; use a file meta element first.
  const meta = Buffer.from([0x02, 0x00, 0x01, 0x00, 0x4f, 0x42, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x00, 0x01]);
  return Buffer.concat([Buffer.alloc(128), Buffer.from('DICM'), meta, element]);
}

describe('integrity of phr records folder imports', () => {
  it('flags zero-filled and almost zero-filled records', async () => {
    const almost = Buffer.concat([Buffer.from('{"resourceType":"Patient"}'), Buffer.alloc(4096)]);
    expect(readFolderFile('zero.txt', Buffer.alloc(20))).toMatchObject({ kind: 'unreadable', reason: 'the file contains only zero bytes — copy or download it again' });
    await expect(fhirShim().read!(item('records.json', almost), tools)).rejects.toThrow('almost only zero bytes');
    const xml = Buffer.concat([Buffer.from('<ClinicalDocument/>'), Buffer.alloc(4096)]);
    await expect(ccdaShim().read!(item('summary.xml', xml), tools)).rejects.toThrow('almost only zero bytes');
    expect(readFolderFile('good.json', Buffer.from('{"resourceType":"Patient"}')).kind).toBe('fhir');
  });

  it('flags incomplete documents and names the file, while keeping complete ones', async () => {
    const shim = documentShim();
    await expect(shim.read!(item('folder/letter.pdf', Buffer.from('%PDF-1.7\npartial'), 'application/pdf'), tools))
      .rejects.toThrow('folder/letter.pdf: the PDF is incomplete or damaged');
    const full = dicom();
    await expect(shim.read!(item('DICOM/IM0001', full.subarray(0, full.length - 1), 'application/octet-stream'), tools))
      .rejects.toThrow('DICOM/IM0001: the DICOM file is incomplete');
    const image = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(4096)]);
    await expect(shim.read!(item('image.png', image, 'image/png'), tools)).rejects.toThrow('almost only zero bytes');
    expect((await shim.read!(item('DICOM/IM0001', full), tools)).items).toHaveLength(1);
    expect((await shim.read!(item('letter.pdf', Buffer.from('%PDF-1.7\n%%EOF\n'), 'application/pdf'), tools)).items).toHaveLength(1);
  });

  it('still restores a document the person already had', async () => {
    const old = item('old.pdf', Buffer.from('%PDF-1.7\nold'), 'application/pdf');
    const out = await documentShim().read!(old, { options: { phrRestoreDocument: 'previous-document' }, fetch });
    expect(out.items).toHaveLength(1);
  });
});
