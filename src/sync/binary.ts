/**
 * The stored shape of a document's bytes (yourphr#776, shared with yourphr#737): a FHIR `Binary`.
 *
 * Two things put a document into the record — a sync following a `DocumentReference`'s attachment
 * to its `Binary` (yourphr#776), and a patient uploading a PDF, DICOM file or image (yourphr#737) —
 * and both must leave exactly the same thing behind, written through the same door
 * (`storeEntries` / `RecordsWriter.upsert`), so that the Angular app opens either one the same way:
 * `DocumentReference.content[].attachment.url` is `Binary/<id>`, and the bytes are the `data` of the
 * stored `Binary` with that id (see `FastenApiService.getBinaryModel`).
 *
 * This file is only the shape. It holds no storage and makes no request, so an upload can import it
 * as freely as the source client can.
 */
import { createHash } from 'node:crypto';
import type { Binary } from '@medplum/fhirtypes';

/** FHIR `Attachment.hash`: the base64 of the SHA-1 of the attachment's bytes. */
export function sha1Base64(bytes: Buffer): string {
  return createHash('sha1').update(bytes).digest('base64');
}

/** The bytes a stored `Binary` carries; empty when it carries none (a Binary with only a securityContext). */
export function bytesOf(binary: Pick<Binary, 'data'>): Buffer {
  return Buffer.from(binary.data ?? '', 'base64');
}

/**
 * A `Binary` for raw bytes: `contentType` and base64 `data`, nothing else. A provider's own Binary
 * (one it answered as FHIR JSON) is kept as it came; this is for bytes that arrived without a FHIR
 * wrapper — a server answering a Binary read with the native file, or an upload.
 */
export function binaryResource(input: { id: string; contentType: string; bytes: Buffer }): Binary {
  return { resourceType: 'Binary', id: input.id, contentType: input.contentType, data: input.bytes.toString('base64') };
}

/**
 * A Content-Type header reduced to what `Binary.contentType` should say: the media type and its
 * parameters, trimmed, with the type itself lower-cased. '' for a value that is not a media type.
 */
export function normalizeContentType(value: string | undefined): string {
  const trimmed = (value ?? '').trim();
  const [type = '', ...params] = trimmed.split(';').map((p) => p.trim()).filter((p) => p !== '');
  if (!/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/.test(type)) return '';
  return [type.toLowerCase(), ...params].join('; ');
}
