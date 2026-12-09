/**
 * A sync brings the documents, not only their titles (yourphr#776): the Sources manager's side of
 * it — when the pass runs, what it needs from the grant, what it reports on the job, and that
 * nothing it does can fail the sync. Synthetic records and a scripted client; no real provider.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type { Binary, Resource } from '@medplum/fhirtypes';
import { Engine } from '../../../framework/Engine.js';
import { ApiContext } from '../../../framework/ApiContext.js';
import { RecordsManager } from '../RecordsManager.js';
import { JobsManager } from '../../../framework/managers/JobsManager.js';
import { SourcesManager, grantsBinaryRead, type NewSource } from '../SourcesManager.js';
import { FakeRecordsProvider } from '../../providers/__tests__/FakeRecordsProvider.js';
import { FakeJobsProvider } from '../../../framework/providers/__tests__/FakeJobsProvider.js';
import { FakeSourcesProvider } from '../../providers/__tests__/FakeSourcesProvider.js';
import { BaseSourceClientProvider, type AuthorizationResult, type AuthorizationStart, type FetchReport, type RefreshedTokens } from '../../providers/BaseSourceClientProvider.js';
import type { ConnectedSource } from '../../providers/BaseSourcesProvider.js';
import type { RecordsWriter } from '../../providers/BaseRecordsProvider.js';
import type { SourceCapability } from '../../../sources/capability.js';
import { AttachmentFetchError, FhirHttpError, type AttachmentRef } from '../../../sources/index.js';
import { binaryResource } from '../../../sync/binary.js';
import { ConfigurationManager } from '../../../framework/ConfigurationManager.js';
import { PolicyManager } from '../../../framework/managers/PolicyManager.js';
import { FakeConfigProvider } from '../../../framework/providers/__tests__/FakeConfigProvider.js';

const NOW = 1_000_000;

/** Serves a patient's synthetic DocumentReferences, and Binaries for the ones the spec lets through. */
class DocumentClient extends BaseSourceClientProvider {
  readonly name = 'documents';
  fetchedTypes: string[] = [];
  documentsAsked: { id: string; token: string; maxBytes: number }[] = [];
  /** DocumentReferences to serve: id → attachments. */
  docRefs = new Map<string, unknown[]>([
    ['dr-1', [{ contentType: 'application/pdf', url: 'Binary/pdf-1' }]],
    ['dr-2', [{ contentType: 'text/plain', url: 'Binary/note-2' }, { contentType: 'application/pdf', url: 'Binary/pdf-2' }]],
  ]);
  failing = new Map<string, AttachmentFetchError>();
  grantedScope = '';
  async beginAuthorization(): Promise<AuthorizationStart> { throw new Error('not in this spec'); }
  async completeAuthorization(): Promise<AuthorizationResult> { throw new Error('not in this spec'); }
  async refresh(source: ConnectedSource, now: number): Promise<RefreshedTokens> {
    return { accessToken: 'fresh', refreshToken: 'rotated', expiresAt: now + 3600, tokenUrl: source.tokenUrl, scope: this.grantedScope };
  }
  capability?: SourceCapability;
  async readCapability(): Promise<{ capability?: SourceCapability; reason: string }> { return this.capability ? { capability: this.capability, reason: '' } : { reason: 'none in this spec' }; }
  async fetchEverything(): Promise<FetchReport> { throw new Error('not in this spec'); }
  tokenRefused = false;
  async fetchPages(_source: ConnectedSource, resourceType: string, _token: string, writer: RecordsWriter): Promise<FetchReport> {
    this.fetchedTypes.push(resourceType);
    if (this.tokenRefused) throw new FhirHttpError(401, 'HTTP 401');
    if (resourceType !== 'DocumentReference') return { received: 0, created: 0, updated: 0, pages: 1 };
    let created = 0;
    for (const [id, attachments] of this.docRefs) {
      const r = await writer.upsert({ resourceType: 'DocumentReference', id, status: 'current', content: attachments.map((attachment) => ({ attachment })) } as Resource);
      if (r === 'created') created++;
    }
    return { received: this.docRefs.size, created, updated: this.docRefs.size - created, pages: 1 };
  }
  async fetchDocument(_source: ConnectedSource, token: string, ref: AttachmentRef, maxBytes: number): Promise<Binary> {
    this.documentsAsked.push({ id: ref.binaryId, token, maxBytes });
    const fail = this.failing.get(ref.binaryId);
    if (fail) throw fail;
    return binaryResource({ id: ref.binaryId, contentType: ref.contentType ?? 'application/octet-stream', bytes: Buffer.from(`synthetic ${ref.binaryId}`) });
  }
}

let sourcesProvider: FakeSourcesProvider;
let recordsProvider: FakeRecordsProvider;
let client: DocumentClient;
let sources: SourcesManager;
let jobs: JobsManager;
let lines: string[];
let alice: ApiContext;

const newSource = (over: Partial<NewSource> = {}): NewSource => ({
  userId: 'alice', display: 'Synthetic clinic', fhirBaseUrl: 'https://fhir.example.org/r4', tokenUrl: 'https://fhir.example.org/token', clientId: 'cid',
  patient: 'p-1', resourceTypes: ['DocumentReference'], accessToken: 'tok', refreshToken: 'ref', expiresAt: NOW + 100_000, platformType: 'ehr', environment: 'sandbox', ...over,
});

async function boot(options: Partial<ConstructorParameters<typeof SourcesManager>[3]> = {}): Promise<void> {
  const engine = new Engine();
  sourcesProvider = new FakeSourcesProvider();
  recordsProvider = new FakeRecordsProvider();
  client = new DocumentClient();
  lines = [];
  const records = new RecordsManager(engine, recordsProvider);
  jobs = new JobsManager(engine, new FakeJobsProvider((id) => sourcesProvider.rows.get(id)?.userId));
  sources = new SourcesManager(engine, sourcesProvider, client, { maxPages: 5, log: (l) => lines.push(l), maxDocumentsPerSync: 100, ...options });
  engine.register('configuration', new ConfigurationManager(engine, new FakeConfigProvider(), { env: {} })).register('policy', new PolicyManager(engine));
  engine.register('records', records).register('jobs', jobs).register('sources', sources);
  await engine.initialize();
  alice = ApiContext.from({ username: 'alice', role: 'user' }, engine);
}

const binaries = async () => (await recordsProvider.list('alice', { resourceType: 'Binary' })).map((r) => r.id).sort();
const latestJob = async () => (await jobs.latest(1))!;

beforeEach(async () => { await boot(); });

describe('grantsBinaryRead', () => {
  it('reads the grant the way the record screens do: a Binary scope or a wildcard, v1 or v2', () => {
    for (const ok of ['patient/Binary.read', 'patient/Binary.rs', 'patient/Binary.r', 'patient/*.read', 'patient/*.rs', 'patient/*.*', 'patient/Binary.cruds', 'launch openid patient/DocumentReference.read patient/Binary.read']) {
      expect(grantsBinaryRead(ok), ok).toBe(true);
    }
    for (const no of ['patient/DocumentReference.read patient/Observation.read', 'patient/Binary.c', 'patient/Binary.u', 'openid fhirUser']) {
      expect(grantsBinaryRead(no), no).toBe(false);
    }
  });
  it('treats a server that never stated its grant as not saying no — a refusal will say so', () => {
    expect(grantsBinaryRead('')).toBe(true);
    expect(grantsBinaryRead('  ')).toBe(true);
  });
});

describe('a sync fetches the documents behind the records it stored', () => {
  it('stores each Binary, reports it on the job, and counts it by state', async () => {
    await sources.add(alice, newSource());
    await sources.syncNow(alice, 'source-1', NOW);
    expect(await binaries()).toEqual(['note-2', 'pdf-1', 'pdf-2']);
    expect((await recordsProvider.read('alice', 'Binary', 'pdf-1'))?.sourceId).toBe('source-1');
    const job = await latestJob();
    expect(job.outcome).toBe('success');
    expect(job.error).toContain('documents: 3 fetched');
    expect(lines.some((l) => l.includes('documents: 3 fetched'))).toBe(true);
    expect(await sources.documentCounts(alice, 'source-1')).toEqual({ stored: 3, retry: 0, unavailable: 0, 'too-large': 0, invalid: 0 });
  });

  it('uses the source\'s own token, and the instance\'s size limit', async () => {
    await boot({ maxDocumentBytes: 4096, maxDocumentsPerSync: 100 });
    await sources.add(alice, newSource({ accessToken: 'the-source-token' }));
    await sources.syncNow(alice, 'source-1', NOW);
    expect(client.documentsAsked.map((d) => [d.token, d.maxBytes])).toEqual([['the-source-token', 4096], ['the-source-token', 4096], ['the-source-token', 4096]]);
  });

  it('a re-sync fetches nothing that is already stored, and stores nothing twice', async () => {
    await sources.add(alice, newSource());
    await sources.syncNow(alice, 'source-1', NOW);
    client.documentsAsked.length = 0;
    await sources.syncNow(alice, 'source-1', NOW + 900);
    expect(client.documentsAsked).toEqual([]);
    expect(await binaries()).toEqual(['note-2', 'pdf-1', 'pdf-2']);
    expect((await latestJob()).error).toContain('3 already held');
  });

  it('picks up a document the provider adds later, and only that one', async () => {
    await sources.add(alice, newSource());
    await sources.syncNow(alice, 'source-1', NOW);
    client.docRefs.set('dr-3', [{ contentType: 'application/pdf', url: 'Binary/pdf-3' }]);
    client.documentsAsked.length = 0;
    await sources.syncNow(alice, 'source-1', NOW + 900);
    expect(client.documentsAsked.map((d) => d.id)).toEqual(['pdf-3']);
  });

  it('gets the documents of records stored before this existed — no re-import needed', async () => {
    const s = await sources.add(alice, newSource());
    await recordsProvider.writer('alice', `source-${s.id}`).upsert({ resourceType: 'DocumentReference', id: 'old-1', status: 'current', content: [{ attachment: { contentType: 'application/pdf', url: 'Binary/old-pdf' } }] } as Resource);
    client.docRefs.clear();
    await sources.syncNow(alice, 'source-1', NOW);
    expect(await binaries()).toEqual(['old-pdf']);
  });

  it('keeps an attachment that already carries its own data, and does not fetch it', async () => {
    client.docRefs.set('dr-inline', [{ contentType: 'text/plain', data: Buffer.from('synthetic inline').toString('base64') }]);
    await sources.add(alice, newSource());
    await sources.syncNow(alice, 'source-1', NOW);
    expect(client.documentsAsked.map((d) => d.id).sort()).toEqual(['note-2', 'pdf-1', 'pdf-2']);
  });

  it('one document named by several records is fetched once', async () => {
    client.docRefs.set('dr-dup', [{ contentType: 'application/pdf', url: 'Binary/pdf-1' }]);
    await sources.add(alice, newSource());
    await sources.syncNow(alice, 'source-1', NOW);
    expect(client.documentsAsked.filter((d) => d.id === 'pdf-1')).toHaveLength(1);
  });

  it('says what it would not follow — another host, a bundle-local reference — rather than dropping it', async () => {
    client.docRefs.set('dr-away', [{ contentType: 'application/pdf', url: 'https://elsewhere.example.net/Binary/x' }, { url: 'urn:uuid:abc' }]);
    await sources.add(alice, newSource());
    await sources.syncNow(alice, 'source-1', NOW);
    const detail = (await latestJob()).error;
    expect(detail).toContain('1 not followed');
    expect(detail).toContain('not the provider\'s FHIR server');
    expect(detail).toContain('bundle-local');
    expect(client.documentsAsked.map((d) => d.id)).not.toContain('x');
  });
});

describe('a document can never fail the sync', () => {
  it('a refused document is recorded and the rest are kept; the job still succeeds', async () => {
    client.failing.set('pdf-2', new AttachmentFetchError('forbidden', 'HTTP 403: insufficient_scope', 403));
    await sources.add(alice, newSource());
    await sources.syncNow(alice, 'source-1', NOW);
    expect(await binaries()).toEqual(['note-2', 'pdf-1']);
    const job = await latestJob();
    expect(job.outcome).toBe('success');
    expect(job.error).toContain('1 unavailable from the provider');
    expect(await sources.documentCounts(alice, 'source-1')).toMatchObject({ stored: 2, unavailable: 1 });
  });

  it('a failure to store is a note on the job, not a failed sync, and what was stored stays', async () => {
    await sources.add(alice, newSource());
    const real = recordsProvider.writer.bind(recordsProvider);
    let n = 0;
    recordsProvider.writer = (userId: string, sourceId: string) => {
      const w = real(userId, sourceId);
      return { ...w, upsert: async (r) => { if (r.resourceType === 'Binary' && ++n === 2) throw new Error('database is locked'); return w.upsert(r); } };
    };
    await sources.syncNow(alice, 'source-1', NOW);
    const job = await latestJob();
    expect(job.outcome).toBe('success');
    expect(job.error).toContain('the pass stopped (database is locked)');
    expect((await binaries()).length).toBeGreaterThanOrEqual(1);
  });

  it('a token refused while fetching documents ends the pass with a note; the sync\'s own result stands', async () => {
    await boot({ maxDocumentsPerSync: 100, documentConcurrency: 1 });
    client.failing.set('pdf-1', new AttachmentFetchError('unauthorized', 'HTTP 401', 401));
    await sources.add(alice, newSource());
    await sources.syncNow(alice, 'source-1', NOW);
    const job = await latestJob();
    expect(job.outcome).toBe('success');
    expect(job.error).toContain('refused the access token');
    expect(await binaries()).toEqual([]);
    expect(await sources.documentCounts(alice, 'source-1')).toMatchObject({ stored: 0, retry: 0, unavailable: 0 });
  });

  it('no documents are asked for when the sync itself ended on a refused token', async () => {
    client.tokenRefused = true;
    await sources.add(alice, newSource());
    await expect(sources.syncNow(alice, 'source-1', NOW)).rejects.toMatchObject({ status: 502 });
    expect(client.documentsAsked).toEqual([]);
  });
});

describe('what the operator and the grant decide', () => {
  it('a budget of 0 — or none — leaves the records as metadata, as before', async () => {
    await boot({ maxDocumentsPerSync: 0 });
    await sources.add(alice, newSource());
    await sources.syncNow(alice, 'source-1', NOW);
    expect(client.documentsAsked).toEqual([]);
    expect((await latestJob()).error).not.toContain('documents');

    await boot({ maxDocumentsPerSync: undefined });
    await sources.add(alice, newSource());
    await sources.syncNow(alice, 'source-1', NOW);
    expect(client.documentsAsked).toEqual([]);
  });

  it('a grant with no Binary read is said so, once, and no document is asked for', async () => {
    await sources.add(alice, newSource({ grantedScopes: 'patient/DocumentReference.read patient/Observation.read' }));
    await sources.syncNow(alice, 'source-1', NOW);
    expect(client.documentsAsked).toEqual([]);
    expect((await latestJob()).error).toContain('the grant does not include Binary read');
    expect(await binaries()).toEqual([]);
  });

  it('a grant that restates itself with Binary on a refresh lets the refused documents be asked again at once', async () => {
    client.failing.set('pdf-1', new AttachmentFetchError('forbidden', 'HTTP 403: insufficient_scope', 403));
    await sources.add(alice, newSource({ expiresAt: NOW + 100_000 }));
    await sources.syncNow(alice, 'source-1', NOW);
    expect(await binaries()).toEqual(['note-2', 'pdf-2']);

    client.failing.clear();
    client.grantedScope = 'patient/DocumentReference.read patient/Binary.read';
    await sourcesProvider.updateTokens(1, 'tok', 'ref', NOW + 100); // near expiry: this sync refreshes
    await sources.syncNow(alice, 'source-1', NOW + 200);
    expect(await binaries()).toEqual(['note-2', 'pdf-1', 'pdf-2']);
  });

  it('never searches for Binary by patient — it is read by id from an attachment, whatever the scope says', async () => {
    await sources.add(alice, newSource({ resourceTypes: ['DocumentReference', 'Binary'] }));
    await sources.syncNow(alice, 'source-1', NOW);
    expect(client.fetchedTypes).toEqual(['DocumentReference']);
  });

  it('works through a backlog over several syncs, a budget at a time', async () => {
    await boot({ maxDocumentsPerSync: 2, documentConcurrency: 1 });
    await sources.add(alice, newSource());
    await sources.syncNow(alice, 'source-1', NOW);
    expect(await binaries()).toHaveLength(2);
    expect((await latestJob()).error).toContain('1 left for the next sync');
    await sources.syncNow(alice, 'source-1', NOW + 900);
    expect(await binaries()).toHaveLength(3);
  });

  it('does not run for an upload or a device: nobody fetches from those', async () => {
    const manual = await sources.add(alice, newSource({ platformType: 'manual', fhirBaseUrl: '' }));
    await sources.syncNow(alice, `source-${manual.id}`, NOW);
    expect(client.documentsAsked).toEqual([]);
  });
});
