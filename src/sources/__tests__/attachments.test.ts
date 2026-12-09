/**
 * Following a record's attachment to its Binary (yourphr#776). The fixtures are synthetic: made-up
 * documents ("synthetic note", a PDF header and filler) served by a fake FHIR server on loopback.
 * No real record, and nothing from a medical archive, is read or copied.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DocumentReference, Resource } from '@medplum/fhirtypes';
import { AttachmentFetchError, attachmentRefs, fetchAttachment, resolveBinaryUrl, type AttachmentRef } from '../attachments.js';
import { binaryResource, bytesOf, sha1Base64 } from '../../sync/binary.js';
import { fakeHostTransport, fakeOrigin } from '../../../scripts/lib/fake-hosts.js';

const BASE = 'https://fhir.example.org/r4/tenant-1';
const PDF = Buffer.from('%PDF-1.4\nsynthetic document, not a real record\n%%EOF', 'utf8');
const TEXT = Buffer.from('synthetic note, not a real record', 'utf8');

describe('resolveBinaryUrl', () => {
  it('reads a relative Binary reference against the FHIR base, as FHIR resolves a relative reference', () => {
    expect(resolveBinaryUrl(BASE, 'Binary/abc-123')).toEqual({ url: `${BASE}/Binary/abc-123`, id: 'abc-123' });
    expect(resolveBinaryUrl(BASE, '/Binary/abc-123')).toEqual({ url: `${BASE}/Binary/abc-123`, id: 'abc-123' });
    expect(resolveBinaryUrl(`${BASE}/`, 'Binary/abc-123')).toEqual({ url: `${BASE}/Binary/abc-123`, id: 'abc-123' });
  });

  it('follows an absolute URL only on the same origin, so the access token never goes anywhere else', () => {
    expect(resolveBinaryUrl(BASE, `${BASE}/Binary/TR-42`)).toEqual({ url: `${BASE}/Binary/TR-42`, id: 'TR-42' });
    expect(resolveBinaryUrl(BASE, 'Binary/e_x=1.y')).toEqual({ url: `${BASE}/Binary/e_x=1.y`, id: 'e_x=1.y' });
    expect(resolveBinaryUrl(BASE, 'https://elsewhere.example.net/r4/Binary/TR-42')).toMatch(/not the provider's FHIR server/);
    expect(resolveBinaryUrl(BASE, 'http://fhir.example.org/r4/tenant-1/Binary/TR-42')).toMatch(/not the provider's FHIR server/);
  });

  it('refuses what is not a fetchable Binary, and says why', () => {
    expect(resolveBinaryUrl(BASE, 'urn:uuid:2a35e080-c5f7-4dde-b0cf-8210505708f1')).toMatch(/bundle-local/);
    expect(resolveBinaryUrl(BASE, 'DocumentReference/abc')).toMatch(/not a Binary/);
    expect(resolveBinaryUrl(BASE, `${BASE}/Binary/abc?_format=pdf`)).toMatch(/query or fragment/);
    expect(resolveBinaryUrl(BASE, `${BASE}/Binary/a/b`)).toMatch(/no usable id/);
    expect(resolveBinaryUrl(BASE, `${BASE}/Binary/${'x'.repeat(129)}`)).toMatch(/no usable id/);
    expect(resolveBinaryUrl(BASE, `${BASE}/Binary/%E0%A4%A`)).toMatch(/no usable id/);
    expect(resolveBinaryUrl(BASE, `${BASE}/Binary/a%2Fb`)).toMatch(/no usable id/);
    expect(resolveBinaryUrl(BASE, '   ')).toMatch(/no url/);
    expect(resolveBinaryUrl('not a url', 'Binary/abc')).toMatch(/no usable FHIR base/);
  });
});

describe('attachmentRefs', () => {
  const docRef = (content: unknown[]): Resource => ({ resourceType: 'DocumentReference', id: 'dr-1', status: 'current', content } as DocumentReference);

  it('finds the url-only attachments of a DocumentReference and carries what describes the bytes', () => {
    const { refs, skipped } = attachmentRefs(docRef([
      { attachment: { contentType: 'application/pdf', url: 'Binary/pdf-1', size: 1234, hash: 'aGFzaA==' } },
      { attachment: { contentType: 'text/html', url: `${BASE}/Binary/html-1` } },
    ]), BASE);
    expect(skipped).toEqual([]);
    expect(refs).toEqual([
      { owner: 'DocumentReference/dr-1', url: `${BASE}/Binary/pdf-1`, binaryId: 'pdf-1', contentType: 'application/pdf', size: 1234, hash: 'aGFzaA==' },
      { owner: 'DocumentReference/dr-1', url: `${BASE}/Binary/html-1`, binaryId: 'html-1', contentType: 'text/html' },
    ]);
  });

  it('leaves an attachment that already carries data alone — the record holds those bytes, whatever the url says', () => {
    const { refs, skipped } = attachmentRefs(docRef([
      { attachment: { contentType: 'text/plain', data: TEXT.toString('base64') } },
      { attachment: { contentType: 'text/plain', data: TEXT.toString('base64'), url: 'Binary/also-named' } },
      { attachment: { title: 'neither data nor url' } },
    ]), BASE);
    expect(refs).toEqual([]);
    expect(skipped).toEqual([]);
  });

  it('follows DiagnosticReport.presentedForm as well', () => {
    const { refs } = attachmentRefs({ resourceType: 'DiagnosticReport', id: 'rep-1', status: 'final', code: { text: 'synthetic' }, presentedForm: [{ contentType: 'application/pdf', url: 'Binary/rep-pdf' }] } as Resource, BASE);
    expect(refs).toEqual([{ owner: 'DiagnosticReport/rep-1', url: `${BASE}/Binary/rep-pdf`, binaryId: 'rep-pdf', contentType: 'application/pdf' }]);
  });

  it('names what it will not follow rather than dropping it silently, and ignores other types', () => {
    const { refs, skipped } = attachmentRefs(docRef([{ attachment: { url: 'https://elsewhere.example.net/Binary/x' } }, { attachment: { url: 'urn:uuid:abc' } }]), BASE);
    expect(refs).toEqual([]);
    expect(skipped.map((s) => s.owner)).toEqual(['DocumentReference/dr-1', 'DocumentReference/dr-1']);
    expect(attachmentRefs({ resourceType: 'Observation', id: 'o', status: 'final', code: { text: 'x' } } as Resource, BASE)).toEqual({ refs: [], skipped: [] });
  });
});

interface Seen { path: string; authorization?: string; accept?: string }
type Answer = { status: number; headers?: Record<string, string>; body?: Buffer | string };

let server: Server;
let seen: Seen[];
let answers: Map<string, Answer | ((req: IncomingMessage, n: number) => Answer)>;
let hits: Map<string, number>;
let base: string;

beforeEach(async () => {
  seen = [];
  answers = new Map();
  hits = new Map();
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = req.url ?? '';
    seen.push({ path, authorization: req.headers.authorization, accept: req.headers.accept });
    const n = (hits.get(path) ?? 0) + 1;
    hits.set(path, n);
    const entry = answers.get(path);
    const a = typeof entry === 'function' ? entry(req, n) : entry ?? { status: 404, body: JSON.stringify({ resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'not-found', diagnostics: 'no such Binary' }] }) };
    res.writeHead(a.status, a.headers ?? {});
    res.end(a.body);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `${fakeOrigin((server.address() as { port: number }).port)}/fhir`;
});
afterEach(async () => { await new Promise<void>((r) => server.close(() => r())); });

const ref = (id: string, over: Partial<AttachmentRef> = {}): AttachmentRef => ({ owner: 'DocumentReference/dr-1', url: `${base}/Binary/${id}`, binaryId: id, ...over });
const opts = (over: Partial<Parameters<typeof fetchAttachment>[1]> = {}) => ({ accessToken: 'synthetic-token', maxBytes: 1024 * 1024, transport: fakeHostTransport(), ...over });
const failure = async (p: Promise<unknown>): Promise<AttachmentFetchError> => {
  try { await p; } catch (e) { return e as AttachmentFetchError; }
  throw new Error('expected a failure');
};

describe('fetchAttachment', () => {
  it('asks for the attachment\'s own content type with the source\'s token, and wraps the file it gets back as a Binary', async () => {
    answers.set('/fhir/Binary/pdf-1', { status: 200, headers: { 'content-type': 'application/pdf' }, body: PDF });
    const binary = await fetchAttachment(ref('pdf-1', { contentType: 'application/pdf' }), opts());
    expect(binary).toEqual({ resourceType: 'Binary', id: 'pdf-1', contentType: 'application/pdf', data: PDF.toString('base64') });
    expect(seen).toEqual([{ path: '/fhir/Binary/pdf-1', authorization: 'Bearer synthetic-token', accept: 'application/pdf, */*;q=0.1' }]);
  });

  it('asks for anything when the record names no content type, and takes the type from the answer', async () => {
    answers.set('/fhir/Binary/n-1', { status: 200, headers: { 'content-type': 'Text/Plain; charset=UTF-8' }, body: TEXT });
    const binary = await fetchAttachment(ref('n-1'), opts());
    expect(binary.contentType).toBe('text/plain; charset=UTF-8');
    expect(seen[0]!.accept).toBe('*/*');
  });

  it('keeps a Binary the provider sent as FHIR exactly as sent — its id is the only thing set, to the one the url names', async () => {
    const theirs = { resourceType: 'Binary', id: 'something-else', meta: { versionId: '7', lastUpdated: '2026-01-01T00:00:00Z' }, contentType: 'application/pdf', data: PDF.toString('base64'), securityContext: { reference: 'DocumentReference/dr-1' } };
    answers.set('/fhir/Binary/pdf-2', { status: 200, headers: { 'content-type': 'application/fhir+json;charset=utf-8' }, body: JSON.stringify(theirs) });
    const binary = await fetchAttachment(ref('pdf-2'), opts());
    expect(binary).toEqual({ ...theirs, id: 'pdf-2' });
  });

  it('fills in a contentType the provider\'s Binary left out, from the attachment', async () => {
    answers.set('/fhir/Binary/pdf-3', { status: 200, headers: { 'content-type': 'application/fhir+json' }, body: JSON.stringify({ resourceType: 'Binary', data: PDF.toString('base64') }) });
    expect((await fetchAttachment(ref('pdf-3', { contentType: 'application/pdf' }), opts())).contentType).toBe('application/pdf');
    answers.set('/fhir/Binary/pdf-4', { status: 200, headers: { 'content-type': 'application/fhir+json' }, body: JSON.stringify({ resourceType: 'Binary', data: PDF.toString('base64') }) });
    expect((await fetchAttachment(ref('pdf-4'), opts())).contentType).toBe('application/octet-stream');
  });

  it('asks again as FHIR when the server will not answer with the native file (406/415)', async () => {
    answers.set('/fhir/Binary/pdf-5', (req) => req.headers.accept === 'application/fhir+json'
      ? { status: 200, headers: { 'content-type': 'application/fhir+json' }, body: JSON.stringify(binaryResource({ id: 'pdf-5', contentType: 'application/pdf', bytes: PDF })) }
      : { status: 406 });
    const binary = await fetchAttachment(ref('pdf-5', { contentType: 'application/pdf' }), opts());
    expect(bytesOf(binary).equals(PDF)).toBe(true);
    expect(seen.map((s) => s.accept)).toEqual(['application/pdf, */*;q=0.1', 'application/fhir+json']);
  });

  it('sends no Authorization header at all for a source with no token, rather than a malformed one', async () => {
    answers.set('/fhir/Binary/open-1', { status: 200, headers: { 'content-type': 'text/plain' }, body: TEXT });
    await fetchAttachment(ref('open-1'), opts({ accessToken: '' }));
    expect(seen[0]!.authorization).toBeUndefined();
  });

  describe('what the attachment promised', () => {
    it('accepts a document whose SHA-1 matches the hash on the DocumentReference', async () => {
      answers.set('/fhir/Binary/h-1', { status: 200, headers: { 'content-type': 'application/pdf' }, body: PDF });
      await expect(fetchAttachment(ref('h-1', { hash: sha1Base64(PDF) }), opts())).resolves.toMatchObject({ id: 'h-1' });
    });

    it('refuses one that does not match — a document other than the one described is not kept as it', async () => {
      answers.set('/fhir/Binary/h-2', { status: 200, headers: { 'content-type': 'application/pdf' }, body: PDF });
      const err = await failure(fetchAttachment(ref('h-2', { hash: sha1Base64(TEXT) }), opts()));
      expect(err).toMatchObject({ kind: 'invalid' });
      expect(err.message).toMatch(/hash/);
    });

    it('refuses a document the provider says is too large without asking for it', async () => {
      const err = await failure(fetchAttachment(ref('big-1', { size: 5_000_000 }), opts({ maxBytes: 1_000_000 })));
      expect(err).toMatchObject({ kind: 'too-large', sizeBytes: 5_000_000 });
      expect(seen).toEqual([]);
    });

    it('stops reading a response that outgrows the limit, whatever size it claimed', async () => {
      answers.set('/fhir/Binary/big-2', { status: 200, headers: { 'content-type': 'application/pdf' }, body: Buffer.alloc(3 * 1024 * 1024, 7) });
      const err = await failure(fetchAttachment(ref('big-2', { size: 10 }), opts({ maxBytes: 512 * 1024 })));
      expect(err).toMatchObject({ kind: 'too-large' });
    });

    it('refuses a decoded document over the limit even when the wire form fit', async () => {
      const bytes = Buffer.alloc(280_000, 3);
      answers.set('/fhir/Binary/big-3', { status: 200, headers: { 'content-type': 'application/fhir+json' }, body: JSON.stringify(binaryResource({ id: 'big-3', contentType: 'application/pdf', bytes })) });
      const err = await failure(fetchAttachment(ref('big-3'), opts({ maxBytes: 250_000 })));
      expect(err).toMatchObject({ kind: 'too-large', sizeBytes: 280_000 });
    });

    it('does not trust a stated size to be exact: a document a little off its stated size is kept (Epic generates its CDAs fresh)', async () => {
      answers.set('/fhir/Binary/s-1', { status: 200, headers: { 'content-type': 'application/pdf' }, body: PDF });
      await expect(fetchAttachment(ref('s-1', { size: PDF.length + 40 }), opts())).resolves.toMatchObject({ id: 's-1' });
    });

    it('refuses an empty document', async () => {
      answers.set('/fhir/Binary/e-1', { status: 200, headers: { 'content-type': 'application/pdf' }, body: Buffer.alloc(0) });
      expect(await failure(fetchAttachment(ref('e-1'), opts()))).toMatchObject({ kind: 'invalid' });
    });
  });

  describe('how a failure is told apart', () => {
    const kindOf = async (status: number, body?: string) => {
      answers.set('/fhir/Binary/f-1', { status, ...(body ? { body, headers: { 'content-type': 'application/fhir+json' } } : {}) });
      return failure(fetchAttachment(ref('f-1'), opts()));
    };

    it('401 is the token being refused: it ends the sync, not just this document', async () => {
      expect(await kindOf(401)).toMatchObject({ kind: 'unauthorized', status: 401 });
    });

    it('403 is a grant the app does not have, and carries the provider\'s own words', async () => {
      const err = await kindOf(403, JSON.stringify({ resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'forbidden', diagnostics: 'insufficient_scope' }] }));
      expect(err).toMatchObject({ kind: 'forbidden', status: 403 });
      expect(err.message).toContain('insufficient_scope');
    });

    it('404 and 410 are a document the provider no longer has', async () => {
      expect(await kindOf(404)).toMatchObject({ kind: 'not-found' });
      expect(await kindOf(410)).toMatchObject({ kind: 'not-found' });
    });

    it('400 is refused: asking the same way again would not change it', async () => {
      expect(await kindOf(400, 'bad request')).toMatchObject({ kind: 'refused', status: 400 });
    });

    it('an OperationOutcome answered with 200 is a refusal, not a document', async () => {
      const err = await kindOf(200, JSON.stringify({ resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'processing', diagnostics: 'cannot generate' }] }));
      expect(err).toMatchObject({ kind: 'refused' });
      expect(err.message).toContain('cannot generate');
    });

    it('a 5xx is transient, and is asked once more before giving up', async () => {
      const err = await kindOf(503);
      expect(err).toMatchObject({ kind: 'transient', status: 503 });
      expect(hits.get('/fhir/Binary/f-1')).toBe(2);
    });

    it('a 5xx that clears on the second try is just a document', async () => {
      answers.set('/fhir/Binary/f-2', (_req, n) => (n === 1 ? { status: 502 } : { status: 200, headers: { 'content-type': 'text/plain' }, body: TEXT }));
      await expect(fetchAttachment(ref('f-2'), opts())).resolves.toMatchObject({ id: 'f-2' });
      expect(hits.get('/fhir/Binary/f-2')).toBe(2);
    });

    it('a refusal (4xx) is not retried', async () => {
      await kindOf(403);
      expect(hits.get('/fhir/Binary/f-1')).toBe(1);
    });
  });

  it('is refused by the outbound guard like every other request: a host the policy forbids is never contacted', async () => {
    const err = await failure(fetchAttachment({ owner: 'DocumentReference/dr-1', url: 'http://169.254.169.254/latest/Binary/x', binaryId: 'x' }, { accessToken: 't', maxBytes: 1000 }));
    expect(err).toBeInstanceOf(AttachmentFetchError);
    expect(err.kind).toBe('refused');
    expect(seen).toEqual([]);
  });
});
