/**
 * PDF, DICOM and image uploads kept as documents (yourphr#737, v2's #255) — the second converter in
 * the slot #735 made, as BaseDocumentConverterProvider's own comment foresaw.
 *
 * Unlike the C-CDA converter it needs nothing running elsewhere: the "conversion" is wrapping the
 * file, unchanged, in a Binary and a DocumentReference (src/upload/documents.ts). The records are
 * stored like every other record — in the instance's encrypted records database, under the
 * uploader's account — so a document is exactly as private, backed up and restorable as the rest of
 * the record, on bare metal, Docker or Kubernetes alike, with no new volume or path to configure.
 *
 * What it adds is a size cap of its own. A document is stored whole inside one record and sent whole
 * to the browser that opens it, so it is held to `yourphr.sources.upload.document-max-bytes`, well
 * under the general upload cap that a whole-record FHIR export needs.
 */
import { ApiError } from '../../framework/ApiContext.js';
import { UploadFormatError } from '../../upload/index.js';
import { documentBundle, sniffDocument } from '../../upload/documents.js';
import { archiveFileProblem, isIncompletePdf } from '../../upload/integrity.js';
import { BaseDocumentConverterProvider, type ConverterStatus } from './BaseDocumentConverterProvider.js';

export const DOCUMENT_FORMAT_ID = 'document';
export const DOCUMENT_MAX_BYTES_KEY = 'yourphr.sources.upload.document-max-bytes';
/** Used when the setting is absent or not positive. */
export const DEFAULT_DOCUMENT_MAX_BYTES = 32 * 1024 * 1024;

export class DocumentFileConverterProvider extends BaseDocumentConverterProvider {
  readonly formatId = DOCUMENT_FORMAT_ID;
  readonly formatName = 'PDF, DICOM or image';

  /** `maxBytes` is read per call, like the C-CDA settings, so a change needs no restart. */
  constructor(private readonly maxBytes: () => number = () => DEFAULT_DOCUMENT_MAX_BYTES) {
    super();
  }

  canHandle(bytes: Buffer): boolean {
    return sniffDocument(bytes) !== undefined;
  }

  status(): ConverterStatus {
    return { enabled: true, ready: true, setup_hint: '' };
  }

  async convert(bytes: Buffer, filename = ''): Promise<Buffer> {
    // Part 10's 128-byte preamble and DICM prefix must be followed by at
    // least an eight-byte File Meta element header. Keep recognition separate
    // so the upload reports a damaged file instead of an unknown format.
    if (bytes.length < 140 && sniffDocument(bytes)?.contentType === 'application/dicom') {
      throw new UploadFormatError('the DICOM file has a truncated header — copy or download it again');
    }
    const configured = this.maxBytes();
    const cap = configured > 0 ? configured : DEFAULT_DOCUMENT_MAX_BYTES;
    if (bytes.length > cap) {
      throw new ApiError(413, `${filename || 'the file'} is larger than this instance keeps as a document (${Math.floor(cap / (1024 * 1024))} MB — ${DOCUMENT_MAX_BYTES_KEY})`, { error_code: 'document_too_large' });
    }
    if (sniffDocument(bytes)?.contentType === 'application/pdf') {
      if (isIncompletePdf(bytes)) {
        throw new UploadFormatError('the PDF is incomplete or damaged — copy or download it again');
      }
    }
    // Type comes from content. A complete PDF may have trailing zero padding; its end marker is checked above.
    if (sniffDocument(bytes)?.contentType !== 'application/pdf') {
      const problem = archiveFileProblem('', bytes);
      if (problem) throw new UploadFormatError(problem + ' — copy or download it again');
    }
    return documentBundle(bytes, filename);
  }
}
