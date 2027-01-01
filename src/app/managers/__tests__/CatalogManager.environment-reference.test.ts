import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import { NotificationManager } from '../../../framework/managers/NotificationManager.js';
import { SourcesManager } from '../SourcesManager.js';
import { FakeSourcesProvider } from '../../providers/__tests__/FakeSourcesProvider.js';
import { NullSourceClientProvider, type SmartApp } from '../../providers/BaseSourceClientProvider.js';
import { FakeCatalogProvider } from '../../providers/__tests__/FakeCatalogProvider.js';
import { CatalogManager } from '../CatalogManager.js';

const VAR = 'YOURPHR_TEST_PROVIDER_CLIENT_SECRET';
const BODY = {
  display: 'Test Hospital', environment: 'production', api_endpoint_base_url: 'https://fhir.example.org/r4',
  scopes: 'patient/*.read', client_id: 'cid', enabled: true, consent_policy: 'skip',
};
const SOURCE = { fhirBaseUrl: BODY.api_endpoint_base_url, clientId: BODY.client_id };

class Client extends NullSourceClientProvider {
  apps: SmartApp[] = [];
  override async beginAuthorization(app?: SmartApp) {
    if (app) this.apps.push(app);
    return { authorizeUrl: 'https://idp.example.org/authorize', state: 'st', codeVerifier: 'ver' };
  }
  override async completeAuthorization(app?: SmartApp) {
    if (app) this.apps.push(app);
    return { tokenUrl: 'https://idp.example.org/token', accessToken: 'at', refreshToken: 'rt', expiresAt: 2_000, patient: 'p', scope: 'patient/Condition.read' } as never;
  }
  override async readCapability() { return { reason: 'not needed' }; }
}

let dir: string;
let engine: Engine;
let env: Record<string, string | undefined>;
let provider: FakeCatalogProvider;
let client: Client;
let catalog: CatalogManager;
let notes: NotificationManager;
let users: UsersManager;
let admin: ApiContext;
let lines: string[];

async function boot(withAdmin = true): Promise<void> {
  engine = new Engine();
  provider = new FakeCatalogProvider();
  client = new Client();
  lines = [];
  users = new UsersManager(engine, new FakeUsersProvider(), new PasswordAuthProvider());
  notes = new NotificationManager(engine);
  engine.register('configuration', new ConfigurationManager(engine, new FakeConfigProvider({}, undefined, undefined, dir), { env }))
    .register('policy', new PolicyManager(engine))
    .register('users', users)
    .register('notifications', notes)
    .register('records', new RecordsManager(engine, new FakeRecordsProvider()))
    .register('jobs', new JobsManager(engine, new FakeJobsProvider()))
    .register('sources', new SourcesManager(engine, new FakeSourcesProvider(), client, { maxPages: 1 }));
  catalog = new CatalogManager(engine, provider, client, { log: (l) => lines.push(l) });
  engine.register('catalog', catalog);
  await engine.initialize();
  admin = ApiContext.from({ username: 'root', role: 'admin' }, engine);
  if (withAdmin) await users.createUser(ApiContext.system('test', 'test', engine), 'root', 'a-long-enough-password', 'admin');
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'yourphr-catalog-env-'));
  env = {};
  await boot();
});

afterEach(async () => {
  await engine.shutdown();
  rmSync(dir, { recursive: true, force: true });
});

describe('provider catalog client secrets from the environment (yourphr#871)', () => {
  it('stores the reference and resolves the current value for authorization, exchange and refresh', async () => {
    env[VAR] = 'first-environment-secret';
    const created = await catalog.create(admin, { ...BODY, client_secret: '$' + VAR });
    expect(provider.rows.get(1)?.clientSecret).toBe('$' + VAR);
    expect(created).toMatchObject({ has_client_secret: true, client_secret_status: { source: 'environment', variable: VAR, set: true }, token_endpoint_auth_method: 'client_secret_basic' });
    await catalog.authorize(admin, '1', { redirect_uri: 'https://app/cb' });
    expect(client.apps[0]?.clientSecret).toBe('first-environment-secret');
    env[VAR] = 'rotated-environment-secret';
    await catalog.connect(admin, '1', { code_verifier: 'v', code: 'c', redirect_uri: 'https://app/cb' });
    expect(client.apps[1]?.clientSecret).toBe('rotated-environment-secret');
    expect((await catalog.refreshAuthFor(admin, SOURCE)).clientSecret).toBe('rotated-environment-secret');
    await catalog.update(admin, '1', { scopes: 'changed' });
    expect(provider.rows.get(1)?.clientSecret).toBe('$' + VAR);
    const shown = JSON.stringify([await catalog.list(admin), await catalog.get(admin, '1'), await catalog.connectable(admin)]);
    expect(shown).not.toContain('first-environment-secret');
    expect(shown).not.toContain('rotated-environment-secret');
    expect(JSON.stringify(await catalog.connectable(admin))).not.toContain(VAR);
  });

  it('an unset or empty variable stops authorization, exchange and refresh with an error naming it', async () => {
    const created = await catalog.create(admin, { ...BODY, client_secret: '$' + VAR });
    expect(created).toMatchObject({ client_secret_status: { source: 'environment', variable: VAR, set: false } });
    for (const value of [undefined, '']) {
      env[VAR] = value;
      await expect(catalog.authorize(admin, '1', { redirect_uri: 'https://app/cb' })).rejects.toThrow(VAR);
      await expect(catalog.connect(admin, '1', { code_verifier: 'v', code: 'c', redirect_uri: 'https://app/cb' })).rejects.toThrow(VAR);
      await expect(catalog.refreshAuthFor(admin, SOURCE)).rejects.toThrow(VAR);
    }
    expect(client.apps).toEqual([]);
  });

  it('keeps pasted secrets literal, supports the $$ escape, and reports every stored state', async () => {
    expect(await catalog.create(admin, BODY)).toMatchObject({ has_client_secret: false, client_secret_status: { source: 'none' } });
    const pasted = 'pasted-$ecret-' + '$' + '{' + VAR + '}';
    expect(await catalog.update(admin, '1', { client_secret: pasted })).toMatchObject({ has_client_secret: true, client_secret_status: { source: 'stored' } });
    expect((await catalog.refreshAuthFor(admin, SOURCE)).clientSecret).toBe(pasted);
    await catalog.update(admin, '1', { client_secret: '$$' + VAR });
    expect((await catalog.refreshAuthFor(admin, SOURCE)).clientSecret).toBe('$' + VAR);
    await catalog.update(admin, '1', { client_secret: '$' + VAR });
    env[VAR] = 'environment-secret';
    expect((await catalog.refreshAuthFor(admin, SOURCE)).clientSecret).toBe('environment-secret');
    await catalog.update(admin, '1', { client_secret: 'back-to-pasted' });
    expect(await catalog.get(admin, '1')).toMatchObject({ client_secret_status: { source: 'stored' } });
  });

  it('private_key_jwt ignores an unused secret reference', async () => {
    await catalog.create(admin, { ...BODY, client_secret: '$' + VAR, token_endpoint_auth_method: 'private_key_jwt' });
    await catalog.authorize(admin, '1', { redirect_uri: 'https://app/cb' });
    expect(await catalog.refreshAuthFor(admin, SOURCE)).toMatchObject({ clientSecret: '', tokenAuthMethod: 'private_key_jwt' });
  });

  it('warns admins and logs at startup for confidential providers without a usable secret', async () => {
    await catalog.create(admin, { ...BODY, display: 'Public', client_id: 'public' });
    await catalog.create(admin, { ...BODY, display: 'Disabled', enabled: false, client_secret: '$' + VAR });
    await catalog.create(admin, { ...BODY, display: 'Missing reference', client_id: 'missing', client_secret: '$' + VAR });
    const required = await catalog.create(admin, { ...BODY, display: 'Required', client_id: 'required', token_endpoint_auth_method: 'client_secret_required' });
    expect(required).toMatchObject({ token_endpoint_auth_method: 'client_secret_required', has_client_secret: false });
    await catalog.create(admin, { ...BODY, display: 'Key', token_endpoint_auth_method: 'private_key_jwt' });

    const warnings = await catalog.noticeClientSecrets(true);
    expect(warnings.map((w) => w.display).sort()).toEqual(['Key', 'Missing reference', 'Required']);
    expect(lines.join('\n')).toContain(VAR);
    const seen = notes.getUserNotifications('root');
    expect(seen).toHaveLength(3);
    expect(seen.every((n) => n.link === '/admin/provider-catalog' && n.targetUsers.join(',') === 'root')).toBe(true);
    expect(notes.getUserNotifications('alice')).toEqual([]);
    for (const n of seen) expect(n.message + n.title).not.toMatch(/#\d+/);

    await notes.dismissNotification(seen[0]!.id, admin);
    await catalog.noticeClientSecrets();
    expect(notes.getUserNotifications('root')).toHaveLength(2);
    expect(notes.getAllNotifications()).toHaveLength(3);

    await expect(catalog.authorize(admin, String(required['id']), { redirect_uri: 'https://app/cb' })).rejects.toThrow('client secret');
    await catalog.update(admin, String(required['id']), { client_secret: 'supplied' });
    await catalog.remove(admin, '3');
    await catalog.update(admin, '5', { enabled: false });
    expect(await catalog.noticeClientSecrets()).toEqual([]);
    expect(notes.getAllNotifications()).toEqual([]);
  });

  it('does not broadcast admin warnings when no administrator exists yet', async () => {
    await engine.shutdown();
    await boot(false);
    await catalog.create(admin, { ...BODY, client_secret: '$' + VAR });
    await catalog.noticeClientSecrets(true);
    expect(notes.getAllNotifications()).toEqual([]);
    await users.createUser(ApiContext.system('test', 'test', engine), 'root', 'a-long-enough-password', 'admin');
    await catalog.noticeClientSecrets();
    expect(notes.getUserNotifications('root')).toHaveLength(1);
  });
});
