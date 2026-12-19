/**
 * Debug-only source probes: when yourphr.debug.source-probe.enabled is on, a source's owner can ask
 * its FHIR server one read-only GET with the source's token (`debug-probe`) and read why each
 * document was not fetched (`debug-documents`), to find out what a provider will serve. The token
 * never goes to another host. Synthetic records only.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type { Binary } from '@medplum/fhirtypes';
import { Engine } from '../../../framework/Engine.js';
import { ApiContext } from '../../../framework/ApiContext.js';
import { RecordsManager } from '../RecordsManager.js';
import { JobsManager } from '../../../framework/managers/JobsManager.js';
import { SourcesManager, probeShape, probeUrl, type NewSource } from '../SourcesManager.js';
import { FakeRecordsProvider } from '../../providers/__tests__/FakeRecordsProvider.js';
import { FakeJobsProvider } from '../../../framework/providers/__tests__/FakeJobsProvider.js';
import { FakeSourcesProvider } from '../../providers/__tests__/FakeSourcesProvider.js';
import { BaseSourceClientProvider, type AuthorizationResult, type AuthorizationStart, type FetchReport, type RefreshedTokens } from '../../providers/BaseSourceClientProvider.js';
import type { ConnectedSource } from '../../providers/BaseSourcesProvider.js';
import { ConfigurationManager } from '../../../framework/ConfigurationManager.js';
import { PolicyManager } from '../../../framework/managers/PolicyManager.js';
import { FakeConfigProvider } from '../../../framework/providers/__tests__/FakeConfigProvider.js';
import { accessCategoryFor } from '../../../account/index.js';

const NOW = 1_000_000;
const BASE = 'https://fhir.example.org/r4';

/** Answers a probe with a JSON bundle, or a PNG for a Binary, and remembers what it was asked. */
class ProbeClient extends BaseSourceClientProvider {
  readonly name = 'probe';
  asked: { url: string; accept: string }[] = [];
  async beginAuthorization(): Promise<AuthorizationStart> { throw new Error('not in this spec'); }
  async completeAuthorization(): Promise<AuthorizationResult> { throw new Error('not in this spec'); }
  async refresh(source: ConnectedSource, now: number): Promise<RefreshedTokens> {
    return { accessToken: 'fresh', refreshToken: 'rotated', expiresAt: now + 3600, tokenUrl: source.tokenUrl, scope: '' };
  }
  async readCapability(): Promise<{ reason: string }> { return { reason: 'none in this spec' }; }
  async fetchEverything(): Promise<FetchReport> { throw new Error('not in this spec'); }
  async fetchPages(): Promise<FetchReport> { return { received: 0, created: 0, updated: 0, pages: 1 }; }
  async fetchDocument(): Promise<Binary> { throw new Error('not in this spec'); }
  override async probe(_source: ConnectedSource, _token: string, url: string, accept = 'application/fhir+json'): Promise<{ status: number; contentType: string; body: Buffer }> {
    this.asked.push({ url, accept });
    if (url.includes('/Binary/')) return { status: 200, contentType: 'image/png', body: Buffer.from([0x89, 0x50, 0x4e, 0x47]) };
    return { status: 200, contentType: 'application/fhir+json', body: Buffer.from(JSON.stringify({ resourceType: 'Bundle', total: 0, entry: [] })) };
  }
}

let client: ProbeClient;
let sources: SourcesManager;
let engine: Engine;
let alice: ApiContext;
let logged: string[];

const newSource = (over: Partial<NewSource> = {}): NewSource => ({
  userId: 'alice', display: 'Synthetic clinic', fhirBaseUrl: BASE, tokenUrl: 'https://fhir.example.org/token', clientId: 'cid',
  patient: 'p-1', resourceTypes: ['Encounter'], accessToken: 'tok', refreshToken: 'ref', expiresAt: NOW + 100_000, platformType: 'ehr', environment: 'sandbox', ...over,
});

async function boot(debugProbes: boolean): Promise<void> {
  engine = new Engine();
  client = new ProbeClient();
  const sourcesProvider = new FakeSourcesProvider();
  const records = new RecordsManager(engine, new FakeRecordsProvider());
  const jobs = new JobsManager(engine, new FakeJobsProvider((id) => sourcesProvider.rows.get(id)?.userId));
  logged = [];
  sources = new SourcesManager(engine, sourcesProvider, client, { maxPages: 5, debugProbes: () => debugProbes, log: (l) => logged.push(l) });
  engine.register('configuration', new ConfigurationManager(engine, new FakeConfigProvider(), { env: {} })).register('policy', new PolicyManager(engine));
  engine.register('records', records).register('jobs', jobs).register('sources', sources);
  await engine.initialize();
  alice = ApiContext.from({ username: 'alice', role: 'user' }, engine);
  await sources.add(alice, newSource());
}

beforeEach(async () => { await boot(true); });

describe('debug probes of a source', () => {
  it('keep the token on the source\'s own FHIR server', () => {
    expect(probeUrl(BASE, 'DocumentReference?patient=p-1&_count=5')).toBe(`${BASE}/DocumentReference?patient=p-1&_count=5`);
    expect(probeUrl(`${BASE}/`, `${BASE}/Binary/b-1`)).toBe(`${BASE}/Binary/b-1`);
    expect(probeUrl(BASE, 'https://other.example.org/r4/Binary/b-1')).toBeUndefined();
    expect(probeUrl(BASE, 'https://fhir.example.org/r4x/Binary/b-1')).toBeUndefined();
    expect(probeUrl(BASE, '/r4/Binary/b-1')).toBeUndefined();
    expect(probeUrl(BASE, 'Binary/../../token')).toBeUndefined();
    expect(probeUrl(BASE, '')).toBeUndefined();
  });

  it('refuse traversal the URL parser would resolve: backslashes, encoded dots and separators', () => {
    // WHATWG URL turns `\` into `/` and resolves `..`: each of these would otherwise reach /token.
    for (const target of [
      'Binary/..\\..\\token', 'Binary\\..\\..\\token', '\\\\other.example.org/x', `${BASE}/Binary/..\\..\\token`,
      'Binary/%2e%2e/%2e%2e/token', 'Binary/%2E%2E%2F%2E%2E%2Ftoken', 'Binary/.%2e/token', 'Binary%2f..%2f..%2ftoken', 'Binary%5c..%5ctoken',
      `${BASE}/../token`, './Binary/b-1', 'https://user:pass@fhir.example.org/r4/Binary/b-1', 'https://fhir.example.org:8443/r4/Binary/b-1',
      'http://fhir.example.org/r4/Binary/b-1', 'https://FHIR.example.org/token',
    ]) {
      expect([target, probeUrl(BASE, target)]).toEqual([target, undefined]);
    }
    for (const target of ['Binary/..\\..\\token', 'Binary/%2e%2e/%2e%2e/token']) {
      const url = probeUrl(BASE, target);
      if (url) expect(new URL(url).pathname.startsWith('/r4/')).toBe(true); // belt and braces
    }
  });

  it('accept what a probe legitimately needs, normalized', () => {
    expect(probeUrl(BASE, 'Organization?ah-practice=Organization%2Fa-1.Practice-1')).toBe(`${BASE}/Organization?ah-practice=Organization%2Fa-1.Practice-1`);
    expect(probeUrl(BASE, 'Binary/b-1#frag')).toBe(`${BASE}/Binary/b-1`);
    expect(probeUrl('https://FHIR.Example.org/r4/', 'metadata')).toBe('https://fhir.example.org/r4/metadata');
    expect(probeUrl(BASE, 'Patient/p-1/$everything?_count=5')).toBe(`${BASE}/Patient/p-1/$everything?_count=5`);
  });

  it('show in the patient\'s access log as a FHIR read; the document states are not record content', () => {
    expect(accessCategoryFor('/api/secure/source/source-1/debug-probe')).toBe('Records (FHIR)');
    expect(accessCategoryFor('/api/secure/source/source-1/debug-documents')).toBeUndefined();
  });

  it('log the shape of what was asked, never its ids or query', async () => {
    expect(probeShape(BASE, `${BASE}/DocumentReference?patient=p-1&family=Synthetic`)).toBe('DocumentReference?…');
    expect(probeShape(`${BASE}/`, `${BASE}/Binary/b-1`)).toBe('Binary/:id');
    expect(probeShape(BASE, `${BASE}/Patient/p-1/$everything?_count=5`)).toBe('Patient/:id/:id?…');
    expect(probeShape(BASE, `${BASE}/metadata`)).toBe('metadata');
    await sources.debugProbe(alice, 'source-1', 'DocumentReference?patient=p-1&family=Synthetic', '', NOW);
    await sources.debugProbe(alice, 'source-1', 'Binary/b-1', 'image/png', NOW);
    const lines = logged.filter((l) => l.startsWith('debug-probe:'));
    expect(lines).toEqual(['debug-probe: alice GET DocumentReference?… -> 200 (46 bytes)', 'debug-probe: alice GET Binary/:id -> 200 (4 bytes)']);
    expect(lines.join('\n')).not.toMatch(/p-1|Synthetic|b-1|source-1|fhir\.example/);
  });

  it('are off unless configured', async () => {
    await boot(false);
    await expect(sources.debugProbe(alice, 'source-1', 'metadata', '', NOW)).rejects.toThrow(/source probes are off/);
    await expect(sources.debugDocuments(alice, 'source-1')).rejects.toThrow(/source probes are off/);
    expect(client.asked).toEqual([]);
  });

  it('are the source owner\'s only', async () => {
    const bob = ApiContext.from({ username: 'bob', role: 'admin' }, engine);
    expect(await sources.debugProbe(bob, 'source-1', 'metadata', '', NOW)).toBeUndefined(); // not his source
    expect(await sources.debugDocuments(bob, 'source-1')).toBeUndefined();
    expect(client.asked).toEqual([]);
  });

  it('hand back the provider\'s answer, as text or base64', async () => {
    const json = await sources.debugProbe(alice, 'source-1', 'DocumentReference?patient=p-1', '', NOW);
    expect(json).toMatchObject({ url: `${BASE}/DocumentReference?patient=p-1`, status: 200, content_type: 'application/fhir+json', body: expect.stringContaining('"Bundle"') });
    const png = await sources.debugProbe(alice, 'source-1', 'Binary/b-1', 'image/png', NOW);
    expect(png).toMatchObject({ status: 200, content_type: 'image/png', bytes: 4, body_base64: 'iVBORw==' });
    expect(client.asked.map((a) => a.accept)).toEqual(['application/fhir+json', 'image/png']);
    expect(await sources.debugDocuments(alice, 'source-1')).toEqual([]);
  });

  it('refuse another host, an expired token, and an unknown source', async () => {
    await expect(sources.debugProbe(alice, 'source-1', 'https://other.example.org/x', '', NOW)).rejects.toThrow(/not a path or URL under/);
    await expect(sources.debugProbe(alice, 'source-1', 'metadata', '', NOW + 200_000)).rejects.toThrow(/sync the source first/);
    expect(await sources.debugProbe(alice, 'source-9', 'metadata', '', NOW)).toBeUndefined();
    expect(client.asked).toEqual([]);
  });
});
