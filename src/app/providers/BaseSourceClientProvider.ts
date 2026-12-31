/**
 * The source client (yourphr#612, #613): how this instance talks to a provider — the SMART
 * authorization that connects a source, token refresh, and record fetching. OPTIONAL (decision
 * Q6): an instance with no connected sources never loads the URL-fetching path; the Null provider
 * refuses to connect and to sync, and says why.
 */
import type { RecordsWriter } from './BaseRecordsProvider.js';
import type { ConnectedSource } from './BaseSourcesProvider.js';
import type { SourceCapability } from '../../sources/capability.js';
import type { AttachmentRef } from '../../sources/attachments.js';
import type { Binary } from '@medplum/fhirtypes';

export interface RefreshedTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  tokenUrl: string;
  /** The grant as the refresh restated it (yourphr#757); '' when the server said nothing. */
  scope: string;
}
export interface FetchReport {
  received: number;
  created: number;
  updated: number;
  /** Already held and identical, so not written (yourphr#781). Optional: a client may not know. */
  unchanged?: number;
  /** Older provider copies left out because a newer record is stored (yourphr#252). */
  stale?: number;
  /** Pages fetched for this type, so a sync can budget across types (yourphr#759). */
  pages?: number;
  /** The per-type page budget ran out before the provider did; what arrived is kept. */
  truncated?: boolean;
  /**
   * What the client had to do differently for this type, when it did — e.g. asking once per
   * category because the server refused a plain patient search (yourphr#754). Surfaced in the job
   * and the log so a partial or unusual fetch explains itself; absent when nothing notable happened.
   */
  detail?: string;
}

/** A catalog entry as the client needs it: the app registered with the provider. */
export interface SmartApp {
  fhirBaseUrl: string;
  clientId: string;
  /** Set only for a confidential client. */
  clientSecret?: string;
  /** 'private_key_jwt' (yourphr#1050): authenticate with the instance's SMART client key, not the secret. '' = the secret rule. */
  tokenAuthMethod?: string;
  /** The catalog entry's environment: a 'sandbox' entry signs with the non-production key when one is set (yourphr#1050). */
  environment?: string;
  scopes: string[];
  /** An operator-supplied authorization endpoint, when discovery's is wrong for this provider. */
  authorizeUrlOverride?: string;
}

export interface AuthorizationStart { authorizeUrl: string; state: string; codeVerifier: string }
export interface AuthorizationResult {
  tokenUrl: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  patient: string;
  /**
   * The scopes the server GRANTED (yourphr#757). SMART App Launch makes `scope` a required field of
   * the access token response — "Scope of access authorized. Note that this can be different from
   * the scopes requested by the app" — so this, not the catalog entry's request, is what the
   * connection may actually read. '' when a (non-conformant) server omitted it.
   */
  scope: string;
}

/** Where a client call failed — the manager turns the stage into the caller-facing message. */
export class SourceClientError extends Error {
  constructor(readonly stage: 'discovery' | 'exchange' | 'refresh' | 'fetch' | 'unavailable', message: string) {
    super(message);
  }
}

export abstract class BaseSourceClientProvider {
  abstract readonly name: string;
  /** Discover the provider and build the authorization URL a member is sent to. */
  abstract beginAuthorization(app: SmartApp, redirectUri: string): Promise<AuthorizationStart>;
  /** Exchange the returned code for tokens; the patient the token is scoped to, '' when the provider gave none. */
  abstract completeAuthorization(app: SmartApp, redirectUri: string, code: string, codeVerifier: string): Promise<AuthorizationResult>;
  /**
   * Refresh an expiring token; discovers the token endpoint once when the source has none.
   * `clientSecret` is the catalog entry's, for a confidential client (yourphr#872): a refresh must
   * authenticate the same way the code exchange did, or the provider answers `invalid_client`.
   * `tokenAuthMethod` is the entry's too: 'private_key_jwt' signs with the instance key (yourphr#1050).
   */
  abstract refresh(source: ConnectedSource, nowSeconds: number, clientSecret?: string, tokenAuthMethod?: string, environment?: string): Promise<RefreshedTokens>;
  /** Every page of one resource type for the source's patient, written through the door. (Not named after the browser API on purpose: the HTTP-boundary guard reads that word as a network call.) */
  /**
   * The server's CapabilityStatement, distilled (yourphr#756) — undefined with a reason when it
   * cannot be read, which is never fatal. On the client because the client is what talks to
   * providers; the manager decides what to do with the answer.
   */
  abstract readCapability(source: ConnectedSource, accessToken: string, nowSeconds: number): Promise<{ capability?: SourceCapability; reason: string }>;

  /**
   * The whole record in one operation — `Patient/{id}/$everything` — for a server that advertises
   * it (yourphr#758). undefined means "not attempted"; a throw means it was attempted and refused,
   * and the caller falls back to per-type searches either way.
   */
  abstract fetchEverything(source: ConnectedSource, accessToken: string, writer: RecordsWriter, maxPages: number): Promise<FetchReport>;

  abstract fetchPages(source: ConnectedSource, resourceType: string, accessToken: string, writer: RecordsWriter, maxPages: number): Promise<FetchReport>;

  /**
   * One document a record points at (yourphr#776): the `Binary` its attachment names, fetched with
   * the source's token. Yields the resource and stores nothing — the caller writes it through the
   * door. Throws `AttachmentFetchError` for a document that could not be had, which the caller
   * records and moves past; it never throws for a reason that belongs to the whole sync.
   */
  abstract fetchDocument(source: ConnectedSource, accessToken: string, ref: AttachmentRef, maxBytes: number): Promise<Binary>;

  /**
   * Debug only: one GET of `url` (on the source's own FHIR server; the caller checks)
   * with the source's token, answered as status, content type and raw body. Nothing is stored.
   * Never throws for an HTTP status.
   */
  async probe(_source: ConnectedSource, _accessToken: string, _url: string, _accept = 'application/fhir+json'): Promise<{ status: number; contentType: string; body: Buffer }> {
    throw new SourceClientError('unavailable', 'this source client cannot probe');
  }

  /**
   * Whether this client can read a record by id (yourphr#280). A client that cannot is simply
   * never asked: the reference pass is skipped rather than reported as failing.
   */
  readonly readsReferences: boolean = false;

  /**
   * One record a patient's records point at — `GET {base}/{type}/{id}` with the source's token —
   * stored through the caller's writer (yourphr#280). Throws `FhirHttpError` for a refusal, which
   * the caller records and moves past.
   */
  async readReferenced(_source: ConnectedSource, _accessToken: string, _writer: RecordsWriter, _type: string, _id: string): Promise<FetchReport> {
    throw new SourceClientError('unavailable', 'this source client cannot read a record by id');
  }
}

/** The inert default: nothing is reached, and every attempt says so rather than pretending. */
export class NullSourceClientProvider extends BaseSourceClientProvider {
  readonly name = 'null';
  private refuse(what: string): never {
    throw new SourceClientError('unavailable', `no source client is configured (sources.client.provider = null): ${what}`);
  }
  async beginAuthorization(): Promise<AuthorizationStart> { return this.refuse('a provider cannot be authorized'); }
  async completeAuthorization(): Promise<AuthorizationResult> { return this.refuse('a provider cannot be connected'); }
  async refresh(): Promise<RefreshedTokens> { return this.refuse('tokens cannot be refreshed'); }
  async readCapability(): Promise<{ capability?: SourceCapability; reason: string }> { return { reason: 'no source client is configured' }; }
  async fetchEverything(): Promise<FetchReport> { return this.refuse('nothing can be synced'); }
  async fetchPages(): Promise<FetchReport> { return this.refuse('nothing can be synced'); }
  async fetchDocument(): Promise<Binary> { return this.refuse('nothing can be synced'); }
}
