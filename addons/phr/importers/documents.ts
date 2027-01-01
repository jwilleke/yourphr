/**
 * `phr.document`: a PDF, an image or a DICOM file, kept as a document
 * (yourphr#1132, the add-on's half of yourphr#737 / #1126).
 *
 * phr does not decide what a file is, and does not store its bytes. ngdpbase
 * already does both, and this shim leans on them:
 *
 *   - The TYPE is core's: the engine types every upload and every file from
 *     a zip by its bytes (`resolveUploadMime`, which asks `sniffMime`) and
 *     hands that verdict over as `item.mediaType`. A claimed type the bytes
 *     do not bear out arrives as `application/octet-stream`, so a renamed
 *     file, an SVG or an HTML page is never taken for a PDF or an image here.
 *     phr keeps no PDF or image signature table of its own.
 *   - The BYTES are kept once, in the user's own encrypted PHR vault, through
 *     core's AttachmentManager (the receiver's `keepOriginal`): addressed by
 *     their SHA-256 (the same bytes are the same vault file), and refused over
 *     `ngdpbase.attachment.maxsize`.
 *   - phr adds only the FHIR side: a DocumentReference whose attachment points
 *     at the vault file ({@link documentReference}), with an id from the file's
 *     SHA-256 so the same file imported again is the same record.
 *
 * DICOM is the one local check: `sniffMime` does not know it yet. A Part 10
 * file (128-byte preamble, then `DICM`) is recognised here until
 * jwilleke/ngdpbase#2726 lands, and then this branch goes too. Reading a
 * study's header (date, modality) is that issue's, and yourphr#942's.
 *
 * Pure: no database, no network, no logging. Never echoes a file's content.
 */
import { createHash } from 'node:crypto';
import type { IceItem, IceShim, KeptOriginal } from '@jwilleke/ngdpbase-types';
import { PHR_RECEIVER } from './shims.js';
import { dicomProblem, isIncompletePdf, zeroFilledProblem } from './integrity.js';
import { isCdViewerJunk, isDicomDir, dicomFilename, normalizeDicomFilename, type NamedFile } from './dicomCd.js';
export { isCdViewerJunk, isDicomDir, dicomFilename, normalizeDicomFilename };
export type { NamedFile, ArchiveView } from './dicomCd.js';

/** The kind of item the document shim produces: one kept file, described. */
export const PHR_DOCUMENT_KIND = 'phr.document';

export interface DocumentKind {
  /** The type stored and served: core's verdict, or `application/dicom`. */
  contentType: string;
  /** What the person is told this is. */
  label: string;
}

/** The types core's `sniffMime` recognises that phr keeps as documents, and what each is called. */
const BY_CORE_TYPE: Readonly<Record<string, string>> = {
  'application/pdf': 'PDF document',
  'image/png': 'Image',
  'image/jpeg': 'Image',
  'image/gif': 'Image',
  'image/webp': 'Image'
};

export const DICOM_TYPE = 'application/dicom';
const DICOM: DocumentKind = { contentType: DICOM_TYPE, label: 'Imaging (DICOM)' };

/** Every type phr keeps as a document: the vault's keep allowance must name them (ngdpbase#2061). */
export const DOCUMENT_TYPES: readonly string[] = [...Object.keys(BY_CORE_TYPE), DICOM_TYPE];

/**
 * A DICOM Part 10 file: a 128-byte preamble, then `DICM`. The only signature
 * phr checks itself, until ngdpbase#2726 teaches `sniffMime` DICOM.
 */
export function isDicom(bytes: Buffer | undefined): boolean {
  return !!bytes && bytes.length >= 132 && bytes.toString('latin1', 128, 132) === 'DICM';
}

/**
 * What this file is, as a document, or undefined when phr does not keep it as
 * one. PDF and images: core's type (`item.mediaType`) alone, never the name or
 * phr's own look at the bytes. DICOM: the local signature check.
 */
export function documentKind(item: Pick<IceItem, 'mediaType' | 'bytes'> & { name?: string }): DocumentKind | undefined {
  // Imaging-CD viewer junk and the DICOMDIR index are not documents (./dicomCd.ts).
  // OS noise never gets here: the engine drops it first (ngdpbase.import.engine.noise).
  if (item.name && (isCdViewerJunk(item.name) || isDicomDir(item.name))) return undefined;
  const type = (item.mediaType ?? '').toLowerCase().split(';')[0].trim();
  const label = BY_CORE_TYPE[type];
  if (label) return { contentType: type, label };
  if (isDicom(item.bytes)) return DICOM;
  return undefined;
}

/** What a `phr.document` item carries in `data`. Never the bytes: they are kept in the vault. */
export interface PhrDocumentData {
  contentType: string;
  label: string;
  size: number;
  /** FHIR's Attachment.hash: the SHA-1 of the bytes, base64. */
  sha1: string;
  /** Set only by phr's own restore request: the deleted document the user chose to restore. */
  restoreDocument?: string;
}

/** `phr.document`: PDF, PNG, JPEG, GIF, WebP and DICOM files, kept as documents. */
export function documentShim(): IceShim {
  return {
    name: 'document',
    label: 'Documents and images (PDF, PNG, JPEG, GIF, WebP, DICOM)',
    direction: 'in',
    accepts: {
      // A claim only: canRead (core's type, or the DICOM signature) decides.
      // DICOM files often have no extension; canRead alone finds those.
      extensions: ['.pdf', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.dcm', '.dicom'],
      mediaTypes: [...DOCUMENT_TYPES],
      canRead: (input) => documentKind(input) !== undefined
    },
    produces: PHR_DOCUMENT_KIND,
    receivers: [PHR_RECEIVER],
    duplicates: 'file',
    read: async (input, tools) => {
      const kind = documentKind(input);
      if (!kind) throw new Error('not a PDF, image or DICOM file');
      const bytes = input.bytes ?? Buffer.alloc(0);
      const restore = tools?.options?.phrRestoreDocument;
      // Restoring gives the person back a document they already had, unchanged.
      if (!(typeof restore === 'string' && restore)) {
        let problem: string | undefined;
        if (kind.contentType === DICOM_TYPE) problem = dicomProblem(bytes);
        else if (kind.contentType === 'application/pdf') {
          // As for a direct upload, a complete PDF may have trailing zero padding.
          problem = isIncompletePdf(bytes) ? 'the PDF is incomplete or damaged' : undefined;
        } else problem = zeroFilledProblem(bytes, kind.contentType);
        if (problem) {
          const name = input.name.replace(/[\u0000-\u001f\u007f]/g, '');
          throw new Error(name + ': ' + problem + '. Copy or download it again, then import it again.');
        }
      }
      const data: PhrDocumentData = {
        contentType: kind.contentType,
        label: kind.label,
        size: bytes.length,
        sha1: createHash('sha1').update(bytes).digest('base64')
      };
      if (typeof restore === 'string' && restore) data.restoreDocument = restore;
      // The archive view travels with the item, so the receiver can tell slices
      // with the same basename in different folders apart (./dicomCd.ts).
      return { items: [{ kind: PHR_DOCUMENT_KIND, name: input.name, mediaType: kind.contentType, data, ...(input.archive ? { archive: input.archive } : {}) }] };
    }
  };
}

/**
 * The DocumentReference for a document kept in the vault: its attachment is
 * the vault file (`/attachments/<id>`, core's address for a store's file),
 * never a second copy of the bytes in phr's database. The id comes from the
 * file's SHA-256, so importing the same file again is the same record, and
 * the SHA-256 is kept as an identifier.
 */
export function documentReference(data: PhrDocumentData, original: KeptOriginal, file: string | NamedFile): Record<string, unknown> {
  const named: NamedFile = typeof file === 'string' ? { name: file } : file;
  const title = data.contentType === DICOM_TYPE ? dicomFilename(named) : (named.name.split('/').pop()?.trim() || 'Uploaded file');
  return {
    resourceType: 'DocumentReference',
    id: `upload-doc-${original.sha256.slice(0, 40)}`,
    status: 'current',
    identifier: [{ system: 'urn:ietf:rfc:6920', value: `ni:///sha-256;${Buffer.from(original.sha256, 'hex').toString('base64url')}` }],
    type: { text: data.label },
    content: [{
      attachment: {
        contentType: data.contentType,
        url: `/attachments/${encodeURIComponent(original.ref)}`,
        title,
        size: data.size,
        hash: data.sha1
      }
    }]
  };
}
