/** PDF, DICOM and image uploads kept as documents (yourphr#737). Synthetic fixtures only. */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { documentBundle, readDicomSummary, sniffDocument } from '../documents.js';
import { syntheticDicom, syntheticGif, syntheticJpeg, syntheticPdf, syntheticPng, syntheticWebp } from './document-fixtures.js';

describe('sniffDocument — by content, never by name', () => {
  it('recognises each accepted kind from its signature', () => {
    expect(sniffDocument(syntheticPdf())?.contentType).toBe('application/pdf');
    expect(sniffDocument(syntheticDicom())?.contentType).toBe('application/dicom');
    expect(sniffDocument(syntheticPng())?.contentType).toBe('image/png');
    expect(sniffDocument(syntheticJpeg())?.contentType).toBe('image/jpeg');
    expect(sniffDocument(syntheticGif())?.contentType).toBe('image/gif');
    expect(sniffDocument(syntheticWebp())?.contentType).toBe('image/webp');
  });

  it('a PDF behind a BOM or a little whitespace is still a PDF', () => {
    expect(sniffDocument(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('\r\n'), syntheticPdf()]))?.contentType).toBe('application/pdf');
  });

  it('claims nothing else — SVG, HTML naming %PDF-, FHIR JSON, C-CDA, text, an empty or all-zero file, a truncated signature', () => {
    for (const bytes of [
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
      Buffer.from('<html><body>%PDF-1.7</body></html>'),
      Buffer.from('{"resourceType":"Bundle"}'),
      Buffer.from('<?xml version="1.0"?><ClinicalDocument/>'),
      Buffer.from('just some text'),
      Buffer.alloc(0),
      Buffer.alloc(4096),
      Buffer.from([0x89, 0x50, 0x4e]),
      Buffer.from('RIFF\u0000\u0000\u0000\u0000WAVE', 'latin1'),
      Buffer.from('GIF87b', 'latin1'),
    ]) {
      expect(sniffDocument(bytes)).toBeUndefined();
    }
  });
});

describe('readDicomSummary — study-level fields only', () => {
  const expected = { studyDate: '2020-01-02', modality: 'MR', studyDescription: 'SYNTHETIC KNEE STUDY', seriesDescription: 'SAG T1', bodyPart: 'KNEE', studyInstanceUid: '1.2.826.0.1.3680043.99999.1' };

  it('reads explicit VR little endian', () => {
    expect(readDicomSummary(syntheticDicom())).toEqual(expected);
  });

  it('reads implicit VR little endian', () => {
    expect(readDicomSummary(syntheticDicom({ implicitVr: true }))).toEqual(expected);
  });

  it('steps over an undefined-length sequence, explicit and implicit', () => {
    expect(readDicomSummary(syntheticDicom({ withSequence: true }))).toEqual(expected);
    expect(readDicomSummary(syntheticDicom({ implicitVr: true, withSequence: true }))).toEqual(expected);
  });

  it('never reads the patient name', () => {
    expect(JSON.stringify(readDicomSummary(syntheticDicom()))).not.toContain('Doe');
  });

  it('a transfer syntax it does not walk (big endian, deflated), or not DICOM at all, yields nothing — never an error', () => {
    expect(readDicomSummary(syntheticDicom({ transferSyntax: '1.2.840.10008.1.2.2' }))).toEqual({});
    expect(readDicomSummary(syntheticDicom({ transferSyntax: '1.2.840.10008.1.2.1.99' }))).toEqual({});
    expect(readDicomSummary(syntheticPdf())).toEqual({});
  });

  it('a truncated header yields what was read so far', () => {
    const whole = syntheticDicom();
    for (const cut of [132, 140, 200, whole.length - 20]) {
      expect(() => readDicomSummary(whole.subarray(0, cut))).not.toThrow();
    }
    expect(readDicomSummary(whole.subarray(0, whole.length - 20))).toMatchObject({ modality: 'MR' });
  });

  it('a hostile length does not loop or overrun', () => {
    const bytes = syntheticDicom();
    // Corrupt the first data element's length to something huge.
    const at = bytes.indexOf(Buffer.from([0x08, 0x00, 0x20, 0x00]), 132);
    bytes.writeUInt16LE(0xfff0, at + 6);
    expect(() => readDicomSummary(bytes)).not.toThrow();
  });
});

describe('documentBundle — a Binary and a DocumentReference pointing at it', () => {
  const read = (b: Buffer) => JSON.parse(b.toString('utf8')) as { resourceType: string; entry: { resource: Record<string, unknown> }[] };

  it('keeps the bytes whole and points the DocumentReference at them', () => {
    const pdf = syntheticPdf();
    const bundle = read(documentBundle(pdf, 'Discharge summary.pdf'));
    const [binary, doc] = bundle.entry.map((e) => e.resource) as [Record<string, unknown>, Record<string, unknown>];
    expect(bundle.resourceType).toBe('Bundle');
    expect(binary).toMatchObject({ resourceType: 'Binary', contentType: 'application/pdf' });
    expect(Buffer.from(String(binary['data']), 'base64').equals(pdf)).toBe(true);
    expect(doc).toMatchObject({
      resourceType: 'DocumentReference', id: String(binary['id']).replace('upload-', 'upload-doc-'), status: 'current', type: { text: 'PDF document' },
      content: [{ attachment: { contentType: 'application/pdf', url: `Binary/${String(binary['id'])}`, title: 'Discharge summary.pdf', size: pdf.length, hash: createHash('sha1').update(pdf).digest('base64') } }],
    });
  });

  it('ids come from the content: the same file is the same record, another file another', () => {
    const id = (b: Buffer, name: string) => read(documentBundle(b, name)).entry[0]!.resource['id'];
    expect(id(syntheticPdf(), 'a.pdf')).toBe(id(syntheticPdf(), 'renamed.pdf'));
    expect(id(syntheticPdf(), 'a.pdf')).not.toBe(id(syntheticPng(), 'a.pdf'));
    expect(String(id(syntheticPdf(), 'a.pdf'))).toMatch(/^upload-[0-9a-f]{40}$/);
  });

  it('a DICOM document carries its study date, description and study UID', () => {
    const doc = read(documentBundle(syntheticDicom(), 'IM0001')).entry[1]!.resource;
    expect(doc).toMatchObject({
      type: { text: 'Imaging (DICOM)' },
      description: 'MR — KNEE — SYNTHETIC KNEE STUDY — SAG T1',
      identifier: [{ system: 'urn:dicom:uid', value: 'urn:oid:1.2.826.0.1.3680043.99999.1' }],
      context: { period: { start: '2020-01-02' } },
    });
    expect(JSON.stringify(doc)).not.toContain('Doe');
  });

  it('a file with no name gets a generic title; one that is not a document is refused', () => {
    expect(read(documentBundle(syntheticPng(), '')).entry[1]!.resource).toMatchObject({ content: [{ attachment: { title: 'Uploaded file.png' } }] });
    expect(() => documentBundle(Buffer.from('{}'), 'x.pdf')).toThrow();
  });
});
