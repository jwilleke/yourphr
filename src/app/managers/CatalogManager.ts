/**
 * Catalog (yourphr#613): what this instance CAN connect to, and the door a member connects
 * through. The admin curates (the catalog is instance configuration); a member sees the
 * connectable list and runs the SMART authorization. Every rule here is one the Go stack paid for:
 *
 *   - client_secret is WRITE-ONLY (yourphr#286): accepted on create/update, preserved when an
 *     update omits it, never serialized out — an entry reports hasClientSecret instead.
 *   - Seeding is PROVISION-THEN-PRESERVE (yourphr#291/#304): a seed fills an empty row and never
 *     clobbers an operator's edit, so "restart the app" can never undo the admin screen.
 *   - Sandbox entries never reach members — connectable() is enabled PRODUCTION entries only.
 *   - Every URL is validated at WRITE time with the same SSRF rules the sync path enforces at dial
 *     time (yourphr#485): what would be refused when it syncs is refused when it is typed, and a
 *     production entry must be https.
 *   - Connecting a provider that requires the legal consent needs the consent first (Go's rule).
 *   - An entry may authenticate with private_key_jwt (yourphr#1050) instead of a secret. The key is
 *     the INSTANCE's, from its own configuration; the catalog only records which method an entry
 *     uses, and the public half is what /.well-known/jwks.json serves.
 */
import { BaseManager, type BackupData } from '../../framework/BaseManager.js';
import type { Engine } from '../../framework/Engine.js';
import { ApiContext, ApiError } from '../../framework/ApiContext.js';
import { validateUrl, type EgressPolicy } from '../../http/index.js';
import { type BaseCatalogProvider, type CatalogEntry, type CatalogFields, type ProviderEnvironment } from '../providers/BaseCatalogProvider.js';
import { type BaseSourceClientProvider, SourceClientError } from '../providers/BaseSourceClientProvider.js';
import { storedSecretVariable } from '../../framework/ConfigurationManager.js';
import { catalogEntryShape, connectableShape, connectionPolicy, normalizeConsentPolicy, normalizePreConnectProfile, normalizeTokenAuthMethod } from '../../catalog/index.js';
import { clientKeyFor, publicJwks, type ClientKey, type JwkSet } from '../../sources/client-key.js';
import { LOGIN_WAIT_SECONDS, POLL_URL_KEY, PUBLIC_URL_KEY, RELAY_POLL_SECONDS, type RelayHealth, type RelayProvider } from '../providers/RelayProvider.js';
import { resourceTypesFromScopes } from '../../migrate/index.js';
import { encodeCapability, narrowTypes } from '../../sources/capability.js';
import { sourceShape } from './SourcesManager.js';
import type { ConnectedSource } from '../providers/BaseSourcesProvider.js';

declare module '../../framework/Engine.js' {
  interface ManagerRegistry {
    catalog: CatalogManager;
  }
}

export type { CatalogEntry, ProviderEnvironment };

/** A write as the seeds, the migration and the harnesses express it: only what they know. */
export interface CatalogWrite {
  display: string;
  environment: ProviderEnvironment;
  fhirBaseUrl: string;
  scopes: string;
  clientId?: string;
  /** Write-only. Omitted or '' on update preserves the stored secret. */
  clientSecret?: string;
  enabled?: boolean;
  authorizeUrlOverride?: string;
  platformType?: string;
  brandLogoUrl?: string;
  consentPolicy?: string;
  preConnectProfile?: string;
  /** 'private_key_jwt', or 'client_secret_basic' / 'none' / '' for the secret rule (yourphr#1050). Omitted on update keeps the stored one. */
  tokenAuthMethod?: string;
}

export interface CatalogImportReport {
  imported: string[];
  skippedExisting: string[];
  rejected: { display: string; reason: string }[];
}

export interface CatalogOptions {
  /** The operator's egress policy (yourphr#897). Absent: the built-in defaults. */
  policy?: EgressPolicy;
  log?: (line: string) => void;
  /** The SMART OAuth relay (yourphr#700). Absent = no relay: callers must supply redirect_uri and code. */
  relay?: RelayProvider;
  /** The instance's SMART client key (yourphr#1050), from instance configuration. Only its public half is ever read here. */
  clientKey?: ClientKey;
  /**
   * The optional second key, for sandbox (non-production) entries (yourphr#1050). Epic requires a
   * different JWK Set URL for non-production and production, and advises a different key behind each.
   */
  nonProdClientKey?: ClientKey;
}

const MANAGE = 'admin role required to manage the provider catalog';

/** The relay warning an operator sees at startup and on the admin dashboard (yourphr#870). */
export interface RelayWarning {
  code: 'relay_not_configured' | 'relay_unreachable';
  message: string;
  /** For relay_not_configured: the settings still to set, by config key or environment variable. */
  missing?: string[];
}

/** The admin dashboard's relay status (yourphr#870). health is null when no probe was made. */
export interface RelayStatus {
  smart_providers: number;
  ready: boolean;
  health: RelayHealth | null;
  warning: RelayWarning | null;
}

/** How long a started reconnect waits for its connect (yourphr#705): the login window, plus a minute for the last poll. */
const RECONNECT_PENDING_MS = (LOGIN_WAIT_SECONDS + 60) * 1000;

/** The one kind of provider an account may connect (yourphr#919): sandbox for a test account, production otherwise. */
function environmentFor(ctx: ApiContext): ProviderEnvironment {
  return ctx.isTest ? 'sandbox' : 'production';
}

export class CatalogManager extends BaseManager {
  readonly name = 'catalog';
  override readonly dependsOn = ['users', 'sources'] as const;

  constructor(engine: Engine, private readonly provider: BaseCatalogProvider, private readonly client: BaseSourceClientProvider, private readonly options: CatalogOptions = {}) {
    super(engine);
  }

  /**
   * Reconnects started but not yet finished (yourphr#705): the authorize `state` a reconnect handed
   * out -> the caller's source it was started for. `connect` finishes on that state, so the new grant
   * lands on the source the patient clicked Reconnect on, not on whichever source the returned
   * patient matches. Per-process, like the paused-sync notice: a restart mid-login only means the
   * connect falls back to matching by server and patient. Entries expire after the login window.
   */
  private readonly pendingReconnects = new Map<string, { username: string; sourceId: number; catalogId: string; expiresAt: number }>();

  override async initialize(config: Record<string, unknown> = {}): Promise<void> {
    await super.initialize(config);
    await this.provider.initialize();
  }

  // --- the rules -------------------------------------------------------------------------------

  /** The SSRF rules at write time; https for production. Throws the reason. */
  private checkUrls(fields: Pick<CatalogFields, 'fhirBaseUrl' | 'authorizeUrlOverride' | 'environment'>): void {
    for (const [field, value] of [['fhirBaseUrl', fields.fhirBaseUrl], ['authorizeUrlOverride', fields.authorizeUrlOverride]] as const) {
      if (value === '' && field === 'authorizeUrlOverride') continue;
      const checked = validateUrl(value, this.options.policy);
      if (!checked.ok) throw new ApiError(400, `${field} rejected: ${checked.reason}`);
      if (fields.environment === 'production' && checked.url.protocol !== 'https:') throw new ApiError(400, `${field} must be https for a production provider`);
    }
  }

  /** A write over what is stored (or nothing): the write-only secret rule and Go's normalisations. */
  private merge(write: CatalogWrite, existing?: CatalogEntry, existingSecret = ''): CatalogFields {
    const tokenAuthMethod = write.tokenAuthMethod === undefined ? existing?.tokenAuthMethod ?? '' : normalizeTokenAuthMethod(write.tokenAuthMethod);
    if (tokenAuthMethod === null) throw new ApiError(400, `token_endpoint_auth_method "${write.tokenAuthMethod}" is not one of private_key_jwt, client_secret_basic, client_secret_required, none`);
    return {
      display: write.display,
      environment: write.environment,
      fhirBaseUrl: write.fhirBaseUrl,
      scopes: write.scopes,
      clientId: write.clientId ?? existing?.clientId ?? '',
      clientSecret: write.clientSecret && write.clientSecret !== '' ? write.clientSecret : existingSecret,
      enabled: write.enabled ?? existing?.enabled ?? false,
      authorizeUrlOverride: write.authorizeUrlOverride ?? existing?.authorizeUrlOverride ?? '',
      platformType: write.platformType ?? existing?.platformType ?? '',
      brandLogoUrl: write.brandLogoUrl ?? existing?.brandLogoUrl ?? '',
      consentPolicy: write.consentPolicy === undefined ? existing?.consentPolicy ?? '' : normalizeConsentPolicy(write.consentPolicy),
      preConnectProfile: write.preConnectProfile === undefined || write.preConnectProfile.trim() === '' ? existing?.preConnectProfile ?? '' : normalizePreConnectProfile(write.preConnectProfile),
      tokenAuthMethod,
    };
  }

  /** The admin's, or a named system principal's (the migration tool, a harness seed). */
  private manage(ctx: ApiContext): void {
    if (ctx.system === '') ctx.require('admin-system', MANAGE);
  }

  private async entryById(publicId: string): Promise<CatalogEntry | undefined> {
    return /^\d+$/.test(publicId) ? this.provider.byId(Number(publicId)) : undefined;
  }

  private async enabledEntry(publicId: string): Promise<CatalogEntry> {
    const e = await this.entryById(publicId);
    if (!e || !e.enabled) throw new ApiError(404, 'no such enabled catalog entry');
    return e;
  }

  /** Go's providerCatalogRequest -> a write; an update keeps what the body does not say. */
  static writeFromBody(body: Record<string, unknown>, existing?: CatalogEntry): CatalogWrite {
    const str = (k: string, fallback = ''): string => (typeof body[k] === 'string' ? (body[k] as string).trim() : fallback);
    return {
      display: str('display', existing?.display ?? ''),
      environment: str('environment', existing?.environment ?? 'production') === 'sandbox' ? 'sandbox' : 'production',
      fhirBaseUrl: str('api_endpoint_base_url', existing?.fhirBaseUrl ?? ''),
      scopes: str('scopes', existing?.scopes ?? ''),
      clientId: str('client_id', existing?.clientId ?? ''),
      clientSecret: str('client_secret'),
      enabled: typeof body['enabled'] === 'boolean' ? (body['enabled'] as boolean) : existing?.enabled ?? false,
      authorizeUrlOverride: str('authorize_url_override', existing?.authorizeUrlOverride ?? ''),
      platformType: str('platform_type', existing?.platformType ?? '') || 'ehr',
      brandLogoUrl: str('brand_logo_url', existing?.brandLogoUrl ?? ''),
      consentPolicy: str('consent_policy', existing?.consentPolicy ?? ''),
      preConnectProfile: str('pre_connect_profile', existing?.preConnectProfile ?? ''),
      tokenAuthMethod: typeof body['token_endpoint_auth_method'] === 'string' ? (body['token_endpoint_auth_method'] as string).trim() : undefined,
    };
  }

  // --- the admin's side ------------------------------------------------------------------------

  /** Every entry as stored (no secret) — the operator's views and the migration tool. */
  async entries(ctx: ApiContext): Promise<CatalogEntry[]> {
    this.manage(ctx);
    return this.provider.list();
  }

  async list(ctx: ApiContext): Promise<Record<string, unknown>[]> {
    return Promise.all((await this.entries(ctx)).map((e) => this.adminShape(e)));
  }

  async get(ctx: ApiContext, publicId: string): Promise<Record<string, unknown> | undefined> {
    this.manage(ctx);
    const e = await this.entryById(publicId);
    return e ? this.adminShape(e) : undefined;
  }

  /** An entry as a write — the harnesses' and seeds' door; the body mapping is `create`'s. */
  async createEntry(ctx: ApiContext, write: CatalogWrite): Promise<CatalogEntry> {
    this.manage(ctx);
    const fields = this.merge(write);
    this.checkUrls(fields);
    const created = await this.provider.create(fields);
    await this.refreshClientSecretNotices();
    return created;
  }

  async create(ctx: ApiContext, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.manage(ctx);
    const write = CatalogManager.writeFromBody(body);
    if (!write.display || !write.fhirBaseUrl || !write.clientId) throw new ApiError(400, 'display, api_endpoint_base_url, and client_id are required');
    return this.adminShape(await this.createEntry(ctx, write));
  }

  async updateEntry(ctx: ApiContext, id: number, write: CatalogWrite): Promise<CatalogEntry | undefined> {
    this.manage(ctx);
    const existing = await this.provider.byId(id);
    if (!existing) return undefined;
    const fields = this.merge(write, existing, await this.provider.clientSecretFor(id));
    this.checkUrls(fields);
    const updated = await this.provider.update(id, fields);
    await this.refreshClientSecretNotices();
    return updated;
  }

  async update(ctx: ApiContext, publicId: string, body: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
    this.manage(ctx);
    const e = await this.entryById(publicId);
    if (!e) return undefined;
    const updated = await this.updateEntry(ctx, e.id, CatalogManager.writeFromBody(body, e));
    return updated ? this.adminShape(updated) : undefined;
  }

  /** Removes the entry. Already-connected sources are unaffected — they carry their own credentials. */
  async remove(ctx: ApiContext, publicId: string): Promise<boolean> {
    this.manage(ctx);
    const e = await this.entryById(publicId);
    if (!e) return false;
    const removed = await this.provider.remove(e.id);
    await this.refreshClientSecretNotices();
    return removed;
  }

  /** The secret, for the admin's eyes in a harness only; the exchange reads it below the door. */
  async clientSecretFor(ctx: ApiContext, id: number): Promise<string> {
    this.manage(ctx);
    return this.provider.clientSecretFor(id);
  }

  /**
   * The client secret a source must present when it refreshes (yourphr#872): the secret of the
   * catalog entry it was connected through, matched by client id and FHIR base URL, which the source
   * keeps. Read below the door like the exchange's, never copied onto the source; '' for a public
   * client or when no entry matches. The worker asks as a system actor for the source's owner.
   */
  async refreshSecretFor(ctx: ApiContext, source: { fhirBaseUrl: string; clientId: string }): Promise<string> {
    return (await this.refreshAuthFor(ctx, source)).clientSecret;
  }

  /**
   * Everything a refresh needs to authenticate as its code exchange did (yourphr#872, #1050): the
   * matching entry's secret, its token auth method and its environment (which decides the key a
   * private_key_jwt entry signs with). Empty for a public client or no match.
   */
  async refreshAuthFor(ctx: ApiContext, source: { fhirBaseUrl: string; clientId: string }): Promise<{ clientSecret: string; tokenAuthMethod: string; environment: string }> {
    ctx.requireAuthenticated();
    if (source.clientId === '') return { clientSecret: '', tokenAuthMethod: '', environment: '' };
    const base = (u: string): string => u.trim().replace(/\/+$/, '').toLowerCase();
    const entry = (await this.provider.list()).find((e) => e.clientId === source.clientId && base(e.fhirBaseUrl) === base(source.fhirBaseUrl));
    if (!entry) return { clientSecret: '', tokenAuthMethod: '', environment: '' };
    return { clientSecret: await this.resolvedSecret(entry), tokenAuthMethod: entry.tokenAuthMethod ?? '', environment: entry.environment };
  }

  /**
   * The public JWK Set for /.well-known/jwks.json (yourphr#1050): the instance key's public half,
   * or undefined when no key is configured. Public by design — an authorization server fetches it
   * without signing in — so it needs no context.
   */
  publicJwks(): JwkSet | undefined {
    return this.options.clientKey ? publicJwks(this.options.clientKey) : undefined;
  }

  /**
   * The public JWK Set for /.well-known/jwks-nonprod.json: the NON-PRODUCTION key's public half,
   * or undefined when none is configured. Never the production key's: Epic wants the two URLs to
   * publish different keys.
   */
  publicJwksNonProd(): JwkSet | undefined {
    return this.options.nonProdClientKey ? publicJwks(this.options.nonProdClientKey) : undefined;
  }

  // --- a member's side -------------------------------------------------------------------------

  /** The relay card's payload (yourphr#602): effective settings with provenance, or an honest "none". */
  relayResolved(): Record<string, unknown> {
    if (!this.options.relay) return { callback_url: '', configured: false, ready: false, public_url: '', poll_url: '', secret: '' };
    return this.options.relay.resolved() as unknown as Record<string, unknown>;
  }

  // --- client secrets from the environment (yourphr#871) ---------------------------------------

  private secretProblem(e: CatalogEntry, stored: string): { resolved: string; problem: string | null } {
    if (e.tokenAuthMethod === 'private_key_jwt') {
      const key = clientKeyFor(e.environment, { production: this.options.clientKey, nonProduction: this.options.nonProdClientKey });
      return { resolved: '', problem: key ? null : `${e.display} has no signing key configured. Set YOURPHR_SMART_PRIVATE_KEY or YOURPHR_SMART_PRIVATE_KEY_FILE on the server and restart it, or change Client authentication in Admin → Provider Catalog.` };
    }
    const variable = storedSecretVariable(stored);
    if (variable !== undefined) {
      let resolved = '';
      try {
        if (!this.engine.has('configuration')) throw new Error('configuration unavailable');
        resolved = this.engine.managers.configuration.resolveStoredSecret(stored, `provider ${e.display}`);
      } catch {
        resolved = '';
      }
      return resolved !== '' ? { resolved, problem: null } : {
        resolved: '',
        problem: `${e.display} needs the environment variable ${variable} for its client secret, but ${variable} is not set or is empty. Ask an administrator to set ${variable} in the server's .env file or Kubernetes Secret and restart the server, or update the provider in Admin → Provider Catalog.`,
      };
    }
    const resolved = stored.startsWith('$$') && this.engine.has('configuration')
      ? this.engine.managers.configuration.resolveStoredSecret(stored, `provider ${e.display}`)
      : stored;
    if (resolved === '' && e.tokenAuthMethod === 'client_secret_required') {
      return { resolved: '', problem: `${e.display} requires a client secret, but none is stored. Ask an administrator to enter an environment reference such as $YOURPHR_PROVIDER_CLIENT_SECRET, or paste the secret, in Admin → Provider Catalog.` };
    }
    return { resolved, problem: null };
  }

  private async resolvedSecret(e: CatalogEntry): Promise<string> {
    if (e.tokenAuthMethod === 'private_key_jwt') return '';
    const { resolved, problem } = this.secretProblem(e, await this.provider.clientSecretFor(e.id));
    if (problem !== null) throw new ApiError(503, problem, { error_code: 'client_secret_unavailable' });
    return resolved;
  }

  /** Admin view only: where the secret comes from and whether it is available, never its value. */
  private async adminShape(e: CatalogEntry): Promise<Record<string, unknown>> {
    const stored = await this.provider.clientSecretFor(e.id);
    const variable = storedSecretVariable(stored);
    let status: Record<string, unknown>;
    if (variable !== undefined) {
      let set = false;
      try {
        set = this.engine.has('configuration') && this.engine.managers.configuration.resolveStoredSecret(stored, `provider ${e.display}`) !== '';
      } catch {
        set = false;
      }
      status = { source: 'environment', variable, set };
    } else {
      status = { source: stored === '' ? 'none' : 'stored' };
    }
    return { ...catalogEntryShape(e), client_secret_status: status };
  }

  private secretNoticeQueue: Promise<unknown> = Promise.resolve();

  /** Startup logs these warnings; the admin dashboard's Notifications panel shows the current ones. */
  noticeClientSecrets(startup = false): Promise<{ display: string; message: string }[]> {
    const next = this.secretNoticeQueue.then(() => this.syncClientSecretNotices(startup));
    this.secretNoticeQueue = next.catch(() => undefined);
    return next;
  }

  async refreshClientSecretNotices(): Promise<void> {
    if (!this.engine.has('notifications')) return;
    try {
      await this.noticeClientSecrets();
    } catch (err) {
      this.options.log?.(`catalog: could not update client secret notifications: ${(err as Error).message}`);
    }
  }

  private async syncClientSecretNotices(startup: boolean): Promise<{ display: string; message: string }[]> {
    const found: { id: number; display: string; message: string }[] = [];
    for (const e of await this.provider.list()) {
      if (!e.enabled) continue;
      const { problem } = this.secretProblem(e, await this.provider.clientSecretFor(e.id));
      if (problem !== null) found.push({ id: e.id, display: e.display, message: problem });
    }
    if (startup) for (const f of found) this.options.log?.(`catalog: ${f.message} (yourphr#871)`);
    if (this.engine.has('notifications') && this.engine.has('users')) {
      const notifications = this.engine.managers.notifications;
      const prefix = 'catalog.client-secret.';
      const admins = found.length > 0
        ? await this.engine.managers.users.holders(ApiContext.system('provider catalog check: who holds admin', 'catalog', this.engine), 'admin')
        : [];
      const wanted = new Map(admins.length > 0 ? found.map((f) => [prefix + f.id, f] as const) : []);
      const standing = notifications.getAllNotifications(true).filter((n) => n.key?.startsWith(prefix));
      for (const n of standing) {
        if (!wanted.has(n.key!)) await notifications.resolve(n.key!);
      }
      for (const [key, f] of wanted) {
        const title = f.display + ' has no usable client credential';
        const current = standing.find((n) => n.key === key);
        if (current && current.title === title && current.message === f.message && current.targetUsers.join('\n') === admins.join('\n')) continue;
        await notifications.createNotification({
          key, type: 'system', level: 'warning', targetUsers: admins, link: '/admin/provider-catalog',
          title, message: f.message,
        });
      }
    }
    return found.map(({ display, message }) => ({ display, message }));
  }

  // --- relay readiness (yourphr#870) ------------------------------------------------------------
  //
  // A catalog of SMART providers with no relay this instance can poll is a deployment where every
  // connect fails — and until #870 the operator found out only when a patient pressed Connect.
  // Said at startup (the log) and on the admin dashboard (relayStatus), never on a member's page.

  /** Enabled catalog entries — every one is a SMART provider a member could press Connect on. */
  private async smartProviderCount(): Promise<number> {
    return (await this.provider.list()).filter((e) => e.enabled).length;
  }

  /** The relay settings still unset, named the way the operator sets them. */
  private missingRelaySettings(): string[] {
    if (!this.options.relay) return [PUBLIC_URL_KEY, POLL_URL_KEY, 'YOURPHR_RELAY_SECRET'];
    const r = this.options.relay.resolved();
    const missing: string[] = [];
    // A URL is only "missing" when neither is set: one inherits the other, and the project default
    // stands in when both are blank.
    if (r.public_url.source === 'default') missing.push(PUBLIC_URL_KEY);
    if (r.poll_url.source === 'default') missing.push(POLL_URL_KEY);
    if (r.secret.source === 'unset') missing.push('YOURPHR_RELAY_SECRET');
    return missing;
  }

  private relayReady(): boolean {
    return this.options.relay?.ready() ?? false;
  }

  private notConfiguredWarning(providers: number): RelayWarning {
    const missing = this.missingRelaySettings();
    return {
      code: 'relay_not_configured',
      message: `the provider catalog has ${providers} enabled SMART provider(s) but no SMART relay is configured, so every provider connect will fail — set ${missing.join(', ')}`,
      missing,
    };
  }

  /**
   * The startup check: logs a warning (and returns it) when the catalog has enabled SMART providers
   * but the relay cannot complete a connect. Configuration only — no network at boot.
   */
  async noticeRelayReadiness(): Promise<RelayWarning | null> {
    const providers = await this.smartProviderCount();
    if (providers === 0 || this.relayReady()) return null;
    const warning = this.notConfiguredWarning(providers);
    this.options.log?.(`relay: ${warning.message} (yourphr#870)`);
    return warning;
  }

  /**
   * The admin dashboard's relay status: not configured (with providers), or configured but its
   * /healthz does not answer within a short timeout. No providers, no warning — and no probe.
   */
  async relayStatus(ctx: ApiContext): Promise<RelayStatus> {
    this.manage(ctx);
    const providers = await this.smartProviderCount();
    const ready = this.relayReady();
    if (providers === 0) return { smart_providers: 0, ready, health: null, warning: null };
    if (!ready || !this.options.relay) return { smart_providers: providers, ready, health: null, warning: this.notConfiguredWarning(providers) };
    const health = await this.options.relay.checkHealth();
    const warning: RelayWarning | null = health.ok ? null : {
      code: 'relay_unreachable',
      message: `the SMART relay at ${health.url} did not answer its health check (${health.error ?? 'no answer'}), so provider connects will fail until it is reachable`,
    };
    return { smart_providers: providers, ready, health, warning };
  }

  /**
   * What the caller may connect to, in Go's ConnectableProvider shape (yourphr#919): a test account
   * sees the enabled SANDBOX entries and nothing else, every other account the enabled PRODUCTION
   * entries. Test data and real data never meet in one account — the admin included, who tests
   * from a test account like anyone else rather than from an admin-only page.
   */
  async connectable(ctx: ApiContext): Promise<Record<string, unknown>[]> {
    ctx.requireAuthenticated();
    const environment = environmentFor(ctx);
    return (await this.provider.list()).filter((e) => e.enabled && e.environment === environment).map(connectableShape);
  }

  /**
   * An enabled entry this caller may connect (yourphr#919). The list above hides the others; this
   * is the control, because a hidden button is not one. Same 404 as an unknown id for a disabled
   * entry; a 403 naming the rule for the wrong kind, so a tester knows which account to use.
   */
  private async connectableEntry(ctx: ApiContext, publicId: string): Promise<CatalogEntry> {
    const e = await this.enabledEntry(publicId);
    if (e.environment !== environmentFor(ctx)) {
      throw new ApiError(403, ctx.isTest
        ? 'This is a test account: it connects sandbox providers only, never a real one.'
        : 'Sandbox providers are for test accounts only. Ask an administrator for a test account.',
        { error_code: 'test_account_mismatch' });
    }
    return e;
  }

  private async smartApp(e: CatalogEntry) {
    return { fhirBaseUrl: e.fhirBaseUrl, clientId: e.clientId, clientSecret: await this.resolvedSecret(e), tokenAuthMethod: e.tokenAuthMethod ?? '', environment: e.environment, scopes: e.scopes.split(/\s+/).filter(Boolean), authorizeUrlOverride: e.authorizeUrlOverride };
  }

  private asApiError(err: unknown): ApiError {
    if (err instanceof ApiError) return err;
    if (err instanceof SourceClientError) return new ApiError(err.stage === 'unavailable' ? 501 : 502, err.message);
    return new ApiError(502, (err as Error).message);
  }

  /** Go's authorize answer: where to send the member, and what the callback must bring back. */
  async authorize(ctx: ApiContext, publicId: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    ctx.requireAuthenticated();
    // Refuse at the FIRST step for the shared demo account (yourphr#496), not at the last: the
    // connect that follows is guarded too, but sending a visitor through a real provider's consent
    // screen to be turned away afterwards would have them hand credentials over for nothing.
    if (this.engine.has('demo')) this.engine.managers.demo.refuseConnect(ctx);
    const e = await this.connectableEntry(ctx, publicId);
    let redirectUri = typeof body['redirect_uri'] === 'string' ? (body['redirect_uri'] as string).trim() : '';
    // Go's rule, restored (yourphr#700): when the request carries no redirect_uri, derive it from
    // this deployment's relay — the frontend never compiles one in (the product's #399).
    if (redirectUri === '' && this.options.relay?.ready()) redirectUri = this.options.relay.callbackUrl();
    if (redirectUri === '') throw new ApiError(501, 'no SMART relay is configured — supply redirect_uri, or set yourphr.relay.public-url / YOURPHR_RELAY_SECRET');
    try {
      const started = await this.client.beginAuthorization(await this.smartApp(e), redirectUri);
      return {
        authorize_url: started.authorizeUrl, state: started.state, code_verifier: started.codeVerifier, redirect_uri: redirectUri,
        // The frontend's retry contract (the product's #406): poll this long per connect attempt,
        // keep retrying timeouts across the login window.
        relay_poll_seconds: RELAY_POLL_SECONDS, login_wait_seconds: LOGIN_WAIT_SECONDS,
      };
    } catch (err) {
      throw this.asApiError(err);
    }
  }

  /**
   * Reconnect an existing source (yourphr#705): the catalog entry that serves its FHIR server, and
   * that entry's authorize answer, so the page runs the usual popup + relay flow and finishes with
   * `connect` on that entry, which lands on this same source. Matched by server, not client id: a
   * provider app replaced under a new client is a reason to reconnect. Several entries for one
   * server (one per practice, say) prefer the one named like the source. A source with no enabled
   * entry for its server cannot be reconnected, and the answer says so in plain words.
   */
  async reconnect(ctx: ApiContext, sourcePublicId: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    ctx.requireAuthenticated();
    const source = await this.engine.managers.sources.get(ctx, sourcePublicId);
    if (!source) throw new ApiError(404, 'no such source');
    const base = (u: string): string => u.trim().replace(/\/+$/, '').toLowerCase();
    const env = environmentFor(ctx);
    const serving = (await this.provider.list())
      .filter((e) => e.enabled && e.environment === env && base(e.fhirBaseUrl) !== '' && base(e.fhirBaseUrl) === base(source.fhirBaseUrl));
    const e = serving.find((x) => x.display === source.display || connectableShape(x)['display'] === source.display) ?? serving[0];
    if (!e) {
      throw new ApiError(409, `${source.display} cannot be reconnected: no enabled provider in the catalog serves its FHIR server any more. Ask an administrator to restore it, or remove this source and connect another provider.`,
        { error_code: 'no_catalog_entry' });
    }
    const id = String(e.id);
    const answer = await this.authorize(ctx, id, body);
    const now = Date.now();
    for (const [k, v] of this.pendingReconnects) if (v.expiresAt <= now) this.pendingReconnects.delete(k);
    if (typeof answer['state'] === 'string' && answer['state'] !== '') {
      this.pendingReconnects.set(answer['state'], { username: ctx.username, sourceId: source.id, catalogId: id, expiresAt: now + RECONNECT_PENDING_MS });
    }
    return { ...answer, catalog_id: id, source_id: sourcePublicId };
  }

  /** The callback: exchange the code, connect the source for the caller, start the first import. */
  async connect(ctx: ApiContext, publicId: string, body: Record<string, unknown>): Promise<{ source: Record<string, unknown>; data: Record<string, unknown> }> {
    ctx.requireAuthenticated();
    const e = await this.connectableEntry(ctx, publicId);
    if (connectionPolicy(e).requiresUserConsent && (await this.engine.managers.users.consentAcceptedAt(ctx)) === '') {
      throw new ApiError(403, 'Accept the Privacy Policy and Terms of Service on Account Profile before connecting a medical source.',
        { error_code: 'legal_consent_required', privacy_policy_url: '/privacy', terms_of_service_url: '/terms' });
    }
    const str = (k: string): string => (typeof body[k] === 'string' ? (body[k] as string).trim() : '');
    const verifier = str('code_verifier');
    let code = str('code');
    if (verifier === '') throw new ApiError(400, 'code_verifier is required');
    if (code === '' && str('state') === '') throw new ApiError(400, 'one of code or state is required');
    // No code in the request: the provider redirected the patient's browser to the RELAY, so the
    // code is waiting there under the state. Poll it home (yourphr#700).
    if (code === '') {
      // Check the credential before taking the code from the relay.
      await this.resolvedSecret(e);
      if (!this.options.relay) throw new ApiError(501, 'no SMART relay is configured — the callback page must send the authorization code');
      code = await this.options.relay.fetchCode(str('state'));
    }
    const redirectUri = str('redirect_uri') !== '' ? str('redirect_uri') : (this.options.relay?.ready() ? this.options.relay.callbackUrl() : '');
    if (redirectUri === '') throw new ApiError(400, 'redirect_uri is required (the one the authorization used)');
    let granted_;
    try {
      granted_ = await this.client.completeAuthorization(await this.smartApp(e), redirectUri, code, verifier);
    } catch (err) {
      throw this.asApiError(err);
    }
    if (granted_.patient === '') throw new ApiError(502, 'token had no patient id — this stack does not yet resolve one from the FHIR API');
    const patientFacing = connectableShape(e)['display'] as string;
    const display = patientFacing === e.display && str('display') !== '' ? str('display') : patientFacing;
    const sources = this.engine.managers.sources;

    // What does this server actually serve? (yourphr#756) Read its CapabilityStatement once, here,
    // where a token has just been issued — then ask only for types it has and can search by
    // patient. Narrows, never widens: a statement cannot add a type the grant did not cover. A
    // statement that cannot be read is not a failed connect; the source keeps the scope-derived
    // list and reads the statement on a later sync.
    // What the server GRANTED decides what to ask for, not what the entry requested (yourphr#757).
    // SMART requires the token response to carry `scope`; a server that omits it leaves the
    // request standing, which is the old behaviour and never worse.
    const requested = resourceTypesFromScopes(e.scopes);
    const granted = granted_.scope === '' ? [] : resourceTypesFromScopes(granted_.scope);
    const wanted = granted.length ? granted : requested;
    const notGranted = requested.filter((t) => wanted.indexOf(t) === -1);
    if (granted_.scope === '') this.options.log?.(`grant: ${display}: the token response stated no scope — asking for every type the catalog entry requested`);
    else if (notGranted.length) this.options.log?.(`grant: ${display}: requested but not granted: ${notGranted.join(', ')}`);
    const { capability, reason } = await this.client.readCapability(
      { fhirBaseUrl: e.fhirBaseUrl } as ConnectedSource, granted_.accessToken, Math.floor(Date.now() / 1000));
    const narrowed = capability ? narrowTypes(capability, wanted) : { keep: wanted, dropped: [] as { type: string; reason: string }[] };
    if (!capability) this.options.log?.(`capability: ${display}: could not read the provider's capability statement (${reason}); using the granted scopes only`);
    else if (narrowed.dropped.length) this.options.log?.(`capability: ${display}: not asking for ${narrowed.dropped.map((d) => `${d.type} (${d.reason})`).join(', ')}`);

    // A reconnect finishes on the state its /reconnect handed out (yourphr#705): it lands on the
    // source the patient clicked, and only if the provider signed them in for that source's patient.
    // Otherwise a family or proxy login that picked another patient would put that patient's grant on
    // this source, or on another of the caller's sources, while the page said this one reconnected.
    const state = str('state');
    const pending = state === '' ? undefined : this.pendingReconnects.get(state);
    const target = pending && pending.username === ctx.username && pending.catalogId === publicId && pending.expiresAt > Date.now()
      ? await sources.owned(ctx, pending.sourceId)
      : undefined;
    // The code is spent once the exchange succeeded, so this reconnect is finished either way.
    if (pending && pending.username === ctx.username && pending.catalogId === publicId) this.pendingReconnects.delete(state);
    if (target) {
      const base = (u: string): string => u.trim().replace(/\/+$/, '').toLowerCase();
      if (base(target.fhirBaseUrl) !== base(e.fhirBaseUrl) || target.patient !== granted_.patient) {
        throw new ApiError(409, `${target.display} was not reconnected: the provider signed you in for a different patient than this source holds. Nothing was changed. Click Reconnect again and choose the same patient as before.`,
          { error_code: 'reconnect_patient_mismatch' });
      }
    }
    // The caller already holds this server and patient (yourphr#705): a reconnect, or a second
    // connect of the same provider. Either way the grant goes onto that source, never a duplicate
    // whose records the store would refuse as cross-source collisions.
    const existing = target ?? await sources.sameSource(ctx, e.fhirBaseUrl, granted_.patient);
    const grant = {
      tokenUrl: granted_.tokenUrl, clientId: e.clientId, resourceTypes: narrowed.keep,
      accessToken: granted_.accessToken, refreshToken: granted_.refreshToken, expiresAt: granted_.expiresAt,
      // A reconnect whose CapabilityStatement could not be read keeps the one the source already has.
      capability: capability ? encodeCapability(capability) : (existing?.capability ?? ''), grantedScopes: granted_.scope,
    };
    const source = existing
      ? await sources.reauthorize(ctx, existing, grant)
      : await sources.add(ctx, {
        userId: ctx.username, display, fhirBaseUrl: e.fhirBaseUrl, patient: granted_.patient,
        platformType: e.platformType || 'ehr', environment: e.environment, ...grant,
      });
    // The initial import (or, reconnected, the catch-up sync) runs in the background, as Go's does;
    // the page follows it on the event stream.
    sources.syncInBackground(ctx, source);
    return { source: sourceShape(source, undefined), data: { status: existing ? 'reconnected' : 'import_started' } };
  }

  // --- provisioning ----------------------------------------------------------------------------

  /**
   * Provision-then-preserve seeding (yourphr#291/#304): creates a missing entry, fills credentials
   * into a row that has none, and NEVER overwrites an operator's edits. Idempotent — safe at every
   * startup. A seed that fails the URL rules is logged and skipped, never fatal.
   */
  async seed(seeds: CatalogWrite[]): Promise<void> {
    for (const s of seeds) {
      const existing = await this.provider.byDisplay(s.display);
      if (!existing) {
        const fields = this.merge(s);
        try {
          this.checkUrls(fields);
        } catch (err) {
          this.options.log?.(`catalog seed "${s.display}" skipped: ${(err as Error).message}`);
          continue;
        }
        await this.provider.create(fields);
        continue;
      }
      if (existing.clientId === '' && (s.clientId ?? '') !== '') {
        const secret = await this.provider.clientSecretFor(existing.id);
        await this.provider.update(existing.id, { ...this.merge({ ...existing, clientSecret: undefined }, existing, secret), clientId: s.clientId ?? '', clientSecret: s.clientSecret ?? secret, enabled: s.enabled ? true : existing.enabled });
      }
    }
  }

  /** One-way by display name, for the migration principal only; an operator's existing entry is never touched. */
  async importLegacy(ctx: ApiContext, entries: CatalogWrite[]): Promise<CatalogImportReport> {
    if (ctx.system === '') throw new ApiError(403, 'legacy import is the migration tool\'s alone');
    const report: CatalogImportReport = { imported: [], skippedExisting: [], rejected: [] };
    const existing = new Set((await this.provider.list()).map((e) => e.display));
    for (const e of entries) {
      if (existing.has(e.display)) {
        report.skippedExisting.push(e.display);
        continue;
      }
      if (e.environment !== 'sandbox' && e.environment !== 'production') {
        report.rejected.push({ display: e.display, reason: `environment "${String(e.environment)}" is neither sandbox nor production` });
        continue;
      }
      try {
        await this.createEntry(ctx, e);
        existing.add(e.display);
        report.imported.push(e.display);
      } catch (err) {
        report.rejected.push({ display: e.display, reason: (err as Error).message });
      }
    }
    return report;
  }

  /** The catalog lives in the app database, which the backup coordinator copies whole. */
  async backup(): Promise<BackupData> {
    return { manager: this.name, takenAt: new Date().toISOString() };
  }

  async restore(): Promise<void> { /* restored with the app database */ }
}
