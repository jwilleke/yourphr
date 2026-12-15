/** The connected_sources and dynamic_clients tables in the app database (yourphr#612). */
import type Database from 'better-sqlite3-multiple-ciphers';
import { BaseSourcesProvider, type ConnectedSource, type DocumentCounts, type DocumentState, type DocumentStatus, type DynamicClient, type NewSource, type Reauthorization } from './BaseSourcesProvider.js';

export class SqliteSourcesProvider extends BaseSourcesProvider {
  constructor(private readonly db: InstanceType<typeof Database>) {
    super();
    db.exec(`CREATE TABLE IF NOT EXISTS connected_sources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      display TEXT NOT NULL,
      fhir_base_url TEXT NOT NULL,
      token_url TEXT NOT NULL,
      client_id TEXT NOT NULL,
      patient TEXT NOT NULL,
      resource_types TEXT NOT NULL,
      access_token TEXT NOT NULL,
      refresh_token TEXT NOT NULL DEFAULT '',
      expires_at INTEGER NOT NULL DEFAULT 0,
      platform_type TEXT NOT NULL DEFAULT '',
      environment TEXT NOT NULL DEFAULT '',
      last_sync_at INTEGER NOT NULL DEFAULT 0,
      capability TEXT NOT NULL DEFAULT '',
      granted_scopes TEXT NOT NULL DEFAULT ''
    )`);
    db.exec(`CREATE TABLE IF NOT EXISTS dynamic_clients (
      source_id INTEGER PRIMARY KEY,
      client_id TEXT NOT NULL,
      client_secret TEXT NOT NULL DEFAULT '',
      registration_access_token TEXT NOT NULL DEFAULT '',
      registration_client_uri TEXT NOT NULL DEFAULT '',
      registered_at TEXT NOT NULL
    )`);
    // Where each document a source's records point at stands (yourphr#776). No content, no PHI: the
    // bytes live in the records store as a Binary, this only remembers what the fetch did.
    db.exec(`CREATE TABLE IF NOT EXISTS document_fetches (
      source_id INTEGER NOT NULL,
      binary_id TEXT NOT NULL,
      owner TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      http_status INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_attempt_at INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL DEFAULT 0,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      content_type TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (source_id, binary_id)
    )`);
  }

  async initialize(): Promise<void> { /* schema ensured in the constructor */ }

  private toSource(r: Record<string, unknown>): ConnectedSource {
    return {
      id: r['id'] as number, userId: r['user_id'] as string, display: r['display'] as string, fhirBaseUrl: r['fhir_base_url'] as string,
      tokenUrl: r['token_url'] as string, clientId: r['client_id'] as string, patient: r['patient'] as string,
      resourceTypes: (r['resource_types'] as string).split(',').filter(Boolean), accessToken: r['access_token'] as string,
      refreshToken: r['refresh_token'] as string, expiresAt: r['expires_at'] as number, lastSyncAt: r['last_sync_at'] as number,
      platformType: (r['platform_type'] as string | undefined) ?? '', environment: (r['environment'] as string | undefined) ?? '',
      capability: (r['capability'] as string | undefined) ?? '',
      grantedScopes: (r['granted_scopes'] as string | undefined) ?? '',
    };
  }

  async add(source: NewSource): Promise<ConnectedSource> {
    const info = this.db
      .prepare(`INSERT INTO connected_sources (user_id, display, fhir_base_url, token_url, client_id, patient, resource_types, access_token, refresh_token, expires_at, platform_type, environment)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(source.userId, source.display, source.fhirBaseUrl, source.tokenUrl, source.clientId, source.patient, source.resourceTypes.join(','),
        source.accessToken, source.refreshToken, source.expiresAt, source.platformType ?? '', source.environment ?? '');
    return (await this.byId(Number(info.lastInsertRowid)))!;
  }

  async byId(id: number): Promise<ConnectedSource | undefined> {
    const r = this.db.prepare('SELECT * FROM connected_sources WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r ? this.toSource(r) : undefined;
  }

  async list(): Promise<ConnectedSource[]> {
    return (this.db.prepare('SELECT * FROM connected_sources ORDER BY id').all() as Record<string, unknown>[]).map((r) => this.toSource(r));
  }

  async count(): Promise<number> {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM connected_sources').get() as { n: number }).n;
  }

  async clearTokens(id: number): Promise<void> {
    this.db.prepare("UPDATE connected_sources SET access_token = '', refresh_token = '', expires_at = 0 WHERE id = ?").run(id);
  }

  /** The distilled CapabilityStatement (yourphr#756). '' means never read, or read and unusable. */
  async updateCapability(id: number, capability: string): Promise<void> {
    this.db.prepare('UPDATE connected_sources SET capability = ? WHERE id = ?').run(capability, id);
  }

  /** What the server said it granted (yourphr#757) — restated on every refresh. */
  async updateGrantedScopes(id: number, scopes: string): Promise<void> {
    this.db.prepare('UPDATE connected_sources SET granted_scopes = ? WHERE id = ?').run(scopes, id);
  }

  async updateTokenUrl(id: number, tokenUrl: string): Promise<void> {
    this.db.prepare('UPDATE connected_sources SET token_url = ? WHERE id = ?').run(tokenUrl, id);
  }

  async updateTokens(id: number, accessToken: string, refreshToken: string, expiresAt: number): Promise<void> {
    this.db.prepare('UPDATE connected_sources SET access_token = ?, refresh_token = ?, expires_at = ? WHERE id = ?').run(accessToken, refreshToken, expiresAt, id);
  }

  async reauthorize(id: number, f: Reauthorization): Promise<void> {
    this.db.prepare(`UPDATE connected_sources SET token_url = ?, client_id = ?, resource_types = ?, access_token = ?, refresh_token = ?, expires_at = ?,
                       capability = ?, granted_scopes = ? WHERE id = ?`)
      .run(f.tokenUrl, f.clientId, f.resourceTypes.join(','), f.accessToken, f.refreshToken, f.expiresAt, f.capability, f.grantedScopes, id);
  }

  async markSynced(id: number, at: number): Promise<void> {
    this.db.prepare('UPDATE connected_sources SET last_sync_at = ? WHERE id = ?').run(at, id);
  }

  async remove(id: number): Promise<void> {
    this.db.prepare('DELETE FROM document_fetches WHERE source_id = ?').run(id);
    this.db.prepare('DELETE FROM dynamic_clients WHERE source_id = ?').run(id);
    this.db.prepare('DELETE FROM connected_sources WHERE id = ?').run(id);
  }

  async saveDynamicClient(sourceId: number, client: DynamicClient): Promise<void> {
    this.db
      .prepare(`INSERT INTO dynamic_clients (source_id, client_id, client_secret, registration_access_token, registration_client_uri, registered_at)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(source_id) DO UPDATE SET client_id=excluded.client_id, client_secret=excluded.client_secret,
                  registration_access_token=excluded.registration_access_token, registration_client_uri=excluded.registration_client_uri, registered_at=excluded.registered_at`)
      .run(sourceId, client.clientId, client.clientSecret, client.registrationAccessToken, client.registrationClientUri, new Date().toISOString());
  }

  async dynamicClientFor(sourceId: number): Promise<DynamicClient | undefined> {
    const row = this.db.prepare('SELECT * FROM dynamic_clients WHERE source_id = ?').get(sourceId) as Record<string, string> | undefined;
    return row ? { clientId: row['client_id'] ?? '', clientSecret: row['client_secret'] ?? '', registrationAccessToken: row['registration_access_token'] ?? '', registrationClientUri: row['registration_client_uri'] ?? '' } : undefined;
  }

  async documentStatuses(sourceId: number): Promise<Map<string, DocumentStatus>> {
    const rows = this.db.prepare('SELECT * FROM document_fetches WHERE source_id = ?').all(sourceId) as Record<string, unknown>[];
    return new Map(rows.map((r) => [r['binary_id'] as string, {
      binaryId: r['binary_id'] as string, owner: r['owner'] as string, state: r['state'] as DocumentState, reason: r['reason'] as string,
      httpStatus: r['http_status'] as number, attempts: r['attempts'] as number, lastAttemptAt: r['last_attempt_at'] as number,
      nextAttemptAt: r['next_attempt_at'] as number, sizeBytes: r['size_bytes'] as number, contentType: r['content_type'] as string,
    }]));
  }

  async saveDocumentStatus(sourceId: number, s: DocumentStatus): Promise<void> {
    this.db
      .prepare(`INSERT INTO document_fetches (source_id, binary_id, owner, state, reason, http_status, attempts, last_attempt_at, next_attempt_at, size_bytes, content_type)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(source_id, binary_id) DO UPDATE SET owner=excluded.owner, state=excluded.state, reason=excluded.reason, http_status=excluded.http_status,
                  attempts=excluded.attempts, last_attempt_at=excluded.last_attempt_at, next_attempt_at=excluded.next_attempt_at, size_bytes=excluded.size_bytes, content_type=excluded.content_type`)
      .run(sourceId, s.binaryId, s.owner, s.state, s.reason.slice(0, 300), s.httpStatus, s.attempts, s.lastAttemptAt, s.nextAttemptAt, s.sizeBytes, s.contentType);
  }

  async documentCounts(sourceId: number): Promise<DocumentCounts> {
    const counts: DocumentCounts = { stored: 0, retry: 0, unavailable: 0, 'too-large': 0, invalid: 0 };
    for (const r of this.db.prepare('SELECT state, COUNT(*) AS n FROM document_fetches WHERE source_id = ? GROUP BY state').all(sourceId) as { state: DocumentState; n: number }[]) {
      if (r.state in counts) counts[r.state] = r.n;
    }
    return counts;
  }

  async resetDocumentRetries(sourceId: number): Promise<void> {
    this.db.prepare("UPDATE document_fetches SET next_attempt_at = 0 WHERE source_id = ? AND state IN ('retry', 'unavailable', 'invalid')").run(sourceId);
  }
}
