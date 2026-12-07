/**
 * The documents a provider's records point at (yourphr#776): finding an attachment, resolving it to
 * a `Binary` on the provider's own server, and fetching it with the source's token.
 *
 * A `DocumentReference` or `DiagnosticReport` is metadata. Its bytes are `content[].attachment` /
 * `presentedForm[]`, and FHIR gives an attachment two ways to carry them (R4 `Attachment`):
 *
 *   - `data`: the bytes, base64, inline. Nothing to fetch — the record already holds them.
 *   - `url`: where to GET them. Almost always `Binary/<id>` on the provider's FHIR server. This is
 *     what Cerner (2,143 of 2,149 DocumentReferences in yourphr#342's scan) and Epic send.
 *
 * `contentType`, `size` and `hash` ride beside either and describe the bytes: they are used here to
 * refuse what would not fit, to name what came back, and to refuse what does not match.
 *
 * Same rules as everything in `src/sources`: this yields a resource and never stores it, and every
 * request goes through the caller's guarded capability. What is specific to documents is that the
 * attachment URL is PROVIDER-SUPPLIED and this client follows it while holding the access token, so
 * a URL is followed only when it names a `Binary` on the origin the sync already talks to — the
 * same check `nextPageUrl` makes for a bundle's next link, for the same reason.
 */
import type { Binary, Resource } from '@medplum/fhirtypes';
import { OutboundHttp, type EgressPolicy, type Transport } from '../http/index.js';
import { binaryResource, bytesOf, normalizeContentType, sha1Base64 } from '../sync/binary.js';
import { isTransient } from './fetch.js';

/** One attachment worth fetching, found on a stored record. */
export interface AttachmentRef {
  /** The record that carries it, as "Type/id" — what a status row and a log line name. */
  owner: string;
  /** The attachment's `url`, verbatim. */
  url: string;
  /** The id the stored `Binary` is kept under: what the app derives from `url` to find it. */
  binaryId: string;
  contentType?: string;
  /** Attachment.size — bytes of the content, as the provider states them. */
  size?: number;
  /** Attachment.hash — base64 SHA-1 of the content, as the provider states it. */
  hash?: string;
}

/** An attachment this client will not follow, and why. Counted and named, never silently dropped. */
export interface SkippedAttachment {
  owner: string;
  reason: string;
}

/** Every resource type whose attachments are followed, and where its `Attachment`s are. */
const ATTACHMENT_PATHS: Record<string, (resource: Resource) => unknown[]> = {
  DocumentReference: (r) => ((r as { content?: { attachment?: unknown }[] }).content ?? []).map((c) => c?.attachment),
  DiagnosticReport: (r) => (r as { presentedForm?: unknown[] }).presentedForm ?? [],
};

export const ATTACHMENT_OWNER_TYPES = Object.keys(ATTACHMENT_PATHS);

/**
 * What a `Binary/<id>` may end in. R4's `id` is letters, digits, `-` and `.`, up to 64 characters;
 * providers are not all that strict (`_` and `=` turn up, and ids run long), and an id that is only
 * ever placed in a URL path and bound as a query parameter gains nothing from being refused. What is
 * refused is anything that could not be one path segment.
 */
const FHIR_ID = /^[A-Za-z0-9\-._=]{1,128}$/;

/**
 * Where an attachment URL points, if it is something to fetch: the absolute URL to GET and the
 * `Binary` id it names. A string is a reason when it is not.
 *
 *   - `Binary/<id>` and `/Binary/<id>` are read relative to the FHIR base, as FHIR resolves a
 *     relative reference.
 *   - An absolute URL is followed only on the SAME origin as the FHIR base, only when its path names
 *     a `Binary`, and only with no query or fragment — the id the app looks the document up by is
 *     the text after `Binary/`, so a URL that carries more could never be found again.
 *   - `urn:uuid:` names another entry of the bundle it arrived in: there is nothing to GET.
 */
export function resolveBinaryUrl(fhirBaseUrl: string, url: string): { url: string; id: string } | string {
  const raw = url.trim();
  if (raw === '') return 'the attachment has no url';
  if (/^urn:/i.test(raw)) return 'the attachment names a bundle-local resource (urn:), not a fetchable URL';
  let base: URL;
  try {
    base = new URL(fhirBaseUrl.endsWith('/') ? fhirBaseUrl : `${fhirBaseUrl}/`);
  } catch {
    return 'the source has no usable FHIR base URL';
  }
  let target: URL;
  try {
    target = new URL(raw.replace(/^\/+(?=Binary\/)/, ''), base);
  } catch {
    return 'the attachment url is not a URL';
  }
  if (target.origin !== base.origin) return `the attachment is on ${target.origin}, not the provider's FHIR server — the access token is not sent there`;
  if (target.search !== '' || target.hash !== '') return 'the attachment url carries a query or fragment, so the stored copy could not be found again';
  const at = target.pathname.lastIndexOf('/Binary/');
  if (at < 0) return 'the attachment is not a Binary resource';
  let id: string;
  try {
    id = decodeURIComponent(target.pathname.slice(at + '/Binary/'.length));
  } catch {
    return 'the attachment names a Binary with no usable id';
  }
  if (!FHIR_ID.test(id)) return 'the attachment names a Binary with no usable id';
  return { url: target.href, id };
}

/**
 * The attachments on one record that need fetching, and those that cannot be. An attachment that
 * already carries `data` is the record's own copy and is left alone, whatever its `url` says.
 */
export function attachmentRefs(resource: Resource, fhirBaseUrl: string): { refs: AttachmentRef[]; skipped: SkippedAttachment[] } {
  const refs: AttachmentRef[] = [];
  const skipped: SkippedAttachment[] = [];
  const attachments = ATTACHMENT_PATHS[resource.resourceType];
  if (!attachments || !resource.id) return { refs, skipped };
  const owner = `${resource.resourceType}/${resource.id}`;
  for (const raw of attachments(resource)) {
    const a = (raw ?? {}) as { url?: unknown; data?: unknown; contentType?: unknown; size?: unknown; hash?: unknown };
    if (typeof a.data === 'string' && a.data !== '') continue; // inline: the record already holds the bytes
    if (typeof a.url !== 'string' || a.url.trim() === '') continue; // neither: nothing to fetch, nothing to say
    const resolved = resolveBinaryUrl(fhirBaseUrl, a.url);
    if (typeof resolved === 'string') {
      skipped.push({ owner, reason: resolved });
      continue;
    }
    refs.push({
      owner, url: resolved.url, binaryId: resolved.id,
      ...(typeof a.contentType === 'string' && a.contentType !== '' ? { contentType: a.contentType } : {}),
      ...(typeof a.size === 'number' && Number.isFinite(a.size) && a.size >= 0 ? { size: a.size } : {}),
      ...(typeof a.hash === 'string' && a.hash !== '' ? { hash: a.hash } : {}),
    });
  }
  return { refs, skipped };
}

/**
 * Why a document was not fetched — the distinction a retry decision needs:
 *
 *   - `unauthorized`  401: the token itself was refused. Every later request would be too.
 *   - `forbidden`     403: this app was not granted Binary (Cerner answers `insufficient_scope`), or
 *                     the document is not the patient's to read.
 *   - `not-found`     404/410: the provider no longer has it.
 *   - `too-large`     larger than this instance allows. Not a failure of the provider.
 *   - `invalid`       it arrived but is not what was promised: empty, not decodable, or its hash does
 *                     not match what the DocumentReference said.
 *   - `transient`     the provider did not answer, or answered 5xx / 429. Worth asking again soon.
 *   - `refused`       any other answer (400, 406 …): asking the same way again will not change it.
 */
export type AttachmentFailure = 'unauthorized' | 'forbidden' | 'not-found' | 'too-large' | 'invalid' | 'transient' | 'refused';

export class AttachmentFetchError extends Error {
  /** `sizeBytes`: for `too-large`, the size that was refused — or, when only the wire limit was hit, the least it can be. */
  constructor(readonly kind: AttachmentFailure, message: string, readonly status?: number, readonly sizeBytes?: number) {
    super(message);
    this.name = 'AttachmentFetchError';
  }
}

export interface AttachmentFetchOptions {
  accessToken: string;
  /** The largest document, in bytes of content, this instance will keep. */
  maxBytes: number;
  http?: OutboundHttp;
  policy?: EgressPolicy;
  transport?: Transport;
  /** Per-request timeout; documents are bigger than bundle pages. */
  timeoutMs?: number;
}

const RETRY_BACKOFF_MS = 750;
const DOCUMENT_TIMEOUT_MS = 60_000;
/** A Binary as FHIR JSON carries its bytes as base64: 4 bytes of text for 3 of content. */
const BASE64_OVERHEAD = 4 / 3;

function isFhirJson(contentType: string): boolean {
  return /^application\/(fhir\+)?json\b/i.test(contentType);
}

/**
 * Fetches the `Binary` an attachment points at, as a `Binary` resource, verified against what the
 * attachment promised.
 *
 * How it asks. A FHIR server answers `GET Binary/<id>` in one of two ways, by `Accept`: the native
 * file when it matches the document's type, or a `Binary` resource (JSON, base64 `data`) when it
 * asks for FHIR. Epic's guidance is not to ask for FHIR — it generates the CDA fresh and wants the
 * native request — while Cerner answers either. So the first request asks for the attachment's own
 * content type (or anything, when the record named none), and a 406/415 is asked again as FHIR. Both
 * answers are accepted whatever was asked: a body that parses as a `Binary` is the provider's own
 * resource and is kept as sent; anything else is the file, and is wrapped.
 *
 * The provider's resource stays the source of truth: nothing in a `Binary` the provider sent is
 * rewritten except its `id` (to the one the attachment URL names, which is what the app looks it up
 * by — a server that answers under another id would otherwise leave the document unfindable) and a
 * `contentType`, when it sent none.
 */
export async function fetchAttachment(ref: AttachmentRef, options: AttachmentFetchOptions): Promise<Binary> {
  if (ref.size !== undefined && ref.size > options.maxBytes) {
    throw new AttachmentFetchError('too-large', `the provider says it is ${ref.size} bytes; this instance keeps at most ${options.maxBytes}`, undefined, ref.size);
  }
  const http = options.http ?? new OutboundHttp({ policy: options.policy, transport: options.transport });
  // The cap on the wire: the JSON form is a third bigger than the document it holds.
  const wireLimit = Math.ceil(options.maxBytes * BASE64_OVERHEAD) + 64 * 1024;
  const timeoutMs = options.timeoutMs ?? DOCUMENT_TIMEOUT_MS;
  const authorization: Record<string, string> = options.accessToken ? { authorization: `Bearer ${options.accessToken}` } : {};

  const get = async (accept: string) => {
    const request = () => http.get(ref.url, { headers: { ...authorization, accept }, maxBytes: wireLimit, timeoutMs });
    try {
      const first = await request();
      if (first.status < 500 && first.status !== 429) return first;
    } catch (err) {
      if (!isTransient(err) || /exceeded \d+ bytes/.test((err as Error).message)) throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, RETRY_BACKOFF_MS));
    return request();
  };

  const fail = (err: unknown): never => {
    const message = (err as Error)?.message ?? String(err);
    if (err instanceof AttachmentFetchError) throw err;
    if (/exceeded \d+ bytes/.test(message)) throw new AttachmentFetchError('too-large', `the response is larger than this instance keeps (${options.maxBytes} bytes)`, undefined, options.maxBytes + 1);
    throw new AttachmentFetchError(isTransient(err) ? 'transient' : 'refused', message.slice(0, 200));
  };

  let response;
  try {
    response = await get(ref.contentType ? `${ref.contentType}, */*;q=0.1` : '*/*');
    if (response.status === 406 || response.status === 415) response = await get('application/fhir+json');
  } catch (err) {
    return fail(err);
  }

  const { status } = response;
  if (status === 401) throw new AttachmentFetchError('unauthorized', 'HTTP 401: the provider refused the access token', status);
  if (status === 403) throw new AttachmentFetchError('forbidden', `HTTP 403: ${refusalText(response.body)}`, status);
  if (status === 404 || status === 410) throw new AttachmentFetchError('not-found', `HTTP ${status}: the provider no longer has this document`, status);
  if (status >= 500 || status === 429) throw new AttachmentFetchError('transient', `HTTP ${status}`, status);
  if (status !== 200) throw new AttachmentFetchError('refused', `HTTP ${status}: ${refusalText(response.body)}`, status);

  const contentType = normalizeContentType(headerValue(response.headers['content-type']));
  let binary: Binary | undefined;
  if (isFhirJson(contentType) || /^\s*\{/.test(response.body.subarray(0, 64).toString('utf8'))) {
    try {
      const parsed = JSON.parse(response.body.toString('utf8')) as Resource;
      if (parsed?.resourceType === 'Binary') binary = parsed as Binary;
      else if (isFhirJson(contentType) && parsed?.resourceType === 'OperationOutcome') throw new AttachmentFetchError('refused', `the provider answered with an OperationOutcome: ${refusalText(response.body)}`, status);
    } catch (err) {
      if (err instanceof AttachmentFetchError) throw err;
      // JSON that is not FHIR (or not JSON at all) is a file that happens to look like it: wrapped below.
    }
  }

  if (!binary) {
    binary = binaryResource({ id: ref.binaryId, contentType: contentType || normalizeContentType(ref.contentType) || 'application/octet-stream', bytes: response.body });
  } else {
    binary = { ...binary, id: ref.binaryId };
    if (!binary.contentType) binary.contentType = normalizeContentType(ref.contentType) || 'application/octet-stream';
  }

  const bytes = bytesOf(binary);
  if (bytes.length === 0) throw new AttachmentFetchError('invalid', 'the provider sent an empty document');
  if (bytes.length > options.maxBytes) throw new AttachmentFetchError('too-large', `the document is ${bytes.length} bytes; this instance keeps at most ${options.maxBytes}`, undefined, bytes.length);
  if (ref.hash !== undefined && sha1Base64(bytes) !== ref.hash) {
    throw new AttachmentFetchError('invalid', 'the document does not match the hash its DocumentReference states');
  }
  return binary;
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** What a refusal said, for a status row: an OperationOutcome's own words, else the start of the body. */
function refusalText(body: Buffer): string {
  const text = body.toString('utf8').slice(0, 2048);
  try {
    const parsed = JSON.parse(text) as { resourceType?: string; issue?: { diagnostics?: string; details?: { text?: string } }[] };
    if (parsed.resourceType === 'OperationOutcome') {
      const said = (parsed.issue ?? []).map((i) => i.diagnostics ?? i.details?.text ?? '').filter((t) => t !== '').join('; ');
      if (said !== '') return said.slice(0, 200);
    }
  } catch {
    // not JSON
  }
  return text.replace(/\s+/g, ' ').trim().slice(0, 200);
}
