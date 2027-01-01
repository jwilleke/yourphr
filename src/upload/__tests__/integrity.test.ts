import { describe, expect, it } from 'vitest';
import { archiveFileProblem } from '../integrity.js';
import { syntheticDicom, syntheticPdf, syntheticPng } from './document-fixtures.js';
import { buildZip } from './zip-fixture.js';

describe('archive file integrity (yourphr#1300)', () => {
  it('flags empty, zero-filled and almost zero-filled files', () => {
    const almost = Buffer.alloc(4096);
    almost.write('copy', 0);
    expect(archiveFileProblem('DICOM/IM0001', Buffer.alloc(4096))).toBe('the file contains only zero bytes');
    expect(archiveFileProblem('data.bin', almost)).toBe('the file contains almost only zero bytes');
    expect(archiveFileProblem('empty.pdf', Buffer.alloc(0))).toBe('the file is empty');
    expect(archiveFileProblem('empty.ndjson', Buffer.alloc(0))).toBeUndefined();
  });

  it('flags truncated documents and imaging files without a DICOM header', () => {
    const pdf = syntheticPdf();
    expect(archiveFileProblem('letter.pdf', pdf.subarray(0, pdf.length - 10))).toBe('the PDF is incomplete or damaged');
    expect(archiveFileProblem('fake.PDF', Buffer.from('not a pdf'))).toBe('the PDF is incomplete or damaged');
    const nested = buildZip([{ name: 'a.txt', data: 'synthetic' }]);
    expect(archiveFileProblem('nested.zip', nested.subarray(0, nested.length - 5))).toBe('the zip archive is incomplete or damaged');
    const dicom = syntheticDicom();
    expect(archiveFileProblem('DICOM/IM0002', dicom.subarray(0, 132))).toBe('the DICOM file has a truncated header');
    expect(archiveFileProblem('scan.dcm', dicom.subarray(0, dicom.length - 4))).toBe('the DICOM file is incomplete');
    expect(archiveFileProblem('DICOM/IM0003', Buffer.from('not an image'))).toBe('the imaging file has no valid DICOM header');
  });

  it('accepts readable files and unrelated viewer files', () => {
    const dark = syntheticDicom();
    expect(archiveFileProblem('letter.pdf', syntheticPdf())).toBeUndefined();
    expect(archiveFileProblem('nested.zip', buildZip([{ name: 'a.txt', data: 'synthetic' }]))).toBeUndefined();
    expect(archiveFileProblem('empty.zip', buildZip([]))).toBeUndefined();
    expect(archiveFileProblem('DICOM/IM0001', dark)).toBeUndefined();
    expect(archiveFileProblem('DICOM/IM0002', syntheticDicom({ implicitVr: true }))).toBeUndefined();
    expect(archiveFileProblem('DICOM/IM0003', syntheticDicom({ implicitVr: true, withSequence: true }))).toBeUndefined();
    expect(archiveFileProblem('DICOM/IM0004', syntheticDicom({ withSequence: true }))).toBeUndefined();
    expect(archiveFileProblem('images/logo.png', syntheticPng())).toBeUndefined();
    expect(archiveFileProblem('viewer/index.html', Buffer.from('<html>viewer</html>'))).toBeUndefined();
  });
});
