/**
 * The document pass (yourphr#776): what is fetched, what is left alone, and what a failure costs.
 * Synthetic documents only; the records store and the status table are the in-memory fakes.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type { Binary } from '@medplum/fhirtypes';
import { FakeRecordsProvider } from '../../app/providers/__tests__/FakeRecordsProvider.js';
import { FakeSourcesProvider } from '../../app/providers/__tests__/FakeSourcesProvider.js';
import { AttachmentFetchError, type AttachmentRef } from '../../sources/attachments.js';
import { backoffSeconds, documentSummary, fetchDocuments, type DocumentPassOptions } from '../documents.js';
import { binaryResource } from '../binary.js';

const NOW = 2_000_000;
const DAY = 86_400;
const refOf = (id: string, over: Partial<AttachmentRef> = {}): AttachmentRef => ({ owner: `DocumentReference/dr-${id}`, url: `https://fhir.example.org/r4/Binary/${id}`, binaryId: id, contentType: 'application/pdf', ...over });
const doc = (id: string): Binary => binaryResource({ id, contentType: 'application/pdf', bytes: Buffer.from(`synthetic ${id}`) });

let records: FakeRecordsProvider;
let sources: FakeSourcesProvider;
let asked: string[];
let script: Map<string, AttachmentFetchError>;

const run = async (refs: AttachmentRef[], over: Partial<DocumentPassOptions> = {}, now = NOW) => {
  const statuses = await sources.documentStatuses(1);
  return fetchDocuments({
    refs, now, maxBytes: 1_000_000, maxDocuments: 100, statuses,
    writer: records.writer('alice', 'source-1'),
    saveStatus: (s) => sources.saveDocumentStatus(1, s),
    fetchOne: async (ref) => {
      asked.push(ref.binaryId);
      const fail = script.get(ref.binaryId);
      if (fail) throw fail;
      return doc(ref.binaryId);
    },
    ...over,
  });
};

beforeEach(() => {
  records = new FakeRecordsProvider();
  sources = new FakeSourcesProvider();
  asked = [];
  script = new Map();
});

describe('storing', () => {
  it('fetches what is not held, stores it as a Binary through the door, and records that it did', async () => {
    const r = await run([refOf('a'), refOf('b')]);
    expect(r).toMatchObject({ considered: 2, stored: 2, alreadyHeld: 0, waiting: 0, deferred: 0, stoppedBecause: '' });
    expect((await records.read('alice', 'Binary', 'a'))?.resource).toEqual(doc('a'));
    expect((await records.read('alice', 'Binary', 'a'))?.sourceId).toBe('source-1');
    expect([...(await sources.documentStatuses(1)).values()].map((s) => [s.binaryId, s.state, s.sizeBytes])).toEqual([['a', 'stored', 'synthetic a'.length], ['b', 'stored', 'synthetic b'.length]]);
  });

  it('is idempotent: a second pass over the same documents asks for nothing and stores nothing new', async () => {
    await run([refOf('a'), refOf('b')]);
    asked.length = 0;
    const again = await run([refOf('a'), refOf('b')]);
    expect(asked).toEqual([]);
    expect(again).toMatchObject({ stored: 0, alreadyHeld: 2 });
    expect(await records.countByType('alice')).toEqual([{ resourceType: 'Binary', count: 2 }]);
  });

  it('does not ask for a document already held — an uploaded file, say — and notes it as stored', async () => {
    await records.writer('alice', 'source-1').upsert(doc('held'));
    const r = await run([refOf('held')]);
    expect(asked).toEqual([]);
    expect(r.alreadyHeld).toBe(1);
    expect((await sources.documentStatuses(1)).get('held')?.state).toBe('stored');
  });

  it('a Binary held by another connected source is reported, never overwritten', async () => {
    await records.writer('alice', 'source-2').upsert({ ...doc('shared'), data: Buffer.from('theirs').toString('base64') });
    const r = await run([refOf('shared'), refOf('mine')]);
    expect(r).toMatchObject({ stored: 1, collisions: 1, alreadyHeld: 0 });
    expect(asked).toEqual(['mine']);
    expect((await records.read('alice', 'Binary', 'shared'))?.sourceId).toBe('source-2');
    expect((await sources.documentStatuses(1)).get('shared')).toMatchObject({ state: 'unavailable' });
    expect((await sources.documentStatuses(1)).get('shared')?.reason).toMatch(/another connected source/);
  });
});

describe('one document failing is not the sync failing', () => {
  it('records each failure by its kind, keeps the rest, and never throws', async () => {
    script.set('403', new AttachmentFetchError('forbidden', 'HTTP 403: insufficient_scope', 403));
    script.set('404', new AttachmentFetchError('not-found', 'HTTP 404', 404));
    script.set('503', new AttachmentFetchError('transient', 'HTTP 503', 503));
    script.set('400', new AttachmentFetchError('refused', 'HTTP 400: nope', 400));
    script.set('bad', new AttachmentFetchError('invalid', 'the document does not match the hash its DocumentReference states'));
    script.set('big', new AttachmentFetchError('too-large', 'too big', undefined, 5_000_000));
    const r = await run(['403', '404', '503', '400', 'bad', 'big', 'ok'].map((id) => refOf(id)));
    expect(r.stored).toBe(1);
    expect(r.failed).toEqual({ unavailable: 2, retry: 2, invalid: 1, 'too-large': 1 });
    const st = await sources.documentStatuses(1);
    expect(st.get('403')).toMatchObject({ state: 'unavailable', httpStatus: 403, attempts: 1, nextAttemptAt: NOW + 7 * DAY });
    expect(st.get('503')).toMatchObject({ state: 'retry', nextAttemptAt: NOW + 15 * 60 });
    expect(st.get('400')).toMatchObject({ state: 'retry', nextAttemptAt: NOW + DAY });
    expect(st.get('bad')).toMatchObject({ state: 'invalid', nextAttemptAt: NOW + 3600 });
    expect(st.get('big')).toMatchObject({ state: 'too-large', sizeBytes: 5_000_000 });
    expect(st.get('403')?.reason).toContain('insufficient_scope');
    expect(await records.read('alice', 'Binary', '403')).toBeUndefined();
  });

  it('leaves a failed document alone until it is due, then asks again — and a document that then works is simply stored', async () => {
    script.set('x', new AttachmentFetchError('transient', 'HTTP 503', 503));
    await run([refOf('x')]);
    asked.length = 0;

    await run([refOf('x')], {}, NOW + 60); // a minute on: not due
    expect(asked).toEqual([]);
    expect((await run([refOf('x')], {}, NOW + 60)).waiting).toBe(1);

    script.delete('x');
    const later = await run([refOf('x')], {}, NOW + 16 * 60);
    expect(asked).toEqual(['x']);
    expect(later.stored).toBe(1);
    expect((await sources.documentStatuses(1)).get('x')).toMatchObject({ state: 'stored', attempts: 2, reason: '' });
  });

  it('waits longer after each transient failure, to a day', async () => {
    expect([1, 2, 3, 4, 10].map((n) => backoffSeconds(n, 900))).toEqual([900, 1800, 3600, 7200, DAY]);
    script.set('x', new AttachmentFetchError('transient', 'HTTP 503', 503));
    await run([refOf('x')]);
    await run([refOf('x')], {}, NOW + 900);
    expect((await sources.documentStatuses(1)).get('x')).toMatchObject({ attempts: 2, nextAttemptAt: NOW + 900 + 1800 });
  });

  it('a refused document is not asked for every sync, but is asked again at once when the grant changes', async () => {
    script.set('x', new AttachmentFetchError('forbidden', 'HTTP 403', 403));
    await run([refOf('x')]);
    asked.length = 0;
    await run([refOf('x')], {}, NOW + 3600);
    expect(asked).toEqual([]);

    await sources.resetDocumentRetries(1);
    script.delete('x');
    await run([refOf('x')], {}, NOW + 3601);
    expect(asked).toEqual(['x']);
    expect((await sources.documentStatuses(1)).get('x')?.state).toBe('stored');
  });

  it('a document that was too large is asked again only when the limit is raised past it', async () => {
    script.set('big', new AttachmentFetchError('too-large', 'too big', undefined, 5_000_000));
    await run([refOf('big', { size: 5_000_000 })]);
    asked.length = 0;
    await run([refOf('big', { size: 5_000_000 })], {}, NOW + 30 * DAY);
    expect(asked).toEqual([]);

    script.delete('big');
    await run([refOf('big', { size: 5_000_000 })], { maxBytes: 6_000_000 }, NOW + 30 * DAY);
    expect(asked).toEqual(['big']);
  });

  it('a failing document does not hold up the others, whatever the concurrency', async () => {
    script.set('b', new AttachmentFetchError('transient', 'HTTP 503', 503));
    const r = await run(['a', 'b', 'c', 'd', 'e'].map((id) => refOf(id)), { concurrency: 2 });
    expect(r.stored).toBe(4);
    expect(r.failed).toEqual({ retry: 1 });
  });

  it('a store failure is not blamed on the document: it is thrown, and the document is not marked bad', async () => {
    const writer = records.writer('alice', 'source-1');
    await expect(run([refOf('a')], { writer: { ...writer, upsert: async () => { throw new Error('database is locked'); } } })).rejects.toThrow('database is locked');
    expect((await sources.documentStatuses(1)).has('a')).toBe(false);
  });
});

describe('what ends a pass early', () => {
  it('a refused token ends it — every later request would carry the same one — and the document is not marked bad', async () => {
    script.set('b', new AttachmentFetchError('unauthorized', 'HTTP 401', 401));
    const r = await run(['a', 'b', 'c', 'd'].map((id) => refOf(id)), { concurrency: 1 });
    expect(r.stored).toBe(1);
    expect(r.stoppedBecause).toMatch(/refused the access token/);
    expect(asked).toEqual(['a', 'b']);
    expect(r.deferred).toBeGreaterThanOrEqual(2);
    expect((await sources.documentStatuses(1)).has('b')).toBe(false);
  });

  it('a provider that refuses the first documents outright is not asked for the other thousands', async () => {
    const ids = Array.from({ length: 50 }, (_, i) => `d${i}`);
    for (const id of ids) script.set(id, new AttachmentFetchError('forbidden', 'HTTP 403: insufficient_scope', 403));
    const r = await run(ids.map((id) => refOf(id)), { concurrency: 1 });
    expect(asked).toHaveLength(5);
    expect(r.stoppedBecause).toMatch(/probably not granted Binary read/);
    expect(r.deferred).toBe(45);
  });

  it('but a few refusals among documents that do work are only those documents', async () => {
    script.set('d1', new AttachmentFetchError('forbidden', 'HTTP 403', 403));
    script.set('d2', new AttachmentFetchError('forbidden', 'HTTP 403', 403));
    const r = await run(Array.from({ length: 12 }, (_, i) => refOf(`d${i}`)), { concurrency: 1 });
    expect(r.stoppedBecause).toBe('');
    expect(r.stored).toBe(10);
  });

  it('runs out of time, and says so', async () => {
    let t = 0;
    const r = await run(['a', 'b', 'c'].map((id) => refOf(id)), { concurrency: 1, maxSeconds: 10, clock: () => (t += 6000) });
    expect(r.stoppedBecause).toMatch(/ran out of time/);
    expect(r.stored).toBeLessThan(3);
    expect(r.deferred).toBeGreaterThan(0);
  });
});

describe('pacing a backlog', () => {
  it('takes only what the budget allows, in order, and leaves the rest for the next sync', async () => {
    const refs = Array.from({ length: 7 }, (_, i) => refOf(`d${i}`));
    const first = await run(refs, { maxDocuments: 3 });
    expect(first).toMatchObject({ stored: 3, deferred: 4 });
    expect(asked).toEqual(['d0', 'd1', 'd2']);
    asked.length = 0;

    const second = await run(refs, { maxDocuments: 3 });
    expect(second).toMatchObject({ stored: 3, alreadyHeld: 3, deferred: 1 });
    expect(asked).toEqual(['d3', 'd4', 'd5']);

    const third = await run(refs, { maxDocuments: 3 });
    expect(third).toMatchObject({ stored: 1, alreadyHeld: 6, deferred: 0 });
  });

  it('a budget of nothing fetches nothing', async () => {
    const r = await run([refOf('a')], { maxDocuments: 0 });
    expect(asked).toEqual([]);
    expect(r.deferred).toBe(1);
  });

  it('failures waiting for their time do not use up the budget', async () => {
    script.set('a', new AttachmentFetchError('forbidden', 'HTTP 403', 403));
    await run([refOf('a')]);
    asked.length = 0;
    const r = await run([refOf('a'), refOf('b'), refOf('c')], { maxDocuments: 2 }, NOW + 60);
    expect(r).toMatchObject({ waiting: 1, stored: 2 });
  });
});

describe('documentSummary', () => {
  it('says nothing for a source with no documents', () => {
    expect(documentSummary({ considered: 0, stored: 0, alreadyHeld: 0, waiting: 0, failed: {}, deferred: 0, collisions: 0, stoppedBecause: '' })).toBe('');
  });
  it('says what happened in plain words', () => {
    expect(documentSummary({ considered: 40, stored: 20, alreadyHeld: 10, waiting: 2, failed: { retry: 1, unavailable: 3, 'too-large': 1 }, deferred: 3, collisions: 0, stoppedBecause: '' }))
      .toBe('documents: 20 fetched, 10 already held, 1 failed and will be retried, 3 unavailable from the provider, 1 over the size limit, 2 waiting to be retried, 3 left for the next sync');
  });
});
