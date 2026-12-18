/**
 * Connected-source storage (yourphr#612): what a member DID connect — OAuth credentials included —
 * and the dynamic client that may ride with a source (yourphr#540's DCR). The manager decides;
 * this stores and returns. Every operation that reads credentials is here so the lint can see it.
 */
export interface ConnectedSource {
  id: number;
  userId: string;
  display: string;
  fhirBaseUrl: string;
  tokenUrl: string;
  clientId: string;
  patient: string;
  resourceTypes: string[];
  accessToken: string;
  refreshToken: string;
  /** unix seconds; 0 = unknown, treated as expired so the first pass refreshes. */
  expiresAt: number;
  lastSyncAt: number;
  /** Go's platform_type / environment; '' when unknown — never guessed (yourphr#594). */
  platformType: string;
  environment: string;
  /**
   * The distilled CapabilityStatement this server published, as JSON (yourphr#756); '' when it has
   * never been read, or was read and could not be used. A cache of what the server said, never a
   * source of truth — see src/sources/capability.ts.
   */
  capability: string;
  /**
   * The scopes the server GRANTED, as it stated them in the token response (yourphr#757) — the
   * truth about what this connection may read, which can be narrower than what was requested. ''
   * when the server omitted the field, and then the catalog entry's request stands.
   */
  grantedScopes: string;
}

export type NewSource = Omit<ConnectedSource, 'id' | 'lastSyncAt' | 'platformType' | 'environment' | 'capability' | 'grantedScopes'> & Partial<Pick<ConnectedSource, 'platformType' | 'environment' | 'capability' | 'grantedScopes'>>;

/**
 * What a fresh authorization replaces on a source that already exists (yourphr#705): the tokens and
 * everything the grant decided. The client id is here on purpose: a provider app re-registered
 * under a new client is exactly when a source must be reconnected. Who the source belongs to, which
 * server and patient it reads, its name and its sync history are not: that is what makes it the
 * same source.
 */
export type Reauthorization = Pick<ConnectedSource, 'tokenUrl' | 'clientId' | 'resourceTypes' | 'accessToken' | 'refreshToken' | 'expiresAt' | 'capability' | 'grantedScopes'>;

export interface DynamicClient {
  clientId: string;
  clientSecret: string;
  registrationAccessToken: string;
  registrationClientUri: string;
}

/**
 * Where a document a source's records point at stands (yourphr#776). Bookkeeping about the FETCH,
 * never the document: the bytes are a `Binary` in the records store, and a record held there is
 * what "stored" means. This is what lets a sync leave a failed document alone until it is worth
 * asking again, and say why.
 *
 *   - `stored`       the Binary is held.
 *   - `retry`        the provider did not answer, or answered something a second try may change.
 *   - `unavailable`  refused (403) or gone (404/410), or held by another connected source. Asked again
 *                    rarely, and at once if the grant changes.
 *   - `too-large`    bigger than this instance keeps; asked again only if the limit is raised.
 *   - `invalid`      arrived empty or not matching the hash the DocumentReference states.
 */
export type DocumentState = 'stored' | 'retry' | 'unavailable' | 'too-large' | 'invalid';

export interface DocumentStatus {
  /** The `Binary` id the attachment names — with the source, what identifies one document. */
  binaryId: string;
  /** The record that points at it, as "Type/id" (the first one found, when several do). */
  owner: string;
  state: DocumentState;
  /** Why, in the provider's or this client's words; '' when stored. Holds no record content. */
  reason: string;
  httpStatus: number;
  attempts: number;
  /** unix seconds. */
  lastAttemptAt: number;
  /** unix seconds; do not ask again before this. 0 = whenever the next sync comes. */
  nextAttemptAt: number;
  /** Bytes of content when known: stored, or the size that was too large. */
  sizeBytes: number;
  contentType: string;
}

export type DocumentCounts = Record<DocumentState, number>;

export abstract class BaseSourcesProvider {
  abstract initialize(): Promise<void>;
  abstract add(source: NewSource): Promise<ConnectedSource>;
  abstract byId(id: number): Promise<ConnectedSource | undefined>;
  abstract list(): Promise<ConnectedSource[]>;
  abstract count(): Promise<number>;
  abstract clearTokens(id: number): Promise<void>;
  abstract updateCapability(id: number, capability: string): Promise<void>;
  abstract updateGrantedScopes(id: number, scopes: string): Promise<void>;
  abstract updateTokenUrl(id: number, tokenUrl: string): Promise<void>;
  abstract updateTokens(id: number, accessToken: string, refreshToken: string, expiresAt: number): Promise<void>;
  /** A reconnect (yourphr#705): every field of `Reauthorization` in one write, so no half-new source is ever read. */
  abstract reauthorize(id: number, fields: Reauthorization): Promise<void>;
  abstract markSynced(id: number, at: number): Promise<void>;
  abstract remove(id: number): Promise<void>;
  abstract saveDynamicClient(sourceId: number, client: DynamicClient): Promise<void>;
  abstract dynamicClientFor(sourceId: number): Promise<DynamicClient | undefined>;

  /** Every document status a source has, by Binary id. */
  abstract documentStatuses(sourceId: number): Promise<Map<string, DocumentStatus>>;
  abstract saveDocumentStatus(sourceId: number, status: DocumentStatus): Promise<void>;
  abstract documentCounts(sourceId: number): Promise<DocumentCounts>;
  /**
   * Let the documents that were refused or failed be asked for at the next sync — what a changed
   * grant calls for, since a refusal may have been the old grant's.
   */
  abstract resetDocumentRetries(sourceId: number): Promise<void>;
}
