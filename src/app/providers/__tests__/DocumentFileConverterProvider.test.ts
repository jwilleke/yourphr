/** The document converter (yourphr#737): claims by content, caps by size, needs no service. */
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../../framework/ApiContext.js';
import { DEFAULT_DOCUMENT_MAX_BYTES, DOCUMENT_FORMAT_ID, DocumentFileConverterProvider } from '../DocumentFileConverterProvider.js';
import { syntheticDicom, syntheticPdf } from '../../../upload/__tests__/document-fixtures.js';

describe('DocumentFileConverterProvider', () => {
  it('claims a PDF or DICOM file whatever it is called, and not a FHIR file called .pdf', () => {
    const c = new DocumentFileConverterProvider();
    expect(c.formatId).toBe(DOCUMENT_FORMAT_ID);
    expect(c.canHandle(syntheticPdf())).toBe(true);
    expect(c.canHandle(syntheticDicom())).toBe(true);
    expect(c.canHandle(Buffer.from('{"resourceType":"Bundle"}'))).toBe(false);
  });

  it('is always ready — nothing runs elsewhere', () => {
    expect(new DocumentFileConverterProvider().status()).toEqual({ enabled: true, ready: true, setup_hint: '' });
  });

  it('wraps the file in a Bundle, titled with the upload name', async () => {
    const out = JSON.parse((await new DocumentFileConverterProvider().convert(syntheticPdf(), 'letter.pdf')).toString('utf8'));
    expect(out.entry.map((e: { resource: { resourceType: string } }) => e.resource.resourceType)).toEqual(['Binary', 'DocumentReference']);
    expect(out.entry[1].resource.content[0].attachment.title).toBe('letter.pdf');
  });

  it('refuses a truncated PDF, including a linearized PDF cut before its final end marker', async () => {
    const converter = new DocumentFileConverterProvider();
    const complete = syntheticPdf();
    const cut = complete.subarray(0, complete.lastIndexOf('%%EOF'));
    const linearizedCut = Buffer.concat([complete, Buffer.from('2 0 obj << /Type /Page >>\nstream\npartial')]);
    for (const bytes of [Buffer.from('%PDF-1.7'), cut, linearizedCut]) {
      expect(converter.canHandle(bytes)).toBe(true);
      await expect(converter.convert(bytes, 'letter.pdf')).rejects.toThrow('the PDF is incomplete or damaged — copy or download it again');
    }
  });

  it('keeps complete linearized, incrementally updated and padded PDFs unchanged', async () => {
    const converter = new DocumentFileConverterProvider();
    for (const bytes of [
      Buffer.concat([syntheticPdf(), Buffer.from('2 0 obj << /Type /Page >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n')]),
      Buffer.concat([syntheticPdf(), Buffer.from('\r\n  ')]),
      Buffer.concat([syntheticPdf(), Buffer.alloc(2048)]),
    ]) {
      const bundle = JSON.parse((await converter.convert(bytes, 'letter.pdf')).toString('utf8'));
      expect(Buffer.from(bundle.entry[0].resource.data, 'base64')).toEqual(bytes);
    }
  });

  it('keeps DICOM recognition and accepts complete synthetic headers across transfer syntaxes', async () => {
    const converter = new DocumentFileConverterProvider();
    const prefix = Buffer.concat([Buffer.alloc(128), Buffer.from('DICM')]);
    expect(converter.canHandle(prefix)).toBe(true);
    for (const bytes of [
      syntheticDicom(),
      syntheticDicom({ implicitVr: true }),
      (() => {
        const file = syntheticDicom({ transferSyntax: '1.2.840.10008.1.2.2' });
        const dataset = file.indexOf(Buffer.from([0x08, 0x00, 0x20, 0x00]));
        const element = Buffer.from([0x00, 0x08, 0x00, 0x60, 0x43, 0x53, 0x00, 0x02, 0x4d, 0x52]);
        return Buffer.concat([file.subarray(0, dataset), element]);
      })(),
      syntheticDicom({ transferSyntax: '1.2.840.10008.1.2.1.99' }),
    ]) {
      expect(converter.canHandle(bytes)).toBe(true);
      const bundle = JSON.parse((await converter.convert(bytes, 'scan.dcm')).toString('utf8'));
      expect(bundle.entry[0].resource.contentType).toBe('application/dicom');
      expect(Buffer.from(bundle.entry[0].resource.data, 'base64')).toEqual(bytes);
    }
  });

  it('refuses a document over its cap with a 413 that names the setting; an unset cap falls back to the default', async () => {
    const small = new DocumentFileConverterProvider(() => 10);
    const err = await small.convert(syntheticPdf(), 'big.pdf').catch((e: ApiError) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(413);
    expect((err as ApiError).message).toContain('yourphr.sources.upload.document-max-bytes');
    await expect(new DocumentFileConverterProvider(() => Number.NaN).convert(syntheticPdf())).resolves.toBeInstanceOf(Buffer);
    expect(DEFAULT_DOCUMENT_MAX_BYTES).toBe(32 * 1024 * 1024);
  });
});
