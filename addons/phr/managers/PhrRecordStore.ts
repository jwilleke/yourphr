/**
 * The only code in phr that touches phr.db (the store door). PhrManager is
 * the only caller; a test (__tests__/storeDoor.test.ts) refuses SQL anywhere
 * else in phr.
 *
 * The store decides nothing. It hands out a handle bound to one owner, and
 * every statement that handle runs carries `owner = ?` with the owner it was
 * bound to. A caller can't name another owner per call.
 */

import type { DatabaseManager } from '@jwilleke/ngdpbase-types';
import type { HealthSampleRow } from '../importers/wearable/types.js';
import { PHR_LEDGER_TABLE, PHR_MIGRATIONS } from './migrations.js';
import { indexEntries, ownerKey, ownTextQuery, textFor, type SearchFilter } from './fhirIndex.js';
import { PHR_SECTION_VERSION, placement, type SectionId } from '../sections.js';
import { vaultFileIds } from './vaultRefs.js';

/** The driver calls the store uses (better-sqlite3, as core's DatabaseManager hands it). */
export interface Db {
  prepare(sql: string): Statement;
  transaction<T>(fn: () => T): () => T;
}
interface Statement {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint };
}

/** A FHIR resource as phr stores it: the JSON plus where it came from. */
export interface StoredRecord {
  resourceType: string;
  id: string;
  sourceId: string;
  versionId: string;
  lastUpdated: string;
  deleted: boolean;
  resource: Record<string, unknown>;
}

interface Row {
  resource_type: string; id: string; source_id: string; version_id: string;
  last_updated: string; deleted: number; content: string;
}

const toRecord = (r: Row): StoredRecord => ({
  resourceType: r.resource_type, id: r.id, sourceId: r.source_id, versionId: r.version_id,
  lastUpdated: r.last_updated, deleted: r.deleted === 1, resource: JSON.parse(r.content) as Record<string, unknown>
});

export class StoreError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

/** What a write did: a new record, a new version of a changed one, or nothing (same content). */
export type PutOutcome = 'created' | 'updated' | 'unchanged';

/** The record without its version stamp, so the same content compares equal. */
function withoutMeta(resource: Record<string, unknown>): string {
  const meta = { ...(resource.meta as Record<string, unknown> | undefined) };
  delete meta.versionId;
  delete meta.lastUpdated;
  const rest: Record<string, unknown> = { ...resource };
  if (Object.keys(meta).length) rest.meta = meta; else delete rest.meta;
  return JSON.stringify(rest);
}

/** One user's records. Every method is bound to the owner the handle was made for. */
export interface OwnerHandle {
  readonly owner: string;
  read(resourceType: string, id: string): StoredRecord | undefined;
  list(resourceType: string, limit?: number): StoredRecord[];
  history(resourceType: string, id: string): StoredRecord[];
  put(resource: Record<string, unknown>, sourceId: string): StoredRecord & { outcome: PutOutcome };
  remove(resourceType: string, id: string): boolean;
  /** One raw wearable reading of this owner, including a deleted one. */
  wearableSample(system: string, uuid: string): HealthSampleRow | undefined;
  putWearableSample(row: HealthSampleRow): void;
  wearableDay(metric: string, day: string): HealthSampleRow[];
  wearableCorrelation(correlation: string): HealthSampleRow[];
  /** One record, deleted or not. */
  readIncludingDeleted(resourceType: string, id: string): StoredRecord | undefined;
  /** This owner's deleted documents, newest deletion first. */
  deletedDocuments(limit?: number): StoredRecord[];
  /** Put a deleted record back exactly as it was; only after a failed vault deletion whose files are all still there, or an explicit restore. */
  undelete(resourceType: string, id: string): boolean;
  /** Those of the given vault file ids that any current record of this owner still names. */
  referencedVaultFiles(ids: readonly string[], exceptDocument?: string): string[];
  /** Run several store calls as one transaction. */
  inTransaction<T>(fn: () => T): T;
  /** One kind of this owner's records matching every filter, newest first. */
  search(resourceType: string, filters: readonly SearchFilter[], page?: { count?: number; offset?: number }): { total: number; records: StoredRecord[] };
  /** This owner's records whose words match, any kind, best matches first. */
  findText(query: string, limit?: number): StoredRecord[];
  /** How many records each dashboard section holds (records in no section are not counted). */
  countsBySection(): { section: SectionId; count: number }[];
  /** One section's records: current first, then ruled out, then withdrawn; each by stated date, newest first, undated last. At most SECTION_ROWS_MAX a call. */
  sectionRows(section: SectionId, limit?: number, offset?: number): StoredRecord[];
  /** How many records of each kind this owner holds. */
  countsByType(): { resourceType: string; count: number }[];
  /** This owner's most recently stored records, any kind. */
  /** The newest records, leaving out the kinds named in `except`. */
  recent(limit?: number, except?: readonly string[]): StoredRecord[];
}

/**
 * The most rows one sectionRows call returns: PhrManager's whole-section read
 * (SECTION_ALL_LIMIT, a household's list) must get every row it asks for, or a
 * section page would sort and filter only the first part and call it all.
 */
export const SECTION_ROWS_MAX = 2000;

/** One filter as an EXISTS against the generic index, with the owner carried through. */
function filterSql(filter: SearchFilter): { sql: string; values: unknown[] } {
  const exists = (clause: string, values: unknown[]) => ({
    sql: `EXISTS (SELECT 1 FROM phr_search_index si WHERE si.owner = r.owner AND si.resource_type = r.resource_type AND si.resource_id = r.id AND si.code = ? AND ${clause})`,
    values: [filter.code, ...values]
  });
  switch (filter.operator) {
    case 'eq': return exists('si.value = ?', [filter.value]);
    case 'contains': return exists('si.value LIKE ?', [`%${filter.value.toLowerCase()}%`]);
    case 'sw': return exists('si.value LIKE ?', [`${filter.value.toLowerCase()}%`]);
    case 'gt': return exists('si.value > ?', [filter.value]);
    case 'ge': return exists('si.value >= ?', [filter.value]);
    case 'lt': return exists('si.value < ?', [filter.value]);
    case 'le': return exists('si.value <= ?', [filter.value]);
    case 'missing': {
      const missing = filter.value === 'true';
      return {
        sql: `${missing ? 'NOT ' : ''}EXISTS (SELECT 1 FROM phr_search_index si WHERE si.owner = r.owner AND si.resource_type = r.resource_type AND si.resource_id = r.id AND si.code = ?)`,
        values: [filter.code]
      };
    }
    default:
      throw new StoreError(400, `search operator "${String((filter as { operator: unknown }).operator)}" is not supported`);
  }
}

/**
 * Open phr.db through core: the declared database (ngdpbase.addons.phr.database,
 * encrypt "required"), its migrations run under phr's own ledger. Core refuses
 * an undeclared database, and one that needs a key the site doesn't have; the
 * error goes up to register(), and phr being site-critical puts the site in
 * maintenance rather than running without its records.
 */
export function openPhrStore(databases: DatabaseManager | undefined): PhrRecordStore {
  if (!databases) throw new StoreError(500, "ngdpbase's DatabaseManager is not available");
  if (!databases.isEnabled()) {
    throw new StoreError(500, "the site's database is off: set ngdpbase.database.provider to \"sqlite\" and NGDPBASE_DATABASE_KEY, then restart");
  }
  const db = databases.openAddonDatabase<Db>('phr', { migrations: PHR_MIGRATIONS, ledgerTable: PHR_LEDGER_TABLE });
  return new PhrRecordStore(db);
}

export class PhrRecordStore {
  constructor(private readonly db: Db, private readonly now: () => Date = () => new Date()) {}

  /**
   * Owners still keyed by username: anything not an identity @id (`urn:`).
   * phr keys records by the user's identity @id (ngdpbase identity model);
   * rows written before that are re-keyed once at start (rekeyOwner).
   */
  ownersNotKeyedById(): string[] {
    return (this.db.prepare(`SELECT owner FROM phr_resources WHERE owner NOT LIKE 'urn:%'
                             UNION SELECT owner FROM phr_resource_history WHERE owner NOT LIKE 'urn:%'
                             UNION SELECT owner FROM phr_text_rowids WHERE owner NOT LIKE 'urn:%' ORDER BY owner`).all() as { owner: string }[])
      .map((r) => r.owner);
  }

  /**
   * Move every row of `from` to `to` (an identity @id), in one transaction:
   * records, history, the search index, the text index and its owner key.
   * Refuses a target that already holds rows, so two owners never merge.
   * Returns the records moved.
   */
  rekeyOwner(from: string, to: string): number {
    if (!to.startsWith('urn:')) throw new StoreError(500, 'an owner is re-keyed only to an identity @id');
    return this.db.transaction(() => {
      const held = this.db.prepare('SELECT COUNT(*) AS n FROM phr_resources WHERE owner = ?').get(to) as { n: number };
      if (Number(held.n) > 0) throw new StoreError(409, 'the identity already holds records; not merged');
      const moved = this.db.prepare('UPDATE phr_resources SET owner = ? WHERE owner = ?').run(to, from).changes;
      this.db.prepare('UPDATE phr_resource_history SET owner = ? WHERE owner = ?').run(to, from);
      this.db.prepare('UPDATE phr_search_index SET owner = ? WHERE owner = ?').run(to, from);
      this.db.prepare('UPDATE phr_text_rowids SET owner = ? WHERE owner = ?').run(to, from);
      this.db.prepare('UPDATE phr_search_text SET owner = ?, owner_key = ? WHERE owner_key = ?').run(to, ownerKey(to), ownerKey(from));
      return moved;
    })();
  }

  /**
   * Place again every row placed by an older sections.ts (PHR_SECTION_VERSION),
   * a batch at a time; returns how many were placed. Run at start, in the
   * background, as rekeyOwner is. Reads each row's own content only.
   */
  refillSections(batch = 500, log: (message: string) => void = (message) => console.error(message)): number {
    const pick = this.db.prepare('SELECT owner, resource_type, id, content FROM phr_resources WHERE section_version <> ? LIMIT ?');
    const update = this.db.prepare('UPDATE phr_resources SET section = ?, section_rank = ?, section_date = ?, section_version = ? WHERE owner = ? AND resource_type = ? AND id = ?');
    let done = 0;
    for (;;) {
      const rows = pick.all(PHR_SECTION_VERSION, batch) as { owner: string; resource_type: string; id: string; content: string }[];
      if (rows.length === 0) return done;
      this.db.transaction(() => {
        for (const r of rows) {
          // One unreadable row is logged and skipped, never left to stall the rest at every start.
          // It is marked as handled so it is not picked again.
          let p: ReturnType<typeof placement>;
          try {
            const parsed: unknown = JSON.parse(r.content);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not a JSON object');
            p = placement(parsed as Record<string, unknown>);
          } catch {
            log(`[phr] a stored ${/^[A-Za-z]+$/.test(r.resource_type) ? r.resource_type : 'record'} could not be read to place it in a dashboard section; left out of the dashboard sections`);
            // Left in no section, so listing a section never reads it.
            p = null;
          }
          update.run(p?.section ?? null, p?.rank ?? 2, p?.date ?? '', PHR_SECTION_VERSION, r.owner, r.resource_type, r.id);
        }
      })();
      done += rows.length;
    }
  }

  /** A handle for one owner. An empty owner is refused: a row nobody owns can't exist. */
  forOwner(owner: string): OwnerHandle {
    if (typeof owner !== 'string' || owner === '') throw new StoreError(500, 'a record handle needs an owner');
    const db = this.db;
    const now = this.now;
    /** Drop a record's index rows and its text row (found by key, never by scanning the FTS table). */
    const forgetIndex = (resourceType: string, id: string): void => {
      db.prepare('DELETE FROM phr_search_index WHERE owner = ? AND resource_type = ? AND resource_id = ?').run(owner, resourceType, id);
      const key = db.prepare('SELECT text_rowid FROM phr_text_rowids WHERE owner = ? AND resource_type = ? AND resource_id = ?')
        .get(owner, resourceType, id) as { text_rowid: number } | undefined;
      if (key) {
        db.prepare('DELETE FROM phr_search_text WHERE rowid = ?').run(key.text_rowid);
        db.prepare('DELETE FROM phr_text_rowids WHERE owner = ? AND resource_type = ? AND resource_id = ?').run(owner, resourceType, id);
      }
    };
    /** Rebuild one record's index from its content. */
    const reindex = (resourceType: string, id: string, resource: Record<string, unknown>): void => {
      forgetIndex(resourceType, id);
      const insert = db.prepare('INSERT OR IGNORE INTO phr_search_index (owner, resource_type, resource_id, code, value) VALUES (?, ?, ?, ?, ?)');
      for (const e of indexEntries(resource)) insert.run(owner, resourceType, id, e.code, e.value);
      const body = textFor(resource);
      if (body !== '') {
        const row = db.prepare('INSERT INTO phr_search_text (owner, owner_key, resource_type, resource_id, body) VALUES (?, ?, ?, ?, ?)').run(owner, ownerKey(owner), resourceType, id, body);
        db.prepare('INSERT OR REPLACE INTO phr_text_rowids (owner, resource_type, resource_id, text_rowid) VALUES (?, ?, ?, ?)')
          .run(owner, resourceType, id, Number(row.lastInsertRowid));
      }
    };
    return {
      owner,
      read(resourceType, id) {
        const row = db.prepare(
          'SELECT resource_type, id, source_id, version_id, last_updated, deleted, content FROM phr_resources WHERE owner = ? AND resource_type = ? AND id = ? AND deleted = 0'
        ).get(owner, resourceType, id) as Row | undefined;
        return row ? toRecord(row) : undefined;
      },
      list(resourceType, limit = 1000) {
        return (db.prepare(
          'SELECT resource_type, id, source_id, version_id, last_updated, deleted, content FROM phr_resources WHERE owner = ? AND resource_type = ? AND deleted = 0 ORDER BY last_updated DESC LIMIT ?'
        ).all(owner, resourceType, limit) as Row[]).map(toRecord);
      },
      history(resourceType, id) {
        return (db.prepare(
          "SELECT resource_type, id, '' AS source_id, version_id, last_updated, 0 AS deleted, content FROM phr_resource_history WHERE owner = ? AND resource_type = ? AND id = ? ORDER BY CAST(version_id AS INTEGER) DESC"
        ).all(owner, resourceType, id) as Row[]).map(toRecord);
      },
      put(resource, sourceId) {
        const resourceType = resource.resourceType;
        const id = resource.id;
        if (typeof resourceType !== 'string' || resourceType === '') throw new StoreError(400, 'a record needs a resourceType');
        if (typeof id !== 'string' || id === '') throw new StoreError(400, 'a record needs an id');
        return db.transaction(() => {
          const existing = db.prepare('SELECT source_id, version_id, last_updated, deleted, content FROM phr_resources WHERE owner = ? AND resource_type = ? AND id = ?')
            .get(owner, resourceType, id) as { source_id: string; version_id: string; last_updated: string; deleted: number; content: string } | undefined;
          if (existing && existing.source_id !== sourceId) {
            throw new StoreError(409, `${resourceType}/${id} already came from another source`);
          }
          // The same content again (a re-import): no new version, no history row.
          if (existing && existing.deleted === 0 && withoutMeta(JSON.parse(existing.content) as Record<string, unknown>) === withoutMeta(resource)) {
            return {
              resourceType, id, sourceId, versionId: existing.version_id, lastUpdated: existing.last_updated, deleted: false,
              resource: JSON.parse(existing.content) as Record<string, unknown>, outcome: 'unchanged' as const
            };
          }
          const versionId = String(existing ? Number(existing.version_id) + 1 : 1);
          const lastUpdated = now().toISOString();
          const stored = { ...resource, meta: { ...(resource.meta as Record<string, unknown> | undefined), versionId, lastUpdated } };
          const content = JSON.stringify(stored);
          // The section is an index of the content, written with it (sections.ts decides; the store only records).
          const place = placement(stored);
          db.prepare(`INSERT INTO phr_resources (owner, resource_type, id, source_id, version_id, last_updated, deleted, content, section, section_rank, section_date, section_version)
                      VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)
                      ON CONFLICT (owner, resource_type, id) DO UPDATE SET
                        version_id = excluded.version_id, last_updated = excluded.last_updated, deleted = 0, content = excluded.content,
                        section = excluded.section, section_rank = excluded.section_rank, section_date = excluded.section_date, section_version = excluded.section_version`)
            .run(owner, resourceType, id, sourceId, versionId, lastUpdated, content, place?.section ?? null, place?.rank ?? 2, place?.date ?? '', PHR_SECTION_VERSION);
          db.prepare('INSERT INTO phr_resource_history (owner, resource_type, id, version_id, last_updated, content) VALUES (?, ?, ?, ?, ?, ?)')
            .run(owner, resourceType, id, versionId, lastUpdated, content);
          reindex(resourceType, id, stored);
          return { resourceType, id, sourceId, versionId, lastUpdated, deleted: false, resource: stored, outcome: existing ? 'updated' as const : 'created' as const };
        })();
      },
      remove(resourceType, id) {
        return db.transaction(() => {
          const r = db.prepare('UPDATE phr_resources SET deleted = 1, last_updated = ? WHERE owner = ? AND resource_type = ? AND id = ? AND deleted = 0')
            .run(now().toISOString(), owner, resourceType, id);
          if (r.changes > 0) forgetIndex(resourceType, id);
          return r.changes > 0;
        })();
      },
      wearableSample(system, uuid) {
        const r = db.prepare('SELECT content FROM phr_wearable_samples WHERE owner = ? AND identifier_system = ? AND external_uuid = ?')
          .get(owner, system, uuid) as { content: string } | undefined;
        return r ? JSON.parse(r.content) as HealthSampleRow : undefined;
      },
      putWearableSample(row) {
        db.prepare(`INSERT INTO phr_wearable_samples (owner, identifier_system, external_uuid, metric_type, local_day, correlation_uuid, content)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT (owner, identifier_system, external_uuid) DO UPDATE SET
                      metric_type = excluded.metric_type, local_day = excluded.local_day,
                      correlation_uuid = excluded.correlation_uuid, content = excluded.content`)
          .run(owner, row.identifierSystem, row.externalUuid, row.metricType, row.localDay, row.correlationUuid, JSON.stringify(row));
      },
      wearableDay(metric, day) {
        return (db.prepare('SELECT content FROM phr_wearable_samples WHERE owner = ? AND metric_type = ? AND local_day = ? ORDER BY identifier_system, external_uuid')
          .all(owner, metric, day) as { content: string }[]).map((r) => JSON.parse(r.content) as HealthSampleRow);
      },
      wearableCorrelation(correlation) {
        return (db.prepare("SELECT content FROM phr_wearable_samples WHERE owner = ? AND correlation_uuid = ? AND correlation_uuid <> '' ORDER BY identifier_system, external_uuid")
          .all(owner, correlation) as { content: string }[]).map((r) => JSON.parse(r.content) as HealthSampleRow);
      },
      readIncludingDeleted(resourceType, id) {
        const row = db.prepare('SELECT resource_type, id, source_id, version_id, last_updated, deleted, content FROM phr_resources WHERE owner = ? AND resource_type = ? AND id = ?')
          .get(owner, resourceType, id) as Row | undefined;
        return row ? toRecord(row) : undefined;
      },
      deletedDocuments(limit = 100) {
        return (db.prepare("SELECT resource_type, id, source_id, version_id, last_updated, deleted, content FROM phr_resources WHERE owner = ? AND resource_type = 'DocumentReference' AND deleted = 1 ORDER BY last_updated DESC, id LIMIT ?")
          .all(owner, Math.max(1, Math.min(limit, 200))) as Row[]).map(toRecord);
      },
      undelete(resourceType, id) {
        return db.transaction(() => {
          const r = db.prepare('UPDATE phr_resources SET deleted = 0, last_updated = ? WHERE owner = ? AND resource_type = ? AND id = ? AND deleted = 1')
            .run(now().toISOString(), owner, resourceType, id);
          if (r.changes > 0) {
            const row = db.prepare('SELECT content FROM phr_resources WHERE owner = ? AND resource_type = ? AND id = ?').get(owner, resourceType, id) as { content: string };
            reindex(resourceType, id, JSON.parse(row.content) as Record<string, unknown>);
          }
          return r.changes > 0;
        })();
      },
      referencedVaultFiles(ids, exceptDocument) {
        if (ids.length === 0) return [];
        const rows = db.prepare("SELECT resource_type, id, content FROM phr_resources WHERE owner = ? AND deleted = 0 AND (instr(content, 'attachments/') > 0 OR instr(content, '/api/phr/files/') > 0)")
          .all(owner) as { resource_type: string; id: string; content: string }[];
        const found = new Set<string>();
        for (const row of rows) {
          if (exceptDocument !== undefined && row.resource_type === 'DocumentReference' && row.id === exceptDocument) continue;
          for (const id of vaultFileIds(JSON.parse(row.content))) found.add(id);
        }
        return ids.filter((id) => found.has(id));
      },
      inTransaction(fn) {
        return db.transaction(fn)();
      },
      search(resourceType, filters, page = {}) {
        // EVERY query carries the owner, bound by this handle.
        const where = ['r.owner = ?', 'r.resource_type = ?', 'r.deleted = 0'];
        const params: unknown[] = [owner, resourceType];
        for (const f of filters) { const { sql, values } = filterSql(f); where.push(sql); params.push(...values); }
        const clause = where.join(' AND ');
        const total = (db.prepare(`SELECT COUNT(*) AS n FROM phr_resources r WHERE ${clause}`).get(...params) as { n: number }).n;
        const count = Math.min(Math.max(page.count ?? 20, 1), 1000);
        const offset = Math.max(page.offset ?? 0, 0);
        const rows = db.prepare(
          `SELECT r.resource_type, r.id, r.source_id, r.version_id, r.last_updated, r.deleted, r.content FROM phr_resources r WHERE ${clause} ORDER BY r.last_updated DESC, r.id LIMIT ? OFFSET ?`
        ).all(...params, count, offset) as Row[];
        return { total, records: rows.map(toRecord) };
      },
      countsByType() {
        return (db.prepare('SELECT resource_type, COUNT(*) AS n FROM phr_resources WHERE owner = ? AND deleted = 0 GROUP BY resource_type ORDER BY n DESC, resource_type')
          .all(owner) as { resource_type: string; n: number }[]).map((r) => ({ resourceType: r.resource_type, count: r.n }));
      },
      recent(limit = 10, except = []) {
        const skip = except.length > 0 ? ` AND resource_type NOT IN (${except.map(() => '?').join(', ')})` : '';
        return (db.prepare(
          `SELECT resource_type, id, source_id, version_id, last_updated, deleted, content FROM phr_resources WHERE owner = ? AND deleted = 0${skip} ORDER BY last_updated DESC, id LIMIT ?`
        ).all(owner, ...except, Math.min(Math.max(limit, 1), 200)) as Row[]).map(toRecord);
      },
      countsBySection() {
        return (db.prepare('SELECT section, COUNT(*) AS n FROM phr_resources WHERE owner = ? AND deleted = 0 AND section IS NOT NULL GROUP BY section')
          .all(owner) as { section: SectionId; n: number }[]).map((r) => ({ section: r.section, count: r.n }));
      },
      sectionRows(section, limit = 5, offset = 0) {
        return (db.prepare(
          `SELECT resource_type, id, source_id, version_id, last_updated, deleted, content FROM phr_resources
            WHERE owner = ? AND deleted = 0 AND section = ?
            ORDER BY section_rank DESC, section_date DESC, id DESC LIMIT ? OFFSET ?`
        ).all(owner, section, Math.min(Math.max(limit, 1), SECTION_ROWS_MAX), Math.max(offset, 0)) as Row[]).map(toRecord);
      },
      findText(query, limit = 50) {
        // Matched in this user's rows only (yourphr#912); t.owner is still checked exactly.
        const match = ownTextQuery(owner, query);
        if (match === '') return [];
        const rows = db.prepare(
          `SELECT r.resource_type, r.id, r.source_id, r.version_id, r.last_updated, r.deleted, r.content
             FROM phr_search_text t
             JOIN phr_resources r ON r.owner = t.owner AND r.resource_type = t.resource_type AND r.id = t.resource_id
            WHERE phr_search_text MATCH ? AND t.owner = ? AND r.deleted = 0
            ORDER BY bm25(phr_search_text) LIMIT ?`
        ).all(match, owner, Math.min(Math.max(limit, 1), 500)) as Row[];
        return rows.map(toRecord);
      }
    };
  }
}
