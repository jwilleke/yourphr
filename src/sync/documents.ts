/**
 * Keeping the documents a source's records point at (yourphr#776) — YourPHR's half, as `storeEntries`
 * is for records: the fetch is `src/sources/attachments.ts`; what is done with its answer is here.
 *
 * The properties this has to get right, in the order they would hurt a patient:
 *
 *   1. One document failing is not the sync failing. A provider refuses some documents routinely
 *      (Cerner: 403 `insufficient_scope` for most of 9,697 attachments in the 2026-07-31 live run), loses
 *      some, and times out on others. Each is recorded and the pass goes on. Only a refused TOKEN ends
 *      it, because every later request would carry the same token.
 *   2. Re-syncing never re-fetches what is held, and never keeps asking what was answered "no". The
 *      stored `Binary` is the truth about "held" — it is asked of the records store, not remembered —
 *      and a status row decides when a failure is worth another request.
 *   3. A backlog is paced, not endured. A provider with thousands of documents is worked through over
 *      several syncs, a bounded number and a bounded time each, so a first sync is not a two-hour
 *      block that starves everything else on the instance.
 *   4. It is written through the same door as every record (`RecordsWriter.upsert`), so a document is
 *      exactly as idempotent as a resync and a contested id is refused the same way.
 */
import type { Binary } from '@medplum/fhirtypes';
import type { RecordsWriter } from '../app/providers/BaseRecordsProvider.js';
import type { DocumentState, DocumentStatus } from '../app/providers/BaseSourcesProvider.js';
import { AttachmentFetchError, type AttachmentRef } from '../sources/attachments.js';
import { bytesOf } from './binary.js';

export interface DocumentPassOptions {
  /** What the source's records point at, one per Binary (the caller collapses several records naming one). */
  refs: AttachmentRef[];
  writer: RecordsWriter;
  /** Fetches one document; throws `AttachmentFetchError`. The source's token and limits are the caller's. */
  fetchOne: (ref: AttachmentRef) => Promise<Binary>;
  /** What is already known about each document, by Binary id. */
  statuses: Map<string, DocumentStatus>;
  saveStatus: (status: DocumentStatus) => Promise<void>;
  /** unix seconds; injected so a harness needs no real clock. */
  now: number;
  /** The most documents this pass attempts; the rest wait for the next sync. */
  maxDocuments: number;
  /** Requests in flight at once. Providers such as Cerner are slow and return 5xx under load. */
  concurrency?: number;
  /** The largest document kept — a `too-large` status is asked again only when this grows past it. */
  maxBytes: number;
  /** Stop starting documents after this many seconds, though the count allows more. */
  maxSeconds?: number;
  /** Real milliseconds; a test passes its own. */
  clock?: () => number;
}

export interface DocumentPassReport {
  /** Distinct documents the source's records point at. */
  considered: number;
  /** Fetched and stored by this pass. */
  stored: number;
  /** Already held, so not asked for. */
  alreadyHeld: number;
  /** Failed before, and not yet due to be asked again. */
  waiting: number;
  /** Failed in this pass, by state. */
  failed: Partial<Record<Exclude<DocumentState, 'stored'>, number>>;
  /** Due, but over this pass's budget: left for the next sync. */
  deferred: number;
  /** Held by another connected source under the same id — refused, never merged. */
  collisions: number;
  /** Why the pass stopped early, when it did: a refused token, or a provider that refuses everything. */
  stoppedBecause: string;
}

const HOUR = 3600;
const DAY = 24 * HOUR;
/** A refusal or a vanished document is asked again this rarely: it will almost always say the same. */
const UNAVAILABLE_RETRY_SECONDS = 7 * DAY;
/** Refusals in a row, with nothing stored, that mean the provider refuses documents wholesale. */
const WHOLESALE_REFUSALS = 5;

/** The wait before asking again: doubles from `first` with each attempt, to a day. */
export function backoffSeconds(attempts: number, first: number): number {
  return Math.min(first * 2 ** Math.max(0, attempts - 1), DAY);
}

export function emptyDocumentReport(): DocumentPassReport {
  return { considered: 0, stored: 0, alreadyHeld: 0, waiting: 0, failed: {}, deferred: 0, collisions: 0, stoppedBecause: '' };
}

/** One sentence for the job and the log; '' when the source had no documents to speak of. */
export function documentSummary(r: DocumentPassReport): string {
  if (r.considered === 0) return '';
  const parts: string[] = [`${r.stored} fetched`];
  if (r.alreadyHeld > 0) parts.push(`${r.alreadyHeld} already held`);
  const retry = (r.failed.retry ?? 0) + (r.failed.invalid ?? 0);
  if (retry > 0) parts.push(`${retry} failed and will be retried`);
  if (r.failed.unavailable) parts.push(`${r.failed.unavailable} unavailable from the provider`);
  if (r.failed['too-large']) parts.push(`${r.failed['too-large']} over the size limit`);
  if (r.waiting > 0) parts.push(`${r.waiting} waiting to be retried`);
  if (r.deferred > 0) parts.push(`${r.deferred} left for the next sync`);
  return `documents: ${parts.join(', ')}${r.stoppedBecause ? ` — stopped: ${r.stoppedBecause}` : ''}`;
}

/** The status to record for one failure, and how long to leave it alone. */
function statusForFailure(ref: AttachmentRef, err: AttachmentFetchError, previous: DocumentStatus | undefined, now: number): DocumentStatus {
  const attempts = (previous?.attempts ?? 0) + 1;
  const base = { binaryId: ref.binaryId, owner: ref.owner, reason: err.message.slice(0, 300), httpStatus: err.status ?? 0, attempts, lastAttemptAt: now, sizeBytes: err.sizeBytes ?? previous?.sizeBytes ?? 0, contentType: ref.contentType ?? '' };
  switch (err.kind) {
    case 'forbidden':
    case 'not-found':
      return { ...base, state: 'unavailable', nextAttemptAt: now + UNAVAILABLE_RETRY_SECONDS };
    case 'too-large':
      return { ...base, state: 'too-large', nextAttemptAt: 0 }; // decided by the limit, not the clock
    case 'invalid':
      return { ...base, state: 'invalid', nextAttemptAt: now + backoffSeconds(attempts, HOUR) };
    case 'transient':
      return { ...base, state: 'retry', nextAttemptAt: now + backoffSeconds(attempts, 15 * 60) };
    default: // refused: the same question will get the same answer; a day, then again
      return { ...base, state: 'retry', nextAttemptAt: now + DAY };
  }
}

/** Is a failed document due to be asked for again? */
function isDue(ref: AttachmentRef, status: DocumentStatus | undefined, now: number, maxBytes: number): boolean {
  if (!status || status.state === 'stored') return true;
  if (status.state === 'too-large') {
    const known = ref.size ?? status.sizeBytes;
    return known > 0 ? known <= maxBytes : false;
  }
  return status.nextAttemptAt <= now;
}

/**
 * Fetches and stores the documents `refs` name that are not held and are due, within the pass's
 * budget. Never throws for a document: every outcome is in the report and in a status row.
 */
export async function fetchDocuments(options: DocumentPassOptions): Promise<DocumentPassReport> {
  const { writer, statuses, now } = options;
  const clock = options.clock ?? Date.now;
  const deadline = options.maxSeconds === undefined ? Infinity : clock() + options.maxSeconds * 1000;
  const report = emptyDocumentReport();
  report.considered = options.refs.length;

  // 1. What needs asking for: not held, and either never tried or due.
  const due: AttachmentRef[] = [];
  for (const ref of options.refs) {
    const holder = await writer.holds('Binary', ref.binaryId);
    if (holder === 'elsewhere') {
      // Another connected source holds a Binary under this id. It may be another provider's
      // document that happens to share it, so it is neither taken for ours nor written over.
      report.collisions++;
      if (statuses.get(ref.binaryId)?.state !== 'unavailable') {
        const status: DocumentStatus = { binaryId: ref.binaryId, owner: ref.owner, state: 'unavailable', reason: `another connected source already holds Binary/${ref.binaryId}`, httpStatus: 0, attempts: 0, lastAttemptAt: now, nextAttemptAt: now + UNAVAILABLE_RETRY_SECONDS, sizeBytes: 0, contentType: ref.contentType ?? '' };
        await options.saveStatus(status);
        statuses.set(ref.binaryId, status);
      }
      continue;
    }
    if (holder === 'here') {
      report.alreadyHeld++;
      const known = statuses.get(ref.binaryId);
      if (known?.state !== 'stored') {
        await options.saveStatus({ binaryId: ref.binaryId, owner: ref.owner, state: 'stored', reason: '', httpStatus: 0, attempts: known?.attempts ?? 0, lastAttemptAt: known?.lastAttemptAt ?? now, nextAttemptAt: 0, sizeBytes: known?.sizeBytes ?? 0, contentType: known?.contentType ?? ref.contentType ?? '' });
      }
      continue;
    }
    if (isDue(ref, statuses.get(ref.binaryId), now, options.maxBytes)) due.push(ref);
    else report.waiting++;
  }
  const batch = due.slice(0, Math.max(0, options.maxDocuments));
  report.deferred = due.length - batch.length;

  // 2. Fetch them, a few at a time. The network waits in parallel; the writes are synchronous
  //    SQLite and so take turns on their own.
  let next = 0;
  let stop = '';
  let refusedInARow = 0;
  const fail = async (ref: AttachmentRef, err: AttachmentFetchError): Promise<void> => {
    const status = statusForFailure(ref, err, statuses.get(ref.binaryId), now);
    await options.saveStatus(status);
    statuses.set(ref.binaryId, status);
    report.failed[status.state as Exclude<DocumentState, 'stored'>] = (report.failed[status.state as Exclude<DocumentState, 'stored'>] ?? 0) + 1;
  };
  const worker = async (): Promise<void> => {
    for (;;) {
      if (stop !== '' || next >= batch.length) return;
      if (clock() > deadline) { stop = `ran out of time (${options.maxSeconds}s); the rest wait for the next sync`; return; }
      const ref = batch[next++]!;
      try {
        const binary = await options.fetchOne(ref);
        try {
          await writer.upsert(binary);
        } catch (err) {
          if ((err as Error).message.includes('cross-source id collision')) {
            report.collisions++;
            await fail(ref, new AttachmentFetchError('forbidden', `another connected source already holds Binary/${ref.binaryId}`));
            continue;
          }
          throw err;
        }
        report.stored++;
        refusedInARow = 0;
        const done: DocumentStatus = { binaryId: ref.binaryId, owner: ref.owner, state: 'stored', reason: '', httpStatus: 200, attempts: (statuses.get(ref.binaryId)?.attempts ?? 0) + 1, lastAttemptAt: now, nextAttemptAt: 0, sizeBytes: bytesOf(binary).length, contentType: binary.contentType ?? ref.contentType ?? '' };
        await options.saveStatus(done);
        statuses.set(ref.binaryId, done);
      } catch (err) {
        if (!(err instanceof AttachmentFetchError)) {
          // Not the provider's doing: the store failed. Say so loudly rather than mark a document bad.
          throw err;
        }
        if (err.kind === 'unauthorized') { stop = 'the provider refused the access token; reconnect the source'; return; }
        await fail(ref, err);
        refusedInARow = err.kind === 'forbidden' && report.stored === 0 ? refusedInARow + 1 : 0;
        if (refusedInARow >= WHOLESALE_REFUSALS) {
          stop = `the provider refused the first ${WHOLESALE_REFUSALS} documents (HTTP ${err.status ?? 403}); the app is probably not granted Binary read — the rest are not tried`;
          return;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, options.concurrency ?? 4) }, () => worker()));

  report.stoppedBecause = stop;
  if (stop !== '') report.deferred += Math.max(0, batch.length - next);
  return report;
}
