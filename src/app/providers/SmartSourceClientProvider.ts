/** The SMART on FHIR source client (yourphr#612, #613) over src/smart (authorize, exchange, refresh) and src/sync (paging). */
import { randomUUID } from 'node:crypto';
import {
  FhirHttpError, clientKeyFor, SmartClient, generateVerifier, plainSearch, readCapability, refusalReason, refusalWantsMoreParameters, searchesAfterRefusal, syncFrom, syncResource, fetchAttachment,
  type AttachmentRef, type ClientKey, type Endpoints, type SmartConfig, type SourceCapability,
} from '../../sources/index.js';
import { BaseSourceClientProvider, SourceClientError, type AuthorizationResult, type AuthorizationStart, type FetchReport, type RefreshedTokens, type SmartApp } from './BaseSourceClientProvider.js';
import { OutboundHttp, type EgressPolicy, type Transport } from '../../http/index.js';
import type { ConnectedSource } from './BaseSourcesProvider.js';
import type { RecordsWriter } from './BaseRecordsProvider.js';
import type { Binary } from '@medplum/fhirtypes';

export class SmartSourceClientProvider extends BaseSourceClientProvider {
  readonly name = 'smart';
  /**
   * `clientKey` is the instance's SMART client key (yourphr#1050), when one is configured; it signs
   * for production entries. `nonProdClientKey` is the optional second key for sandbox
   * (non-production) entries: Epic wants a different JWK Set URL and key for each.
   */
  constructor(private readonly options: { policy?: EgressPolicy; transport?: Transport; clientKey?: ClientKey; nonProdClientKey?: ClientKey } = {}) { super(); }

  private keyFor(environment: string | undefined): ClientKey | undefined {
    return clientKeyFor(environment, { production: this.options.clientKey, nonProduction: this.options.nonProdClientKey });
  }

  /** How the token request authenticates: the instance key for a private_key_jwt entry, else the secret rule. */
  private auth(clientSecret: string | undefined, tokenAuthMethod: string | undefined, environment: string | undefined): Pick<SmartConfig, 'clientSecret' | 'tokenAuthMethod' | 'clientKey'> {
    return tokenAuthMethod === 'private_key_jwt'
      ? { tokenAuthMethod: 'private_key_jwt', clientKey: this.keyFor(environment) }
      : { clientSecret: clientSecret || undefined };
  }

  private clientFor(app: SmartApp, redirectUri: string): SmartClient {
    return new SmartClient({ fhirBaseUrl: app.fhirBaseUrl, clientId: app.clientId, ...this.auth(app.clientSecret, app.tokenAuthMethod, app.environment), redirectUri, scopes: app.scopes, policy: this.options.policy, transport: this.options.transport });
  }

  private async discover(client: SmartClient, app: SmartApp): Promise<Endpoints> {
    let endpoints: Endpoints;
    try {
      endpoints = await client.discover();
    } catch (err) {
      throw new SourceClientError('discovery', `SMART discovery failed: ${(err as Error).message}`);
    }
    return app.authorizeUrlOverride ? { ...endpoints, authorization: app.authorizeUrlOverride } : endpoints;
  }

  async beginAuthorization(app: SmartApp, redirectUri: string): Promise<AuthorizationStart> {
    // Said before the patient is sent to the provider, not after they sign in there for nothing.
    if (app.tokenAuthMethod === 'private_key_jwt' && !this.keyFor(app.environment)) {
      throw new SourceClientError('unavailable', 'this provider uses private_key_jwt, but no SMART client key is configured on this instance (YOURPHR_SMART_PRIVATE_KEY or YOURPHR_SMART_PRIVATE_KEY_FILE)');
    }
    const client = this.clientFor(app, redirectUri);
    const endpoints = await this.discover(client, app);
    const state = randomUUID();
    const codeVerifier = generateVerifier();
    return { authorizeUrl: client.authorizeUrl(endpoints, state, codeVerifier), state, codeVerifier };
  }

  async completeAuthorization(app: SmartApp, redirectUri: string, code: string, codeVerifier: string): Promise<AuthorizationResult> {
    const client = this.clientFor(app, redirectUri);
    const endpoints = await this.discover(client, app);
    try {
      const token = await client.exchangeCode(endpoints, code, codeVerifier);
      return {
        tokenUrl: endpoints.token,
        accessToken: token.accessToken,
        refreshToken: token.refreshToken ?? '',
        expiresAt: token.expiresAt ? Math.floor(token.expiresAt.getTime() / 1000) : 0,
        patient: (token.patient ?? '').trim(),
        scope: (token.scope ?? '').trim(),
      };
    } catch (err) {
      throw new SourceClientError('exchange', `token exchange failed: ${(err as Error).message}`);
    }
  }

  async refresh(source: ConnectedSource, nowSeconds: number, clientSecret?: string, tokenAuthMethod?: string, environment?: string): Promise<RefreshedTokens> {
    const client = new SmartClient({ fhirBaseUrl: source.fhirBaseUrl, clientId: source.clientId, ...this.auth(clientSecret, tokenAuthMethod, environment), redirectUri: 'unused-for-refresh', scopes: [], policy: this.options.policy, transport: this.options.transport });
    // A migrated source arrives without a token endpoint (Go re-discovered every time, yourphr#584): discover once.
    const tokenUrl = source.tokenUrl === '' ? (await client.discover()).token : source.tokenUrl;
    const endpoints: Endpoints = { authorization: 'unused-for-refresh', token: tokenUrl };
    const token = await client.refresh(endpoints, source.refreshToken);
    return {
      accessToken: token.accessToken,
      refreshToken: token.refreshToken ?? source.refreshToken, // some providers rotate, some repeat — keep whichever is newest
      expiresAt: token.expiresAt ? Math.floor(token.expiresAt.getTime() / 1000) : nowSeconds + 3600,
      tokenUrl,
      scope: (token.scope ?? '').trim(),
    };
  }

  async readCapability(source: ConnectedSource, accessToken: string, nowSeconds: number): Promise<{ capability?: SourceCapability; reason: string }> {
    return readCapability(source.fhirBaseUrl, accessToken, { policy: this.options.policy, transport: this.options.transport, nowSeconds });
  }

  /**
   * `Patient/{id}/$everything` (yourphr#758): one operation instead of a search per type, where the
   * server advertises it. The answer is an ordinary searchset Bundle, so paging, the same-origin
   * `next` check and the page budget all apply unchanged.
   */
  async fetchEverything(source: ConnectedSource, accessToken: string, writer: RecordsWriter, maxPages: number): Promise<FetchReport> {
    const url = `${source.fhirBaseUrl}/Patient/${encodeURIComponent(source.patient)}/$everything?_count=100`;
    const r = await syncFrom(url, { writer, accessToken, maxPages, policy: this.options.policy, transport: this.options.transport });
    return { received: r.received, created: r.created, updated: r.updated, ...(r.stale ? { stale: r.stale } : {}), unchanged: r.unchanged, pages: r.pages, truncated: r.truncated };
  }

  async fetchPages(source: ConnectedSource, resourceType: string, accessToken: string, writer: RecordsWriter, maxPages: number): Promise<FetchReport> {
    const patient = encodeURIComponent(source.patient);
    // Patient is READ by id, never searched: `Patient?patient=` names a parameter Patient does not
    // have, and Epic refuses it (yourphr#753; Go read it by id too).
    if (resourceType === 'Patient') {
      const one = await syncResource(`${source.fhirBaseUrl}/Patient/${patient}`, { writer, accessToken, policy: this.options.policy, transport: this.options.transport });
      return { received: one.received, created: one.created, updated: one.updated, ...(one.stale ? { stale: one.stale } : {}), unchanged: one.unchanged, pages: one.pages };
    }

    const search = async (params: Record<string, string>): Promise<FetchReport> => {
      const query = Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
      const r = await syncFrom(`${source.fhirBaseUrl}/${resourceType}?${query}&_count=100`, { writer, accessToken, maxPages, policy: this.options.policy, transport: this.options.transport });
      return { received: r.received, created: r.created, updated: r.updated, ...(r.stale ? { stale: r.stale } : {}), unchanged: r.unchanged, pages: r.pages, truncated: r.truncated };
    };

    try {
      return await search(plainSearch(source.patient).params);
    } catch (err) {
      // A server may insist on more than `patient` — Epic and Oracle Health both refuse an
      // unqualified Observation search, as US Core allows (yourphr#754), and athenahealth an
      // unqualified MedicationRequest one. Asking once per category, or once naming every intent,
      // is the second attempt; anything else keeps the original refusal.
      const fanOut = refusalWantsMoreParameters(err) ? searchesAfterRefusal(resourceType, source.patient) : [];
      if (fanOut.length === 0) throw err;

      const total: FetchReport = { received: 0, created: 0, updated: 0, unchanged: 0, pages: 0, truncated: false };
      const refused: string[] = [];
      for (const plan of fanOut) {
        try {
          const part = await search(plan.params);
          total.received += part.received;
          total.created += part.created;
          total.updated += part.updated;
          total.unchanged = (total.unchanged ?? 0) + (part.unchanged ?? 0);
          if (part.stale) total.stale = (total.stale ?? 0) + part.stale;
          total.pages = (total.pages ?? 0) + (part.pages ?? 0);
          total.truncated = total.truncated || (part.truncated ?? false);
        } catch (inner) {
          // One category refused must not cost the other eight; a category the server has nothing
          // for is normal. Only a token the server rejects ends the type, as it ends the sync.
          if (inner instanceof FhirHttpError && inner.status === 401) throw inner;
          refused.push(`${plan.category} (${inner instanceof FhirHttpError ? `HTTP ${inner.status}` : (inner as Error).message.slice(0, 60)})`);
        }
      }
      if (refused.length === fanOut.length) throw err; // nothing worked: the first refusal is the honest answer
      const said = refusalReason(err);
      total.detail = `asked by ${fanOut[0]?.category === 'intent' || fanOut[0]?.category === 'date' ? fanOut[0].category : 'category'} after ${said === '' ? 'a refusal' : `"${said}"`}: ${fanOut.length - refused.length} of ${fanOut.length} answered`
        + (refused.length ? `, refused ${refused.join(', ')}` : '');
      return total;
    }
  }

  /** A document's `Binary`, read as the provider's own FHIR server serves it, with the source's token (yourphr#776). */
  override readonly readsReferences = true;

  /** A referenced Practitioner, PractitionerRole, Organization or Location, read by id (yourphr#280). */
  override async readReferenced(source: ConnectedSource, accessToken: string, writer: RecordsWriter, type: string, id: string): Promise<FetchReport> {
    const one = await syncResource(`${source.fhirBaseUrl}/${type}/${encodeURIComponent(id)}`, { writer, accessToken, policy: this.options.policy, transport: this.options.transport });
    return { received: one.received, created: one.created, updated: one.updated, ...(one.stale ? { stale: one.stale } : {}), unchanged: one.unchanged, pages: one.pages };
  }

  async fetchDocument(_source: ConnectedSource, accessToken: string, ref: AttachmentRef, maxBytes: number): Promise<Binary> {
    return fetchAttachment(ref, { accessToken, maxBytes, policy: this.options.policy, transport: this.options.transport });
  }

  override async probe(_source: ConnectedSource, accessToken: string, url: string, accept = 'application/fhir+json'): Promise<{ status: number; contentType: string; body: Buffer }> {
    const http = new OutboundHttp({ policy: this.options.policy, transport: this.options.transport });
    const r = await http.get(url, { headers: { authorization: `Bearer ${accessToken}`, accept } });
    const type = r.headers['content-type'];
    return { status: r.status, contentType: (Array.isArray(type) ? type[0] : type) ?? '', body: r.body };
  }
}
