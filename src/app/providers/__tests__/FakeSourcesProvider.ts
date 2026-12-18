/** An in-memory sources provider for the manager specs. */
import { BaseSourcesProvider, type ConnectedSource, type DocumentCounts, type DocumentStatus, type DynamicClient, type NewSource, type Reauthorization } from '../BaseSourcesProvider.js';

export class FakeSourcesProvider extends BaseSourcesProvider {
  rows = new Map<number, ConnectedSource>();
  clients = new Map<number, DynamicClient>();
  documents = new Map<number, Map<string, DocumentStatus>>();
  initialized = false;
  private nextId = 1;
  async initialize(): Promise<void> { this.initialized = true; }
  async add(source: NewSource): Promise<ConnectedSource> {
    const row: ConnectedSource = { ...source, id: this.nextId++, lastSyncAt: 0, platformType: source.platformType ?? '', environment: source.environment ?? '', capability: source.capability ?? '', grantedScopes: source.grantedScopes ?? '' };
    this.rows.set(row.id, row);
    return { ...row };
  }
  async byId(id: number): Promise<ConnectedSource | undefined> { const r = this.rows.get(id); return r ? { ...r } : undefined; }
  async list(): Promise<ConnectedSource[]> { return [...this.rows.values()].map((r) => ({ ...r })); }
  async count(): Promise<number> { return this.rows.size; }
  private patch(id: number, change: Partial<ConnectedSource>): void { const r = this.rows.get(id); if (r) this.rows.set(id, { ...r, ...change }); }
  async clearTokens(id: number): Promise<void> { this.patch(id, { accessToken: '', refreshToken: '', expiresAt: 0 }); }
  async updateCapability(id: number, capability: string): Promise<void> { this.patch(id, { capability }); }
  async updateGrantedScopes(id: number, grantedScopes: string): Promise<void> { this.patch(id, { grantedScopes }); }
  async updateTokenUrl(id: number, tokenUrl: string): Promise<void> { this.patch(id, { tokenUrl }); }
  async updateTokens(id: number, accessToken: string, refreshToken: string, expiresAt: number): Promise<void> { this.patch(id, { accessToken, refreshToken, expiresAt }); }
  async reauthorize(id: number, fields: Reauthorization): Promise<void> { this.patch(id, { ...fields, resourceTypes: [...fields.resourceTypes] }); }
  async markSynced(id: number, at: number): Promise<void> { this.patch(id, { lastSyncAt: at }); }
  async remove(id: number): Promise<void> { this.rows.delete(id); this.clients.delete(id); this.documents.delete(id); }
  async saveDynamicClient(sourceId: number, client: DynamicClient): Promise<void> { this.clients.set(sourceId, client); }
  async dynamicClientFor(sourceId: number): Promise<DynamicClient | undefined> { return this.clients.get(sourceId); }
  async documentStatuses(sourceId: number): Promise<Map<string, DocumentStatus>> { return new Map(this.documents.get(sourceId) ?? []); }
  async saveDocumentStatus(sourceId: number, status: DocumentStatus): Promise<void> {
    const held = this.documents.get(sourceId) ?? new Map<string, DocumentStatus>();
    held.set(status.binaryId, { ...status });
    this.documents.set(sourceId, held);
  }
  async documentCounts(sourceId: number): Promise<DocumentCounts> {
    const counts: DocumentCounts = { stored: 0, retry: 0, unavailable: 0, 'too-large': 0, invalid: 0 };
    for (const s of this.documents.get(sourceId)?.values() ?? []) counts[s.state]++;
    return counts;
  }
  async resetDocumentRetries(sourceId: number): Promise<void> {
    for (const s of this.documents.get(sourceId)?.values() ?? []) if (s.state === 'retry' || s.state === 'unavailable' || s.state === 'invalid') s.nextAttemptAt = 0;
  }
}
