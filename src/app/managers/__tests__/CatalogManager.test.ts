import type { Binary } from '@medplum/fhirtypes';
import { beforeEach, describe, expect, it } from 'vitest';
import type { SourceCapability } from '../../../sources/capability.js';
import { Engine } from '../../../framework/Engine.js';
import { ApiContext } from '../../../framework/ApiContext.js';
import { ConfigurationManager } from '../../../framework/ConfigurationManager.js';
import { PolicyManager } from '../../../framework/managers/PolicyManager.js';
import { FakeConfigProvider } from '../../../framework/providers/__tests__/FakeConfigProvider.js';
import { UsersManager } from '../../../framework/managers/UsersManager.js';
import { PasswordAuthProvider } from '../../../framework/providers/PasswordAuthProvider.js';
import { FakeUsersProvider } from '../../../framework/providers/__tests__/FakeUsersProvider.js';
import { JobsManager } from '../../../framework/managers/JobsManager.js';
import { FakeJobsProvider } from '../../../framework/providers/__tests__/FakeJobsProvider.js';
import { RecordsManager } from '../RecordsManager.js';
import { FakeRecordsProvider } from '../../providers/__tests__/FakeRecordsProvider.js';
import { SourcesManager } from '../SourcesManager.js';
import { FakeSourcesProvider } from '../../providers/__tests__/FakeSourcesProvider.js';
import type { ConnectedSource } from '../../providers/BaseSourcesProvider.js';
import { CatalogManager, type CatalogWrite } from '../CatalogManager.js';
import { FakeCatalogProvider } from '../../providers/__tests__/FakeCatalogProvider.js';
import { BaseSourceClientProvider, NullSourceClientProvider, SourceClientError, type AuthorizationResult, type AuthorizationStart, type FetchReport, type RefreshedTokens, type SmartApp } from '../../providers/BaseSourceClientProvider.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** A scripted SMART client: records what it was asked, answers what the spec set. */
class ScriptedClient extends BaseSourceClientProvider {
  readonly name = 'scripted';
  apps: SmartApp[] = [];
  redirects: string[] = [];
  exchanges: { code: string; verifier: string }[] = [];
  failDiscovery = false;
  failExchange = false;
  patient = 'p-123';
  async beginAuthorization(app: SmartApp, redirectUri: string): Promise<AuthorizationStart> {
    this.apps.push(app);
    this.redirects.push(redirectUri);
    if (this.failDiscovery) throw new SourceClientError('discovery', 'SMART discovery failed: no .well-known');
    return { authorizeUrl: `${app.authorizeUrlOverride || 'https://idp.example.org/authorize'}?client_id=${app.clientId}`, state: 'st', codeVerifier: 'ver' };
  }
  async completeAuthorization(app: SmartApp, redirectUri: string, code: string, codeVerifier: string): Promise<AuthorizationResult> {
    this.apps.push(app);
    this.redirects.push(redirectUri);
    this.exchanges.push({ code, verifier: codeVerifier });
    if (this.failDiscovery) throw new SourceClientError('discovery', 'SMART discovery failed: no .well-known');
    if (this.failExchange) throw new SourceClientError('exchange', 'token exchange failed: HTTP 400');
    return { tokenUrl: 'https://idp.example.org/token', accessToken: 'at', refreshToken: 'rt', expiresAt: 2_000, patient: this.patient, scope: this.grantedScope };
  }
  /** The secret each refresh was handed (yourphr#872). */
  refreshSecrets: (string | undefined)[] = [];
  /** The token auth method each refresh was handed (yourphr#1050). */
  refreshMethods: (string | undefined)[] = [];
  /** The catalog entry's environment each refresh was handed (yourphr#1050): it picks the signing key. */
  refreshEnvironments: (string | undefined)[] = [];
  async refresh(source: ConnectedSource, now: number, clientSecret?: string, tokenAuthMethod?: string, environment?: string): Promise<RefreshedTokens> {
    this.refreshEnvironments.push(environment);
    this.refreshSecrets.push(clientSecret);
    this.refreshMethods.push(tokenAuthMethod);
    return { accessToken: 'fresh', refreshToken: 'rotated', expiresAt: now + 3600, tokenUrl: source.tokenUrl || 'https://idp.example.org/token', scope: '' };
  }
  capability?: SourceCapability;
  /** What the token response states as GRANTED (yourphr#757); '' is a server that omits the field. */
  grantedScope = '';
  async readCapability(): Promise<{ capability?: SourceCapability; reason: string }> { return this.capability ? { capability: this.capability, reason: '' } : { reason: 'no statement in this spec' }; }
  async fetchEverything(): Promise<FetchReport> { return { received: 0, created: 0, updated: 0 }; }
  async fetchDocument(): Promise<Binary> { throw new Error('not in this spec'); }
  async fetchPages(): Promise<FetchReport> { return { received: 0, created: 0, updated: 0 }; }
}

const PROD: CatalogWrite = { display: 'Big Hospital', environment: 'production', fhirBaseUrl: 'https://fhir.example.org/r4', scopes: 'patient/Condition.read patient/Observation.read', clientId: 'cid', clientSecret: 'the-secret', enabled: true };
const SANDBOX: CatalogWrite = { display: 'Sandbox', environment: 'sandbox', fhirBaseUrl: 'https://sandbox.example.org/r4', scopes: 'patient/*.read', clientId: 'sb', enabled: true };

let dir: string;
let engine: Engine;
let provider: FakeCatalogProvider;
let client: ScriptedClient;
let users: UsersManager;
let catalog: CatalogManager;
let sourcesProvider: FakeSourcesProvider;
let lines: string[];
let admin: ApiContext;
let alice: ApiContext;
let seed: ApiContext;

async function boot(sourceClient: BaseSourceClientProvider): Promise<void> {
  engine = new Engine();
  provider = new FakeCatalogProvider();
  sourcesProvider = new FakeSourcesProvider();
  lines = [];
  users = new UsersManager(engine, new FakeUsersProvider(), new PasswordAuthProvider());
  engine.register('configuration', new ConfigurationManager(engine, new FakeConfigProvider())).register('policy', new PolicyManager(engine))
    .register('users', users)
    .register('records', new RecordsManager(engine, new FakeRecordsProvider()))
    .register('jobs', new JobsManager(engine, new FakeJobsProvider()))
    .register('sources', new SourcesManager(engine, sourcesProvider, sourceClient, { maxPages: 1 }));
  catalog = new CatalogManager(engine, provider, sourceClient, { log: (l) => lines.push(l) });
  engine.register('catalog', catalog);
  await engine.initialize();
  admin = ApiContext.from({ username: 'root', role: 'admin' }, engine);
  alice = ApiContext.from({ username: 'alice', role: 'user' }, engine);
  seed = ApiContext.system('seed', 'seed', engine);
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'spike-catalog-spec-'));
  client = new ScriptedClient();
  await boot(client);
});

describe('CatalogManager — the admin curates', () => {
  it('boots after users and sources and initialises its provider', () => {
    expect(engine.registered.slice(-2)).toEqual(['sources', 'catalog']);
    expect(provider.initialized).toBe(true);
  });

  it('management is the admin\'s (or a named system principal\'s); a member is refused with Go\'s message', async () => {
    await expect(catalog.list(alice)).rejects.toMatchObject({ status: 403, message: 'admin role required to manage the provider catalog' });
    await expect(catalog.create(alice, {})).rejects.toMatchObject({ status: 403 });
    expect((await catalog.createEntry(seed, SANDBOX)).id).toBe(1);
    expect(await catalog.entries(seed)).toHaveLength(1);
  });

  it('creates from Go\'s body, requires the three fields, and never serialises the secret', async () => {
    await expect(catalog.create(admin, { display: 'X' })).rejects.toMatchObject({ status: 400, message: 'display, api_endpoint_base_url, and client_id are required' });
    const created = await catalog.create(admin, { display: ' Big Hospital ', environment: 'production', api_endpoint_base_url: 'https://fhir.example.org/r4', scopes: 's', client_id: 'cid', client_secret: 'the-secret', enabled: true, consent_policy: 'SKIP', pre_connect_profile: 'Medicare' });
    expect(created).toMatchObject({ id: '1', display: 'Big Hospital', platform_type: 'ehr', has_client_secret: true, consent_policy: 'skip', pre_connect_profile: 'medicare' });
    expect(JSON.stringify(created)).not.toContain('the-secret');
    expect(await catalog.clientSecretFor(admin, 1)).toBe('the-secret');
    expect(await catalog.get(admin, '1')).toMatchObject({ display: 'Big Hospital' });
    expect(await catalog.get(admin, 'nope')).toBeUndefined();
  });

  it('an update omitting the secret PRESERVES the stored one, and keeps what the body does not say', async () => {
    await catalog.createEntry(admin, PROD);
    const updated = await catalog.update(admin, '1', { scopes: 'patient/*.read', enabled: false });
    expect(updated).toMatchObject({ scopes: 'patient/*.read', enabled: false, display: 'Big Hospital', has_client_secret: true, client_id: 'cid' });
    expect(await catalog.clientSecretFor(admin, 1)).toBe('the-secret');
    await catalog.update(admin, '1', { client_secret: 'rotated' });
    expect(await catalog.clientSecretFor(admin, 1)).toBe('rotated');
    expect(await catalog.update(admin, '9', {})).toBeUndefined();
  });

  it('refuses what would be refused at dial time: SSRF targets, and http for a production provider', async () => {
    await expect(catalog.createEntry(admin, { ...SANDBOX, fhirBaseUrl: 'http://169.254.169.254/fhir' })).rejects.toMatchObject({ status: 400, message: expect.stringContaining('fhirBaseUrl rejected') });
    await expect(catalog.createEntry(admin, { ...PROD, fhirBaseUrl: 'http://fhir.example.org/r4' })).rejects.toMatchObject({ status: 400, message: 'fhirBaseUrl must be https for a production provider' });
    await expect(catalog.createEntry(admin, { ...PROD, authorizeUrlOverride: 'http://fhir.example.org/authorize' })).rejects.toMatchObject({ status: 400, message: 'authorizeUrlOverride must be https for a production provider' });
    expect(await catalog.entries(admin)).toEqual([]);
  });

  it('removes by public id; connectable is enabled PRODUCTION for a real account and enabled SANDBOX for a test account (yourphr#919)', async () => {
    await catalog.createEntry(admin, PROD);
    await catalog.createEntry(admin, SANDBOX);
    await catalog.createEntry(admin, { ...PROD, display: 'Off', enabled: false });
    const tester = ApiContext.from({ username: 'tester', role: 'user', isTest: true }, engine);
    expect((await catalog.connectable(tester)).map((e) => e['display'])).toEqual(['Sandbox']);
    expect((await catalog.connectable(tester))[0]).toMatchObject({ environment: 'sandbox' });
    // The admin is a real account like any other: no sandbox from it.
    expect((await catalog.connectable(admin)).map((e) => e['display'])).toEqual(['Big Hospital']);
    expect((await catalog.connectable(alice)).map((e) => e['display'])).toEqual(['Big Hospital']);
    expect((await catalog.connectable(alice))[0]).toMatchObject({ id: '1', requires_user_consent: true, pre_connect_profile: 'generic', medicare_class: false, environment: 'production' });
    expect(await catalog.remove(admin, '2')).toBe(true);
    expect(await catalog.remove(admin, '2')).toBe(false);
    expect((await catalog.list(admin)).map((e) => e['display'])).toEqual(['Big Hospital', 'Off']);
  });

  it('seeds provision-then-preserve: creates missing, fills empty credentials, never clobbers an edit, skips a bad seed with a log line', async () => {
    await catalog.seed([SANDBOX, { ...PROD, clientId: '', clientSecret: '' }, { ...SANDBOX, display: 'Evil', fhirBaseUrl: 'http://10.0.0.1/fhir' }]);
    expect((await catalog.entries(admin)).map((e) => [e.display, e.clientId])).toEqual([['Big Hospital', ''], ['Sandbox', 'sb']]);
    expect(lines.some((l) => l.startsWith('catalog seed "Evil" skipped'))).toBe(true);
    const idOf = async (display: string): Promise<number> => (await catalog.entries(admin)).find((e) => e.display === display)!.id;
    await catalog.updateEntry(admin, await idOf('Sandbox'), { ...SANDBOX, scopes: 'edited-by-admin' });
    await catalog.seed([{ ...SANDBOX, scopes: 'from-seed', clientId: 'new' }, { ...PROD, clientId: 'filled', clientSecret: 'filled-secret' }]);
    const after = await catalog.entries(admin);
    expect(after.find((e) => e.display === 'Sandbox')).toMatchObject({ scopes: 'edited-by-admin', clientId: 'sb' });
    expect(after.find((e) => e.display === 'Big Hospital')).toMatchObject({ clientId: 'filled', hasClientSecret: true, enabled: true });
    expect(await catalog.clientSecretFor(admin, await idOf('Big Hospital'))).toBe('filled-secret');
  });

  it('legacy import is the migration principal\'s alone, one-way, reporting rejections by reason', async () => {
    await catalog.createEntry(admin, PROD);
    const legacy: CatalogWrite[] = [PROD, SANDBOX, { ...SANDBOX, display: 'Weird', environment: 'staging' as 'sandbox' }, { ...SANDBOX, display: 'Loopback', fhirBaseUrl: 'http://127.0.0.1:9999/fhir' }];
    await expect(catalog.importLegacy(admin, legacy)).rejects.toMatchObject({ status: 403 });
    const migration = ApiContext.system('migration', 'migration', engine);
    const report = await catalog.importLegacy(migration, legacy);
    expect(report.imported).toEqual(['Sandbox']);
    expect(report.skippedExisting).toEqual(['Big Hospital']);
    expect(report.rejected.map((r) => r.display)).toEqual(['Weird', 'Loopback']);
    // A named host on a non-standard port is fine; loopback is refused whatever else is passed (yourphr#898/#899).
    const named = await catalog.importLegacy(migration, [{ ...SANDBOX, display: 'Lab', fhirBaseUrl: 'http://fhir.lab.test:9999/fhir' }]);
    expect(named.imported).toEqual(['Lab']);
  });
});

describe('CatalogManager — a member connects', () => {
  it('with a relay: authorize derives redirect_uri from it, connect polls the code home (yourphr#700)', async () => {
    const fetched: string[] = [];
    const relay = {
      callbackUrl: () => 'https://relay.example.org/callback',
      ready: () => true,
      fetchCode: async (state: string) => { fetched.push(state); return 'code-from-relay'; },
      resolved: () => ({}),
    } as unknown as import('../../providers/RelayProvider.js').RelayProvider;
    catalog = new CatalogManager(engine, provider, client, { log: (l) => lines.push(l), relay });
    await provider.initialize();
    await users.setConsent(alice, '2026-01-01T00:00:00Z');

    const started = await catalog.authorize(alice, '1', {});
    expect(started).toMatchObject({ redirect_uri: 'https://relay.example.org/callback', relay_poll_seconds: 55, login_wait_seconds: 240 });
    expect(client.redirects[0]).toBe('https://relay.example.org/callback');

    const r = await catalog.connect(alice, '1', { code_verifier: 'v', state: 'st-9' });
    expect(fetched).toEqual(['st-9']);
    expect(client.exchanges[0]).toEqual({ code: 'code-from-relay', verifier: 'v' });
    expect(client.redirects[1]).toBe('https://relay.example.org/callback'); // derived for the exchange too
    expect(r.source).toMatchObject({ user_id: 'alice' });
  });

  it('with a relay: a poll timeout surfaces retryably, and no source is created', async () => {
    const relay = {
      callbackUrl: () => 'https://relay.example.org/callback',
      ready: () => true,
      fetchCode: async () => { const { ApiError } = await import('../../../framework/ApiContext.js'); throw new ApiError(504, 'timed out waiting for the authorization code', { error_code: 'relay_poll_timeout' }); },
      resolved: () => ({}),
    } as unknown as import('../../providers/RelayProvider.js').RelayProvider;
    catalog = new CatalogManager(engine, provider, client, { log: (l) => lines.push(l), relay });
    await provider.initialize();
    await users.setConsent(alice, '2026-01-01T00:00:00Z');
    await expect(catalog.connect(alice, '1', { code_verifier: 'v', state: 'st' }))
      .rejects.toMatchObject({ status: 504, extra: { error_code: 'relay_poll_timeout' } });
    expect(await sourcesProvider.list()).toHaveLength(0);
  });

  beforeEach(async () => {
    await catalog.createEntry(admin, { ...PROD, authorizeUrlOverride: 'https://override.example.org/authorize' });
    await catalog.createEntry(admin, { ...PROD, display: 'Off', enabled: false });
  });

  it('the wrong kind of provider is refused at both steps, whichever way round (yourphr#919)', async () => {
    await catalog.createEntry(admin, SANDBOX); // id 3
    const tester = ApiContext.from({ username: 'tester', role: 'user', isTest: true }, engine);
    await users.setConsent(alice, '2026-01-01T00:00:00Z');
    for (const [ctx, id] of [[tester, '1'], [alice, '3'], [admin, '3']] as const) {
      await expect(catalog.authorize(ctx, id, { redirect_uri: 'https://app/cb' })).rejects.toMatchObject({ status: 403, extra: { error_code: 'test_account_mismatch' } });
      await expect(catalog.connect(ctx, id, { code_verifier: 'v', code: 'c', redirect_uri: 'https://app/cb' })).rejects.toMatchObject({ status: 403, extra: { error_code: 'test_account_mismatch' } });
    }
    expect(await sourcesProvider.list()).toHaveLength(0);
    expect(await catalog.authorize(tester, '3', { redirect_uri: 'https://app/cb' })).toMatchObject({ redirect_uri: 'https://app/cb' });
  });

  it('authorize needs an enabled entry and a redirect_uri (no relay here), then answers Go\'s shape from the client', async () => {
    await expect(catalog.authorize(alice, '2', { redirect_uri: 'https://app/cb' })).rejects.toMatchObject({ status: 404, message: 'no such enabled catalog entry' });
    await expect(catalog.authorize(alice, '1', {})).rejects.toMatchObject({ status: 501 });
    const started = await catalog.authorize(alice, '1', { redirect_uri: ' https://app/cb ' });
    expect(started).toEqual({ authorize_url: 'https://override.example.org/authorize?client_id=cid', state: 'st', code_verifier: 'ver', redirect_uri: 'https://app/cb', relay_poll_seconds: 55, login_wait_seconds: 240 });
    expect(client.apps[0]).toMatchObject({ clientId: 'cid', clientSecret: 'the-secret', scopes: ['patient/Condition.read', 'patient/Observation.read'] });
    client.failDiscovery = true;
    await expect(catalog.authorize(alice, '1', { redirect_uri: 'https://app/cb' })).rejects.toMatchObject({ status: 502, message: 'SMART discovery failed: no .well-known' });
  });

  it('connect gates on the legal consent when the policy requires it, with Go\'s error code', async () => {
    await expect(catalog.connect(alice, '1', { code_verifier: 'v', code: 'c', redirect_uri: 'https://app/cb' }))
      .rejects.toMatchObject({ status: 403, extra: { error_code: 'legal_consent_required' } });
    await users.setConsent(alice, '2026-01-01T00:00:00Z');
    const r = await catalog.connect(alice, '1', { code_verifier: 'v', code: 'c', redirect_uri: 'https://app/cb' });
    expect(r.data).toEqual({ status: 'import_started' });
    expect(r.source).toMatchObject({ id: 'source-1', display: 'Big Hospital', user_id: 'alice', platform_type: 'ehr', environment: 'production', patient: 'p-123' });
    expect(sourcesProvider.rows.get(1)).toMatchObject({ accessToken: 'at', refreshToken: 'rt', expiresAt: 2_000, tokenUrl: 'https://idp.example.org/token', resourceTypes: ['Condition', 'Observation'] });
    expect(client.exchanges).toEqual([{ code: 'c', verifier: 'v' }]);
  });

  // yourphr#757: SMART requires the token response to state what was GRANTED, which can be
  // narrower than the request — Epic grants by app registration and ignores what was asked for.
  it('takes the source\'s types from the scopes the server GRANTED, not the ones requested', async () => {
    await catalog.updateEntry(admin, 1, { ...PROD, consentPolicy: 'skip' });
    client.grantedScope = 'launch/patient patient/Condition.read openid';
    await catalog.connect(alice, '1', { code_verifier: 'v', code: 'c', redirect_uri: 'https://app/cb' });
    expect(sourcesProvider.rows.get(1)).toMatchObject({ resourceTypes: ['Condition'], grantedScopes: 'launch/patient patient/Condition.read openid' });
    expect(lines.some((l) => l.includes('requested but not granted: Observation'))).toBe(true);
  });

  it('falls back to the requested types when the server states no scope, and says so — non-conformant, but not a reason to fail', async () => {
    await catalog.updateEntry(admin, 1, { ...PROD, consentPolicy: 'skip' });
    client.grantedScope = '';
    await catalog.connect(alice, '1', { code_verifier: 'v', code: 'c', redirect_uri: 'https://app/cb' });
    expect(sourcesProvider.rows.get(1)).toMatchObject({ resourceTypes: ['Condition', 'Observation'], grantedScopes: '' });
    expect(lines.some((l) => l.includes('stated no scope'))).toBe(true);
  });

  it('a skip-consent entry connects without the consent; the member\'s own display name wins when given', async () => {
    await catalog.updateEntry(admin, 1, { ...PROD, consentPolicy: 'skip' });
    const r = await catalog.connect(alice, '1', { code_verifier: 'v', code: 'c', redirect_uri: 'https://app/cb', display: 'My hospital' });
    expect(r.source).toMatchObject({ display: 'My hospital' });
  });

  it('validates the callback body in Go\'s order, and turns a client failure into a 502 the page can show', async () => {
    await users.setConsent(alice, '2026-01-01T00:00:00Z');
    await expect(catalog.connect(alice, '1', {})).rejects.toMatchObject({ status: 400, message: 'code_verifier is required' });
    await expect(catalog.connect(alice, '1', { code_verifier: 'v' })).rejects.toMatchObject({ status: 400, message: 'one of code or state is required' });
    await expect(catalog.connect(alice, '1', { code_verifier: 'v', state: 's' })).rejects.toMatchObject({ status: 501 });
    await expect(catalog.connect(alice, '1', { code_verifier: 'v', code: 'c' })).rejects.toMatchObject({ status: 400, message: 'redirect_uri is required (the one the authorization used)' });
    client.failExchange = true;
    await expect(catalog.connect(alice, '1', { code_verifier: 'v', code: 'bad', redirect_uri: 'https://app/cb' })).rejects.toMatchObject({ status: 502, message: 'token exchange failed: HTTP 400' });
    client.failExchange = false;
    client.patient = '';
    await expect(catalog.connect(alice, '1', { code_verifier: 'v', code: 'c', redirect_uri: 'https://app/cb' })).rejects.toMatchObject({ status: 502, message: expect.stringContaining('no patient id') });
    expect(sourcesProvider.rows.size).toBe(0);
  });

  it('with the Null client, authorize and connect are refused with the reason — one switch for the whole capability', async () => {
    await boot(new NullSourceClientProvider());
    await catalog.createEntry(admin, { ...PROD, consentPolicy: 'skip' });
    await expect(catalog.authorize(alice, '1', { redirect_uri: 'https://app/cb' })).rejects.toMatchObject({ status: 501, message: expect.stringContaining('sources.client.provider = null') });
    await expect(catalog.connect(alice, '1', { code_verifier: 'v', code: 'c', redirect_uri: 'https://app/cb' })).rejects.toMatchObject({ status: 501, message: expect.stringContaining('cannot be connected') });
  });

  it('backup and restore say what they are: the app database carries the rows', async () => {
    expect(await catalog.backup()).toMatchObject({ manager: 'catalog' });
    await expect(catalog.restore()).resolves.toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('reconnecting a source in place (yourphr#705)', () => {
  const callback = { code_verifier: 'v', code: 'c', redirect_uri: 'https://app/cb' };
  /** Lets the background syncs a connect starts finish, so they do not change rows under an assertion. */
  const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 50));

  beforeEach(async () => {
    await catalog.createEntry(admin, { ...PROD, consentPolicy: 'skip' }); // id 1
    await catalog.createEntry(admin, { ...PROD, display: 'Off', enabled: false }); // id 2, same server
  });

  it('a second connect of the same provider and patient lands on the existing source: no duplicate, new tokens', async () => {
    const first = await catalog.connect(alice, '1', callback);
    expect(first.data).toEqual({ status: 'import_started' });
    client.grantedScope = 'patient/Condition.read';
    const again = await catalog.connect(alice, '1', callback);
    expect(again.data).toEqual({ status: 'reconnected' });
    expect(again.source).toMatchObject({ id: 'source-1' });
    expect(await sourcesProvider.list()).toHaveLength(1);
    // The grant is new; the source's identity is not.
    expect(sourcesProvider.rows.get(1)).toMatchObject({ resourceTypes: ['Condition'], grantedScopes: 'patient/Condition.read', display: 'Big Hospital', patient: 'p-123' });
  });

  it('a source whose app was re-registered under a new client id takes the new one, and its tokens', async () => {
    await catalog.connect(alice, '1', callback);
    await sourcesProvider.clearTokens(1); // the old client's tokens are dead
    await catalog.updateEntry(admin, 1, { ...PROD, consentPolicy: 'skip', clientId: 'cid-2' });
    await catalog.connect(alice, '1', callback);
    expect(await sourcesProvider.list()).toHaveLength(1);
    expect(sourcesProvider.rows.get(1)).toMatchObject({ clientId: 'cid-2', accessToken: 'at', refreshToken: 'rt', expiresAt: 2_000 });
  });

  it('another patient on the same server is another source; another member\'s source is never touched', async () => {
    await catalog.connect(alice, '1', callback);
    client.patient = 'p-456';
    await catalog.connect(alice, '1', callback);
    const bob = ApiContext.from({ username: 'bob', role: 'user' }, engine);
    client.patient = 'p-123';
    await catalog.connect(bob, '1', callback);
    expect((await sourcesProvider.list()).map((s) => [s.userId, s.patient])).toEqual([['alice', 'p-123'], ['alice', 'p-456'], ['bob', 'p-123']]);
  });

  it('reconnect answers the authorize step for the enabled entry serving the source, with that entry\'s id to finish on', async () => {
    await catalog.connect(alice, '1', callback);
    const r = await catalog.reconnect(alice, 'source-1', { redirect_uri: 'https://app/cb' });
    expect(r).toMatchObject({ catalog_id: '1', source_id: 'source-1', redirect_uri: 'https://app/cb', state: 'st', code_verifier: 'ver' });
    expect(String(r['authorize_url'])).toContain('client_id=cid');
  });

  it('reconnect is refused for a source that is not the caller\'s, and in plain words when no enabled entry serves it', async () => {
    await catalog.connect(alice, '1', callback);
    const bob = ApiContext.from({ username: 'bob', role: 'user' }, engine);
    await expect(catalog.reconnect(bob, 'source-1', {})).rejects.toMatchObject({ status: 404 });
    await expect(catalog.reconnect(alice, 'nope', {})).rejects.toMatchObject({ status: 404 });
    await catalog.updateEntry(admin, 1, { ...PROD, consentPolicy: 'skip', enabled: false });
    await expect(catalog.reconnect(alice, 'source-1', { redirect_uri: 'https://app/cb' }))
      .rejects.toMatchObject({ status: 409, extra: { error_code: 'no_catalog_entry' }, message: expect.stringContaining('Big Hospital cannot be reconnected') });
  });

  it('a reconnect the provider finishes for ANOTHER patient is refused, and leaves the clicked source (and the other patient source) untouched', async () => {
    await catalog.connect(alice, '1', callback); // source-1, p-123
    client.patient = 'p-456';
    await catalog.connect(alice, '1', callback); // source-2, p-456, same server
    await settle();
    const before = structuredClone([...sourcesProvider.rows.entries()]);
    client.patient = 'p-123';
    const started = await catalog.reconnect(alice, 'source-1', { redirect_uri: 'https://app/cb' });
    client.patient = 'p-456'; // the family login picked the other patient
    await expect(catalog.connect(alice, String(started['catalog_id']), { ...callback, state: started['state'] }))
      .rejects.toMatchObject({ status: 409, extra: { error_code: 'reconnect_patient_mismatch' }, message: expect.stringContaining('Big Hospital was not reconnected') });
    await settle();
    expect([...sourcesProvider.rows.entries()]).toEqual(before);
    expect(await sourcesProvider.list()).toHaveLength(2);
  });

  it('a reconnect finished for the same patient lands on the clicked source, even when another source shares its server', async () => {
    await catalog.connect(alice, '1', callback);
    client.patient = 'p-456';
    await catalog.connect(alice, '1', callback);
    client.patient = 'p-123';
    const started = await catalog.reconnect(alice, 'source-1', { redirect_uri: 'https://app/cb' });
    const done = await catalog.connect(alice, String(started['catalog_id']), { ...callback, state: started['state'] });
    expect(done.data).toEqual({ status: 'reconnected' });
    expect(done.source).toMatchObject({ id: 'source-1' });
    expect(await sourcesProvider.list()).toHaveLength(2);
  });

  it('a reconnect whose CapabilityStatement cannot be read keeps the one the source already stored', async () => {
    client.capability = { readAt: 1_000, types: { Condition: ['patient'], Observation: ['patient'] }, everything: false, fhirVersion: '4.0.1' };
    await catalog.connect(alice, '1', callback);
    const stored = sourcesProvider.rows.get(1)!.capability;
    expect(stored).not.toBe('');
    client.capability = undefined;
    const started = await catalog.reconnect(alice, 'source-1', { redirect_uri: 'https://app/cb' });
    await catalog.connect(alice, String(started['catalog_id']), { ...callback, state: started['state'] });
    expect(sourcesProvider.rows.get(1)!.capability).toBe(stored);
  });

  it('a paused source resumes after reconnecting: fresh tokens, document retries reset, and the scheduled pass syncs it again', async () => {
    await catalog.connect(alice, '1', callback);
    await settle();
    const sources = engine.managers.sources;
    // Expired with no refresh token: the pass pauses it (yourphr#706).
    sourcesProvider.rows.set(1, { ...sourcesProvider.rows.get(1)!, accessToken: 'dead', refreshToken: '', expiresAt: 1 });
    const paused = await sources.pass();
    expect(paused).toMatchObject({ synced: 0 });
    const jobs = engine.managers.jobs;
    const pausedJobs = async (): Promise<number> => (await jobs.all(admin)).filter((j) => j.error.includes('reconnect the source')).length;
    expect(await pausedJobs()).toBe(1);
    await sourcesProvider.saveDocumentStatus(1, { binaryId: 'b1', owner: 'DiagnosticReport/d1', state: 'unavailable', reason: 'refused', httpStatus: 403, attempts: 2, lastAttemptAt: 1, nextAttemptAt: 9_999_999_999, sizeBytes: 0, contentType: '' });

    const started = await catalog.reconnect(alice, 'source-1', { redirect_uri: 'https://app/cb' });
    const done = await catalog.connect(alice, String(started['catalog_id']), { ...callback, state: started['state'] });
    expect(done.data).toEqual({ status: 'reconnected' });
    expect(sourcesProvider.rows.get(1)).toMatchObject({ accessToken: 'at', refreshToken: 'rt' });
    expect((await sourcesProvider.documentStatuses(1)).get('b1')!.nextAttemptAt).toBe(0);

    // Let the catch-up sync the reconnect started finish, then the scheduled pass syncs the source.
    await new Promise((r) => setTimeout(r, 50));
    const after = await sources.pass(3_000);
    expect(after.synced + after.failed).toBeGreaterThan(0);
    // Still paused, the next cycle would record no new "reconnect the source" job; resumed, it syncs and records none either.
    expect(await pausedJobs()).toBe(1);
  });
});

describe('a confidential source refreshes with its catalog entry\'s secret (yourphr#872)', () => {
  it('the catalog finds the secret by client id and FHIR base — a trailing slash or case is no difference; no match or a public entry is empty', async () => {
    await catalog.create(admin, { display: 'Big Hospital', environment: 'production', api_endpoint_base_url: 'https://fhir.example.org/r4', scopes: 's', client_id: 'cid', client_secret: 'the-secret', enabled: true });
    await catalog.create(admin, { display: 'Open', environment: 'sandbox', api_endpoint_base_url: 'https://open.example.org/r4', scopes: 's', client_id: 'pub', enabled: true });
    expect(await catalog.refreshSecretFor(alice, { fhirBaseUrl: 'https://FHIR.example.org/r4/', clientId: 'cid' })).toBe('the-secret');
    expect(await catalog.refreshSecretFor(alice, { fhirBaseUrl: 'https://fhir.example.org/r4', clientId: 'other' })).toBe('');
    expect(await catalog.refreshSecretFor(alice, { fhirBaseUrl: 'https://open.example.org/r4', clientId: 'pub' })).toBe('');
    await expect(catalog.refreshSecretFor(ApiContext.anonymous(engine), { fhirBaseUrl: 'https://fhir.example.org/r4', clientId: 'cid' })).rejects.toMatchObject({ status: 401 });
  });

  it('the worker\'s pass hands that secret to the refresh, so the provider sees the same client authentication as the exchange', async () => {
    await catalog.create(admin, { display: 'Big Hospital', environment: 'production', api_endpoint_base_url: 'https://fhir.example.org/r4', scopes: 'patient/Condition.read', client_id: 'cid', client_secret: 'the-secret', enabled: true });
    await engine.managers.sources.add(alice, { userId: 'alice', display: 'Big Hospital', fhirBaseUrl: 'https://fhir.example.org/r4', tokenUrl: 'https://idp.example.org/token', clientId: 'cid', patient: 'p1', resourceTypes: ['Condition'], accessToken: 'old', refreshToken: 'r1', expiresAt: 0 });
    await engine.managers.sources.pass(1_000_000);
    expect(client.refreshSecrets).toEqual(['the-secret']);
    expect(client.refreshMethods).toEqual(['']);
  });
});

describe('an entry can authenticate with the instance key instead of a secret (yourphr#1050)', () => {
  const JWKS_BODY = { display: 'Epic Org', environment: 'production', api_endpoint_base_url: 'https://fhir.example.org/r4', scopes: 'patient/Condition.read', client_id: 'cid', token_endpoint_auth_method: 'private_key_jwt', enabled: true, consent_policy: 'skip' };

  it('stores private_key_jwt, reports what each entry will do, and never needs a secret for it', async () => {
    expect(await catalog.create(admin, JWKS_BODY)).toMatchObject({ token_endpoint_auth_method: 'private_key_jwt', has_client_secret: false });
    expect(await catalog.create(admin, { ...JWKS_BODY, display: 'Secret Org', token_endpoint_auth_method: undefined, client_secret: 's' })).toMatchObject({ token_endpoint_auth_method: 'client_secret_basic' });
    expect(await catalog.create(admin, { ...JWKS_BODY, display: 'Public Org', token_endpoint_auth_method: 'none' })).toMatchObject({ token_endpoint_auth_method: 'none' });
  });

  it('an update that omits the method keeps it; client_secret_basic or none switches back to the secret rule', async () => {
    await catalog.create(admin, { ...JWKS_BODY, client_secret: 'kept' });
    expect(await catalog.update(admin, '1', { scopes: 'x' })).toMatchObject({ token_endpoint_auth_method: 'private_key_jwt' });
    expect(await catalog.update(admin, '1', { token_endpoint_auth_method: 'client_secret_basic' })).toMatchObject({ token_endpoint_auth_method: 'client_secret_basic', has_client_secret: true });
    expect(await catalog.clientSecretFor(admin, 1)).toBe('kept');
  });

  it('refuses a method it does not know, rather than guess', async () => {
    await expect(catalog.create(admin, { ...JWKS_BODY, token_endpoint_auth_method: 'client_secret_jwt' })).rejects.toMatchObject({ status: 400, message: expect.stringContaining('client_secret_jwt') });
  });

  it('hands the method to the authorize and the refresh, so both sign with the key', async () => {
    await catalog.create(admin, JWKS_BODY);
    await catalog.authorize(alice, '1', { redirect_uri: 'https://app/cb' });
    expect(client.apps[0]).toMatchObject({ tokenAuthMethod: 'private_key_jwt', clientSecret: '' });
    expect(await catalog.refreshAuthFor(alice, { fhirBaseUrl: 'https://fhir.example.org/r4', clientId: 'cid' })).toEqual({ clientSecret: '', tokenAuthMethod: 'private_key_jwt', environment: 'production' });
    await engine.managers.sources.add(alice, { userId: 'alice', display: 'Epic Org', fhirBaseUrl: 'https://fhir.example.org/r4', tokenUrl: 'https://idp.example.org/token', clientId: 'cid', patient: 'p1', resourceTypes: ['Condition'], accessToken: 'old', refreshToken: 'r1', expiresAt: 0 });
    await engine.managers.sources.pass(1_000_000);
    expect(client.refreshMethods).toEqual(['private_key_jwt']);
    expect(client.refreshEnvironments).toEqual(['production']);
  });

  it('a sandbox entry hands its environment on, so it can sign with the non-production key', async () => {
    await catalog.create(admin, { ...JWKS_BODY, environment: 'sandbox' });
    await catalog.authorize(admin, '1', { redirect_uri: 'https://app/cb' }).catch(() => undefined);
    expect(await catalog.refreshAuthFor(alice, { fhirBaseUrl: 'https://fhir.example.org/r4', clientId: 'cid' })).toMatchObject({ tokenAuthMethod: 'private_key_jwt', environment: 'sandbox' });
  });

  it('publishes the non-production key separately, and never the production one under it', async () => {
    const { generateKeyPairSync } = await import('node:crypto');
    const { loadClientKey } = await import('../../../sources/client-key.js');
    const mk = () => loadClientKey(generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs8' }).toString());
    const prod = mk();
    const nonProd = mk();
    expect(catalog.publicJwksNonProd()).toBeUndefined();
    const onlyProd = new CatalogManager(engine, provider, client, { clientKey: prod });
    expect(onlyProd.publicJwksNonProd()).toBeUndefined();
    const both = new CatalogManager(engine, provider, client, { clientKey: prod, nonProdClientKey: nonProd });
    expect(both.publicJwks()!.keys[0]!.kid).toBe(prod.kid);
    expect(both.publicJwksNonProd()!.keys[0]!.kid).toBe(nonProd.kid);
    expect(Object.keys(both.publicJwksNonProd()!.keys[0]!).sort()).toEqual(['alg', 'e', 'kid', 'kty', 'n', 'use']);
  });

  it('publicJwks is undefined with no key configured, and the public half only with one', async () => {
    expect(catalog.publicJwks()).toBeUndefined();
    const { generateKeyPairSync } = await import('node:crypto');
    const { loadClientKey } = await import('../../../sources/client-key.js');
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const withKey = new CatalogManager(engine, provider, client, { clientKey: loadClientKey(privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()) });
    const jwks = withKey.publicJwks()!;
    expect(jwks.keys).toHaveLength(1);
    expect(Object.keys(jwks.keys[0]!).sort()).toEqual(['alg', 'e', 'kid', 'kty', 'n', 'use']);
  });
});

describe('relay readiness: the startup log and the admin dashboard (yourphr#870)', () => {
  type Relay = import('../../providers/RelayProvider.js').RelayProvider;
  /** A scripted relay: resolution and readiness as the spec says; /healthz answered without a network. */
  function fakeRelay(opts: { secret: boolean; urls: boolean; health?: { ok: boolean; status?: number; error?: string } }): { relay: Relay; probes: number } {
    const state = { probes: 0 };
    const url = opts.urls ? 'http://yourphr-relay.yourphr.svc:8080' : 'https://relay.nerdsbythehour.com';
    const relay = {
      ready: () => opts.secret,
      callbackUrl: () => `${url}/callback`,
      resolved: () => ({
        callback_url: `${url}/callback`, configured: opts.secret, ready: opts.secret,
        public_url: { value: url, source: opts.urls ? 'configured' : 'default' },
        poll_url: { value: url, source: opts.urls ? 'configured' : 'default' },
        secret: { value: '', source: opts.secret ? 'configured' : 'unset' },
      }),
      checkHealth: async () => { state.probes += 1; return { url, ...(opts.health ?? { ok: true, status: 200 }) }; },
    } as unknown as Relay;
    return { relay, get probes() { return state.probes; } };
  }

  async function withRelay(relay: Relay | undefined, entries: CatalogWrite[]): Promise<void> {
    catalog = new CatalogManager(engine, provider, client, { log: (l) => lines.push(l), ...(relay ? { relay } : {}) });
    for (const e of entries) await catalog.createEntry(seed, e);
  }

  it('SMART providers and no relay configured: a startup warning naming every missing setting', async () => {
    await withRelay(fakeRelay({ secret: false, urls: false }).relay, [PROD, SANDBOX]);
    const warning = await catalog.noticeRelayReadiness();
    expect(warning).toMatchObject({ code: 'relay_not_configured', missing: ['yourphr.relay.public-url', 'yourphr.relay.url', 'YOURPHR_RELAY_SECRET'] });
    expect(lines).toEqual(['relay: the provider catalog has 2 enabled SMART provider(s) but no SMART relay is configured, so every provider connect will fail — set yourphr.relay.public-url, yourphr.relay.url, YOURPHR_RELAY_SECRET (yourphr#870)']);
  });

  it('URLs set but no secret: the warning names only the secret', async () => {
    await withRelay(fakeRelay({ secret: false, urls: true }).relay, [PROD]);
    expect(await catalog.noticeRelayReadiness()).toMatchObject({ missing: ['YOURPHR_RELAY_SECRET'] });
    expect(lines[0]).toContain('set YOURPHR_RELAY_SECRET (yourphr#870)');
  });

  it('no relay wired at all is the same warning', async () => {
    await withRelay(undefined, [PROD]);
    expect(await catalog.noticeRelayReadiness()).toMatchObject({ code: 'relay_not_configured', missing: ['yourphr.relay.public-url', 'yourphr.relay.url', 'YOURPHR_RELAY_SECRET'] });
  });

  it('no enabled providers: no warning, at startup or on the dashboard, and no probe', async () => {
    const fake = fakeRelay({ secret: false, urls: false });
    await withRelay(fake.relay, [{ ...PROD, enabled: false }]);
    expect(await catalog.noticeRelayReadiness()).toBeNull();
    expect(lines).toEqual([]);
    expect(await catalog.relayStatus(admin)).toEqual({ smart_providers: 0, ready: false, health: null, warning: null });
    expect(fake.probes).toBe(0);
  });

  it('dashboard, not configured: the warning without a probe', async () => {
    const fake = fakeRelay({ secret: false, urls: false });
    await withRelay(fake.relay, [PROD]);
    expect(await catalog.relayStatus(admin)).toMatchObject({ smart_providers: 1, ready: false, health: null, warning: { code: 'relay_not_configured' } });
    expect(fake.probes).toBe(0);
  });

  it('dashboard, configured but unreachable: relay_unreachable with the reason', async () => {
    const fake = fakeRelay({ secret: true, urls: true, health: { ok: false, error: 'connect ECONNREFUSED' } });
    await withRelay(fake.relay, [PROD]);
    expect(await catalog.noticeRelayReadiness()).toBeNull(); // the boot check is configuration only
    const status = await catalog.relayStatus(admin);
    expect(status).toMatchObject({ smart_providers: 1, ready: true, health: { ok: false }, warning: { code: 'relay_unreachable' } });
    expect(status.warning?.message).toBe('the SMART relay at http://yourphr-relay.yourphr.svc:8080 did not answer its health check (connect ECONNREFUSED), so provider connects will fail until it is reachable');
    expect(fake.probes).toBe(1);
  });

  it('dashboard, configured and healthy: no warning', async () => {
    const fake = fakeRelay({ secret: true, urls: true });
    await withRelay(fake.relay, [PROD]);
    expect(await catalog.noticeRelayReadiness()).toBeNull();
    expect(await catalog.relayStatus(admin)).toEqual({ smart_providers: 1, ready: true, health: { ok: true, status: 200, url: 'http://yourphr-relay.yourphr.svc:8080' }, warning: null });
    expect(lines).toEqual([]);
  });

  it('the dashboard status is the admin\'s', async () => {
    await withRelay(fakeRelay({ secret: true, urls: true }).relay, [PROD]);
    await expect(catalog.relayStatus(alice)).rejects.toMatchObject({ status: 403 });
  });
});
