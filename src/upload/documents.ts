/**
 * A PDF, DICOM file or image, kept as a document (yourphr#737, restoring v2's #255).
 *
 * Go's `maybeWrapBinary` stored such a file as a `Binary` and a `DocumentReference` pointing at it,
 * attributed to an upload source: kept, viewable and downloadable, never interpreted. This is the
 * same shape, so the record pages' existing DocumentReference -> Binary viewer (PDF, image, DICOM)
 * and its Download button work on it unchanged, and the shape carries over to ngdpbase's
 * attachment handling at the cutover (yourphr#958) as a plain DocumentReference + Binary.
 *
 * Pure: bytes in, resources out.
 *
 *   - The type is decided by the file's CONTENT (its magic bytes), never by its name or the browser's
 *     MIME type. A file whose bytes are none of the accepted kinds is not claimed here at all, so an
 *     SVG, an HTML page or a renamed executable reaches the FHIR reader and is refused there.
 *   - Ids come from the file's SHA-256, so uploading the same file twice is "already there", not a
 *     duplicate — the folder re-import of yourphr#939 depends on that.
 *   - DICOM: a few study-level header fields are read (date, modality, body part, descriptions and
 *     the study UID) — cheap, and enough for the document's label. Patient-identifying tags are
 *     never read. Listing studies (yourphr#942) and viewing them (yourphr#1067) are separate work.
 */
import { createHash } from 'node:crypto';
import { binaryResource, normalizeContentType, sha1Base64 } from '../sync/binary.js';

export interface DocumentKind {
  /** The MIME type stored on the Binary — what the viewer switches on. */
  contentType: string;
  /** What the person is told this is. */
  label: string;
  /** The usual extension, for a download name when the upload had none. */
  extension: string;
}

const PDF: DocumentKind = { contentType: 'application/pdf', label: 'PDF document', extension: 'pdf' };
const DICOM: DocumentKind = { contentType: 'application/dicom', label: 'Imaging (DICOM)', extension: 'dcm' };
const PNG: DocumentKind = { contentType: 'image/png', label: 'Image', extension: 'png' };
const JPEG: DocumentKind = { contentType: 'image/jpeg', label: 'Image', extension: 'jpg' };
const GIF: DocumentKind = { contentType: 'image/gif', label: 'Image', extension: 'gif' };
const WEBP: DocumentKind = { contentType: 'image/webp', label: 'Image', extension: 'webp' };

/** The kinds accepted, for the Sources page's wording and the docs. */
export const DOCUMENT_KINDS: readonly DocumentKind[] = [PDF, DICOM, PNG, JPEG, GIF, WEBP];

const startsWith = (bytes: Buffer, at: number, sig: number[]): boolean =>
  bytes.length >= at + sig.length && sig.every((b, i) => bytes[at + i] === b);

/**
 * What these bytes are, by their signature, or undefined when they are none of the accepted kinds.
 * Cheap: it runs on every upload. Deliberately NOT an SVG: an SVG is XML that can carry script.
 */
export function sniffDocument(bytes: Buffer): DocumentKind | undefined {
  // %PDF- at the start, after at most a BOM or a little whitespace (some scanners write one). Not
  // "anywhere in the first 1024 bytes" as readers allow: an HTML page that mentions %PDF- is not one.
  let lead = 0;
  if (startsWith(bytes, 0, [0xef, 0xbb, 0xbf])) lead = 3;
  while (lead < 16 && (bytes[lead] === 0x20 || bytes[lead] === 0x09 || bytes[lead] === 0x0a || bytes[lead] === 0x0d)) lead++;
  if (startsWith(bytes, lead, [0x25, 0x50, 0x44, 0x46, 0x2d])) return PDF;
  // DICOM Part 10: a 128-byte preamble, then "DICM".
  if (startsWith(bytes, 128, [0x44, 0x49, 0x43, 0x4d])) return DICOM;
  if (startsWith(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return PNG;
  if (startsWith(bytes, 0, [0xff, 0xd8, 0xff])) return JPEG;
  if (startsWith(bytes, 0, [0x47, 0x49, 0x46, 0x38]) && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return GIF;
  if (startsWith(bytes, 0, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, 8, [0x57, 0x45, 0x42, 0x50])) return WEBP;
  return undefined;
}

// --- DICOM header, study-level fields only --------------------------------------------------------

export interface DicomSummary {
  studyDate?: string; // YYYY-MM-DD
  modality?: string;
  bodyPart?: string;
  studyDescription?: string;
  seriesDescription?: string;
  studyInstanceUid?: string;
}

/** (group << 16 | element) of the only tags read. Nothing that names or identifies the patient. */
const WANTED: Record<number, keyof DicomSummary> = {
  0x00080020: 'studyDate',
  0x00080060: 'modality',
  0x00081030: 'studyDescription',
  0x0008103e: 'seriesDescription',
  0x00180015: 'bodyPart',
  0x0020000d: 'studyInstanceUid',
};
/** Past every wanted tag: stop reading here, long before the pixel data. */
const LAST_WANTED_GROUP = 0x0020;
const LONG_VRS = new Set(['OB', 'OD', 'OF', 'OL', 'OV', 'OW', 'SQ', 'SV', 'UC', 'UN', 'UR', 'UT', 'UV']);
const UNDEFINED = 0xffffffff;
const IMPLICIT_LE = '1.2.840.10008.1.2';
const MAX_ELEMENTS = 10_000;

class DicomReader {
  at: number;
  steps = 0;
  constructor(readonly bytes: Buffer, start: number, public implicit: boolean) { this.at = start; }

  /** One element's header, or undefined at the end of the buffer or on a malformed length. */
  next(): { tag: number; vr: string; length: number; valueAt: number } | undefined {
    if (++this.steps > MAX_ELEMENTS) return undefined;
    const b = this.bytes;
    if (this.at + 8 > b.length) return undefined;
    const group = b.readUInt16LE(this.at);
    const element = b.readUInt16LE(this.at + 2);
    const tag = ((group << 16) | element) >>> 0;
    // Item and delimiter tags (FFFE,xxxx) never carry a VR.
    if (group === 0xfffe || this.implicit) {
      const length = b.readUInt32LE(this.at + 4);
      const valueAt = this.at + 8;
      return { tag, vr: '', length, valueAt };
    }
    const vr = b.toString('latin1', this.at + 4, this.at + 6);
    if (LONG_VRS.has(vr)) {
      if (this.at + 12 > b.length) return undefined;
      return { tag, vr, length: b.readUInt32LE(this.at + 8), valueAt: this.at + 12 };
    }
    return { tag, vr, length: b.readUInt16LE(this.at + 6), valueAt: this.at + 8 };
  }

  /** Step over a sequence of undefined length: items until the sequence delimiter (FFFE,E0DD). */
  skipUndefinedSequence(): boolean {
    for (;;) {
      const item = this.next();
      if (!item) return false;
      this.at = item.valueAt;
      if (item.tag === 0xfffee0dd) return true; // sequence delimitation
      if (item.tag !== 0xfffee000) return false; // not an item: malformed
      if (item.length !== UNDEFINED) {
        this.at += item.length;
        continue;
      }
      // An item of undefined length: its elements, until the item delimiter (FFFE,E00D).
      for (;;) {
        const el = this.next();
        if (!el) return false;
        this.at = el.valueAt;
        if (el.tag === 0xfffee00d) break;
        if (el.length === UNDEFINED) {
          if (!this.skipUndefinedSequence()) return false;
        } else {
          this.at += el.length;
        }
      }
    }
  }
}

const dicomString = (bytes: Buffer, at: number, length: number): string =>
  bytes.toString('latin1', at, Math.min(at + length, bytes.length)).replace(/[\u0000\s]+$/, '').trim().slice(0, 200);

/**
 * The study-level fields of a DICOM Part 10 file. Best effort: a header this cannot walk (big-endian
 * or deflated transfer syntax, a malformed length) yields what was read so far, never an error — the
 * file is still kept whole.
 */
export function readDicomSummary(bytes: Buffer): DicomSummary {
  const out: DicomSummary = {};
  if (sniffDocument(bytes) !== DICOM) return out;
  // File meta (group 0002) is always explicit VR little endian; it names the transfer syntax.
  const meta = new DicomReader(bytes, 132, false);
  let transferSyntax = '';
  for (;;) {
    const el = meta.next();
    if (!el || el.tag >>> 16 !== 0x0002) break;
    if (el.tag === 0x00020010) transferSyntax = dicomString(bytes, el.valueAt, el.length);
    meta.at = el.valueAt + el.length;
  }
  if (transferSyntax === '1.2.840.10008.1.2.2' || transferSyntax === '1.2.840.10008.1.2.1.99') return out; // big-endian, deflated
  const data = new DicomReader(bytes, meta.at, transferSyntax === IMPLICIT_LE);
  for (;;) {
    const el = data.next();
    if (!el || el.tag >>> 16 > LAST_WANTED_GROUP) break;
    data.at = el.valueAt;
    if (el.length === UNDEFINED) {
      if (!data.skipUndefinedSequence()) break;
      continue;
    }
    const field = WANTED[el.tag];
    if (field) {
      const value = dicomString(bytes, el.valueAt, el.length);
      if (value !== '') out[field] = value;
    }
    data.at += el.length;
  }
  if (out.studyDate) {
    const m = /^(\d{4})(\d{2})(\d{2})$/.exec(out.studyDate);
    if (m) out.studyDate = `${m[1]}-${m[2]}-${m[3]}`;
    else delete out.studyDate;
  }
  if (out.studyInstanceUid && !/^[0-9.]{1,64}$/.test(out.studyInstanceUid)) delete out.studyInstanceUid;
  return out;
}

// --- the resources ----------------------------------------------------------------------------

/** What the DocumentReference says about a DICOM file, in words. */
function dicomDescription(s: DicomSummary): string {
  return [s.modality, s.bodyPart, s.studyDescription, s.seriesDescription].filter((v): v is string => !!v).join(' — ');
}

/**
 * The FHIR Bundle (as JSON bytes) holding the file as a Binary and a DocumentReference pointing at
 * it. `filename` is shown as the document's title and is never used as a path. Throws when the bytes
 * are not an accepted kind — callers ask sniffDocument first.
 */
export function documentBundle(bytes: Buffer, filename: string): Buffer {
  const kind = sniffDocument(bytes);
  if (!kind) throw new Error('not a PDF, DICOM file or image');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  // Two ids, not one shared by both: the detail route (and the viewer that fetches the Binary
  // through it) looks a record up by id alone, so a shared id could answer with the wrong one.
  const fingerprint = sha256.slice(0, 40);
  const id = `upload-${fingerprint}`;
  const documentId = `upload-doc-${fingerprint}`;
  const title = filename.trim() !== '' ? filename : `Uploaded file.${kind.extension}`;
  const dicom = kind === DICOM ? readDicomSummary(bytes) : {};
  const description = kind === DICOM ? dicomDescription(dicom) : '';

  // The Binary is built by the same helper the sync's document pass uses (yourphr#776), so an uploaded
  // file and a fetched one are the same stored shape — and get the same treatment in history (a summary, not a second copy).
  const contentType = normalizeContentType(kind.contentType);
  const binary = binaryResource({ id, contentType, bytes });
  const documentReference: Record<string, unknown> = {
    resourceType: 'DocumentReference',
    id: documentId,
    status: 'current',
    type: { text: kind.label },
    ...(description !== '' ? { description } : {}),
    ...(dicom.studyInstanceUid ? { identifier: [{ system: 'urn:dicom:uid', value: `urn:oid:${dicom.studyInstanceUid}` }] } : {}),
    content: [{
      attachment: {
        contentType,
        url: `Binary/${id}`,
        title,
        size: bytes.length,
        // FHIR's Attachment.hash is the SHA-1 of the data, base64.
        hash: sha1Base64(bytes),
      },
    }],
    ...(dicom.studyDate ? { context: { period: { start: dicom.studyDate } } } : {}),
  };
  return Buffer.from(JSON.stringify({ resourceType: 'Bundle', type: 'collection', entry: [{ resource: binary }, { resource: documentReference }] }), 'utf8');
}
