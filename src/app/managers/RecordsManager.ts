/**
 * Records — the one door (yourphr#608, #609). Every read, write, count, export and removal of a
 * FHIR record for any account goes through here, and the 70+ FHIR resource types are ONE
 * resource: Condition, Observation and Claim are rows in the record store, not doors of their own
 * (the architecture doc's "trap, now concrete").
 *
 * The manager takes the request context on every call and acts for `ctx.username`; the provider
 * behind it (PHI storage, one-active) does the work and returns. The reconciled and classified
 * views (conditions, allergies, immunizations, medications, the IPS, provenance, recent activity,
 * the typed query) are methods here because they are what the record pages read, and a view
 * computed by a free function over a store handle is a second door in all but name.
 */
import type { Bundle, DocumentReference, Provenance, Resource } from '@medplum/fhirtypes';
import { randomUUID } from 'node:crypto';
import { NEEDS_REVIEW, PATIENT_ENTRY_SOURCE, PGHD, PGHD_TAG, PatientEntryError, RECORD_ORIGIN, buildPatientRecord, withPghdTag, type BuiltRecord, type PatientEntryRequest } from '../../patient-entry/index.js';
import { US_CORE_IMPLANTABLE_DEVICE, type PatientDocument } from '../../patient-entry/shared.js';
import { DOCUMENT_KINDS, isStatedDocumentAuthor, patientDocumentOf } from '../../patient-entry/document.js';
import { LAB_ENTRY_TAG, LAB_KINDS, isLabEntry } from '../../patient-entry/lab.js';
import { SYMPTOM_MISSING_DATE, isSymptomEntryTag, requestedSymptomKind, symptomEntryKind } from '../../patient-entry/symptoms.js';
import { VISIT_ORIGINAL_DATE, VISIT_REVIEW_REASON } from '../../patient-entry/visit.js';
import { IDENTITY_ASSERTION, demographicsOf, evidenceFor, matchingEvidence, identifierConflicts, labelFor, type IdentityAnswer, type SourceIdentity } from './identity.js';
import type { SearchRequest, WithId } from '@medplum/core';
import { BaseManager, type BackupData } from '../../framework/BaseManager.js';
import type { Engine } from '../../framework/Engine.js';
import { ApiContext, ApiError } from '../../framework/ApiContext.js';
import type { BaseFavoritesProvider, Favorite } from '../providers/BaseFavoritesProvider.js';
import type { BaseRecordsProvider, CompactReport, RecordsWriter, SearchIndexStatus, StoredRecord } from '../providers/BaseRecordsProvider.js';
import { MAINTENANCE_ENABLED_KEY } from '../../framework/managers/SettingsManager.js';
import { reconcileConditions, type ClassifiedCondition, type InputResource } from '../../conditions/index.js';
import { classifyAllergies, type ClassifiedAllergy } from '../../allergies/index.js';
import { classifyImmunizations, type ClassifiedImmunization } from '../../immunizations/index.js';
import { sdohFindings, type SdohFinding } from '../../sdoh/index.js';
import { reconcile as reconcileMedications, type MedInput, type ReconciledMedication } from '../../medication/index.js';
import { referencesToResolve } from '../../medication/details.js';
import { identifierLabels, isLoginIdentifier, withoutLoginIdentifiers } from '../../patient-identifiers.js';
import { buildIps, type IpsDocument } from '../../ips/index.js';
import type { RecordProvenance } from '../../provenance/index.js';
import { dateFor, toResourceFhir } from '../../server.js';
import { implantProcedures } from './implant-procedures.js';
import { textFor } from '../providers/record-text.js';

/** Marks the Provenance written for a create or correction through patient entry (yourphr#1298). */
const PATIENT_ENTRY_PROVENANCE = { system: 'https://yourphr.org/fhir/CodeSystem/provenance-kind', code: 'patient-entry' };

declare module '../../framework/Engine.js' {
  interface ManagerRegistry {
    records: RecordsManager;
  }
}

export interface QueryAggregation { field: string; fn?: string }
export interface QueryRequest {
  use?: string;
  select?: string[];
  from: string;
  where?: Record<string, string | string[]>;
  limit?: number;
  offset?: number;
  aggregations?: { count_by?: QueryAggregation; group_by?: QueryAggregation; order_by?: QueryAggregation };
}
export interface AggregationRow { label: string; value: string | number }

export interface RecentItem {
  source_id: string;
  source_resource_type: string;
  source_resource_id: string;
  title: string;
  date?: string;
}

const PARAM_NAME = /^[a-z][a-z0-9-]*$/i;

/** How the last search index rebuild went (yourphr#713), as the Database card shows it. In memory: after a restart it is 'idle' and the version on the file says whether one is needed. */
export interface SearchIndexRebuild {
  state: 'idle' | 'running' | 'done' | 'failed';
  by?: string;
  startedAt?: string;
  finishedAt?: string;
  /** While running: "account 1 of 2". */
  progress?: string;
  summary?: string;
  error?: string;
}

/** The last whole-file integrity check of the records store (yourphr#856). */
export interface IntegrityStatus {
  /** null until a check has finished since the server started. */
  ok: boolean | null;
  detail: string;
  checkedAt?: string;
  running: boolean;
}

/** Job ids on the background job manager (yourphr#856). */
export const SEARCH_INDEX_REBUILD_JOB = 'records.search-index.rebuild';
export const INTEGRITY_CHECK_JOB = 'records.integrity-check';
/** The admin-home notice standing while the search index is out of date (yourphr#854). */
export const STALE_INDEX_NOTICE = 'records.search-index.stale';

export class RecordsManager extends BaseManager {
  readonly name = 'records' as const;
  /** Reads no configuration today; declared empty rather than pretending (the engine validates what is declared). */
  override readonly dependsOn = [] as const;
  /** Maps a source id to its display name; '' when unknown — never invent. Set by the app until Sources is a manager. */
  sourceDisplay: (sourceId: string) => Promise<string> | string = () => '';
  /** The server log; set by the app. */
  log: (line: string) => void = () => undefined;
  private integrity: { ok: boolean; detail: string; checkedAt: string } | undefined;

  constructor(engine: Engine, private readonly provider: BaseRecordsProvider, private readonly favoritesProvider?: BaseFavoritesProvider) {
    super(engine);
  }

  override async initialize(config: Record<string, unknown> = {}): Promise<void> {
    await this.provider.initialize();
    // Long work runs as background jobs (yourphr#856) where the instance has the manager; the
    // contract harnesses that build an engine without it simply cannot start either.
    if (this.engine.has('backgroundJobs')) {
      const jobs = this.engine.managers.backgroundJobs;
      jobs.registerJob({ id: SEARCH_INDEX_REBUILD_JOB, displayName: 'Search index rebuild', where: 'Admin -> Database', link: '/admin/database', run: (progress, ctx) => this.rebuildUnderMaintenance(progress, ctx) });
      jobs.registerJob({ id: INTEGRITY_CHECK_JOB, displayName: 'Database integrity check', where: 'Admin -> Database', link: '/admin/database', run: () => this.runIntegrityCheck() });
    }
    await this.favoritesProvider?.initialize();
    await super.initialize(config);
  }

  override async shutdown(): Promise<void> {
    await this.provider.close();
    await super.shutdown();
  }

  private who(ctx: ApiContext): string {
    ctx.requireAuthenticated();
    return ctx.username;
  }

  // --- the chart, and what is held out of it (yourphr#696) ---

  /**
   * Is this record kept but NOT yet a chart fact?
   *
   * A record the person wrote that could not be fully understood — an uncoded measurement, half a
   * blood pressure, a date nobody could read — is stored exactly as they said it and tagged
   * `needs-review`. It is theirs and it is visible, but it must not be counted, searched, listed or
   * exported as though a clinician could rely on it. Quarantine, not deletion.
   */
  static needsReview(resource: unknown): boolean {
    const tags = (resource as { meta?: { tag?: { system?: string; code?: string }[] } })?.meta?.tag ?? [];
    return tags.some((t) => t.system === RECORD_ORIGIN && t.code === NEEDS_REVIEW);
  }

  /** The rows that speak for the chart: everything the person holds, minus what awaits review. */
  private chartOnly<T extends { resource: unknown }>(rows: T[]): T[] {
    return rows.filter((r) => !RecordsManager.needsReview(r.resource));
  }

  /**
   * What is waiting for the person to resolve (yourphr#762).
   *
   * Computed from the records themselves rather than a queue table: the tag says a record is
   * waiting and its notes say why, in the words the person was shown when they saved it. One store,
   * so the list can never fall out of step with the records — and a record that travels carries its
   * own explanation.
   */
  async awaitingReview(ctx: ApiContext): Promise<{ source_id: string; source_resource_type: string; source_resource_id: string; title: string; date?: string; reasons: string[] }[]> {
    const out: { source_id: string; source_resource_type: string; source_resource_id: string; title: string; date?: string; reasons: string[] }[] = [];
    for (const row of await this.provider.list(this.who(ctx))) {
      if (!RecordsManager.needsReview(row.resource)) continue;
      const shaped = toResourceFhir(row.resource, row.sourceId);
      const date = String(shaped['sort_date'] ?? '').slice(0, 10);
      out.push({
        source_id: row.sourceId,
        source_resource_type: row.resourceType,
        source_resource_id: row.id,
        title: String(shaped['sort_title'] ?? '') || row.resourceType,
        ...(date ? { date } : {}),
        reasons: [
          ...((row.resource as { note?: { text?: string }[] }).note ?? []).map((n) => n.text ?? ''),
          ...((row.resource as { extension?: { url: string; valueString?: string }[] }).extension ?? [])
            .filter((e) => (row.resourceType === 'Encounter' || row.resourceType === 'Coverage' || row.resourceType === 'DocumentReference') && e.url === VISIT_REVIEW_REASON)
            .map((e) => e.valueString ?? ''),
        ].filter(Boolean),
      });
    }
    return out.sort((a, b) => a.source_resource_id.localeCompare(b.source_resource_id));
  }

  /**
   * The person says "yes, that is right as written" — the record becomes a chart fact.
   *
   * Only the tag is removed. The notes stay, because why it was once uncertain is part of the
   * record's story, and the store keeps the previous version, so the moment it entered the chart is
   * visible in its history. Nothing missing is filled in here: confirming an undated record leaves
   * it undated. Supplying the missing piece is an ordinary edit, not this.
   */
  async confirmReview(ctx: ApiContext, id: string): Promise<{ id: string; outcome: 'created' | 'updated' | 'unchanged' }> {
    const stored = await this.provider.readById(this.who(ctx), id);
    if (!stored) throw new ApiError(404, 'not found');
    if (!RecordsManager.needsReview(stored.resource)) throw new ApiError(409, 'this record is not waiting for review');
    const resource = stored.resource as { meta?: { tag?: { system?: string; code?: string }[] } };
    const kept = (resource.meta?.tag ?? []).filter((t) => !(t.system === RECORD_ORIGIN && t.code === NEEDS_REVIEW));
    const confirmed = { ...resource, meta: { ...(resource.meta ?? {}), ...(kept.length ? { tag: kept } : { tag: undefined }) } };
    // Written back where it already lives. Confirming is not authoring: a record does not change
    // which source it came from because someone agreed with it.
    // Confirming is a local change: the stored meta is this server's, not the provider's.
    const writer = this.writer(ctx, stored.sourceId);
    const outcome = writer.upsertPatientEdit ? await writer.upsertPatientEdit(confirmed as Resource) : await writer.upsert(confirmed as Resource);
    return { id: stored.id, outcome: outcome === 'stale' ? 'unchanged' : outcome };
  }

  /**
   * The person says "no, drop it" — the record goes, and leaves no trace (yourphr#762, decided
   * 2026-09-23).
   *
   * No tombstone, no audit row naming what was removed. A quarantined record was never a chart
   * fact: it is something the person typed that nobody confirmed, held out of every read path
   * precisely because it does not speak for their health. Keeping a shadow of it would make a
   * mistyped entry permanent in a system whose premise is that the records are theirs.
   *
   * Only what is waiting for review can be discarded this way. A record already in the chart, or
   * one a provider sent, is a different act and is refused here.
   */
  async discardReview(ctx: ApiContext, id: string): Promise<{ id: string }> {
    const stored = await this.provider.readById(this.who(ctx), id);
    if (!stored) throw new ApiError(404, 'not found');
    if (!RecordsManager.needsReview(stored.resource)) throw new ApiError(409, 'this record is not waiting for review');
    await this.removePatientEntryProvenance(ctx, stored);
    await this.provider.removeRecord(this.who(ctx), stored.resourceType, stored.id);
    return { id: stored.id };
  }

  /**
   * Delete a record the person entered themselves (yourphr#771).
   *
   * Deleting a practitioner from the Address book has been a button that does nothing: three call
   * sites issued the DELETE and no route answered it, which the route check could not see because
   * it compares paths and the path is served for GET (yourphr#772).
   *
   * __What may be deleted, and why the line is there.__ A record in one of the caller's OWN manual
   * sources is theirs: they typed it, or they uploaded the file it came in, and deleting it is the
   * correction they asked for. A record a PROVIDER sent is refused — not to protect the provider,
   * but because deleting it does not last: the next sync fetches it again, and a delete that undoes
   * itself is worse than one that never happened. Removing the source removes its records, and that
   * is the honest way to be rid of them.
   *
   * The record goes outright, as a discarded review item does — no tombstone. A reference from
   * another record can be left pointing at nothing, which FHIR tolerates and the graph view simply
   * does not draw; inventing a replacement would be worse than a missing edge.
   */
  async deleteOwnRecord(ctx: ApiContext, resourceType: string, id: string): Promise<{ id: string; resourceType: string }> {
    const stored = await this.provider.readById(this.who(ctx), id);
    if (!stored || stored.resourceType !== resourceType) throw new ApiError(404, 'not found');
    if (!(await this.engine.managers.sources.isManual(ctx, stored.sourceId))) {
      throw new ApiError(409, 'this record came from a provider, so deleting it here would not last — the next sync would fetch it again. Disconnect the source to remove its records.');
    }
    await this.removePatientEntryProvenance(ctx, stored);
    await this.provider.removeRecord(this.who(ctx), stored.resourceType, stored.id);
    return { id: stored.id, resourceType: stored.resourceType };
  }

  // --- the record pages ---

  /**
   * GET /resource/fhir?sourceResourceType=…[&sourceID=…][&sourceResourceID=…][&page=…] — YourPHR's
   * resource_fhir rows.
   *
   * `resourceId` narrows the list to the one record of that type with that id (yourphr#1025): the
   * lab report page and the report header ask for one record this way, and used to be handed every
   * record of the type and show the first. `offset` skips that many rows AFTER the review filter and
   * the implant projection, so a page is a page of what the person can actually see.
   */
  async list(ctx: ApiContext, resourceType: string, options: { limit?: number; offset?: number; sourceId?: string; resourceId?: string } = {}): Promise<Record<string, unknown>[]> {
    const userId = this.who(ctx);
    if (options.resourceId !== undefined) {
      // One record by type and id: read it directly rather than loading the whole type. An implant
      // Procedure has no row of its own (its id is `<device>#<n>`), so that one case takes the full
      // path below and is picked out of the projected rows.
      const stored = await this.provider.read(userId, resourceType, options.resourceId);
      if (stored) {
        if (RecordsManager.needsReview(stored.resource)) return [];
        if (options.sourceId && stored.sourceId !== options.sourceId) return [];
        return (options.offset ?? 0) > 0 ? [] : [toResourceFhir(stored.resource, stored.sourceId)];
      }
      if (!(resourceType === 'Procedure' && options.resourceId.includes('#'))) return [];
    }
    const bundle = await this.provider.search(userId, { resourceType: resourceType as never, count: Math.max(0, options.offset ?? 0) + (options.limit ?? 100000), total: 'accurate' });
    const sourceOf = await this.provider.sourceOf(userId, resourceType);
    const rows = (bundle.entry ?? [])
      .map((e) => e.resource as Resource)
      .filter((r) => !RecordsManager.needsReview(r))
      .filter((r) => !options.sourceId || sourceOf.get(r.id ?? '') === options.sourceId)
      .map((r) => toResourceFhir(r, sourceOf.get(r.id ?? '') ?? ''));
    if (resourceType === 'Procedure') {
      for (const parent of this.chartOnly(await this.provider.list(userId, { resourceType: 'Device', ...(options.sourceId ? { sourceId: options.sourceId } : {}) }))) {
        for (const p of implantProcedures(parent)) {
          if (!RecordsManager.needsReview(p.resource)) rows.push({ ...toResourceFhir(p.resource, p.sourceId), source_resource_id: p.id });
        }
      }
    }
    const wanted = options.resourceId === undefined ? rows : rows.filter((r) => r['source_resource_id'] === options.resourceId);
    const offset = Math.max(0, options.offset ?? 0);
    return wanted.slice(offset, offset + (options.limit ?? 100000));
  }

  /** GET /resource/fhir/:source/:id — addressed by id without its type, as YourPHR does. */
  async detail(ctx: ApiContext, id: string): Promise<Record<string, unknown>> {
    let stored = await this.provider.readById(this.who(ctx), id);
    const relativeReference = id.match(/^([A-Z][A-Za-z]+)\/([^/]+)$/);
    if (!stored && relativeReference) {
      stored = await this.provider.read(this.who(ctx), relativeReference[1]!, relativeReference[2]!);
    }
    if (!stored && id.includes('#')) {
      const parent = await this.provider.read(this.who(ctx), 'Device', id.split('#')[0]!);
      if (parent && !RecordsManager.needsReview(parent.resource)) {
        stored = implantProcedures(parent).find(p => p.id === id && !RecordsManager.needsReview(p.resource));
      }
    }
    if (!stored) throw new ApiError(404, 'not found');
    return { ...toResourceFhir(stored.resource, stored.sourceId), source_resource_id: stored.id };
  }

  async search<T extends Resource>(ctx: ApiContext, request: SearchRequest<T>): Promise<Bundle<WithId<T>>> {
    return this.provider.search(this.who(ctx), request);
  }

  /** GET /summary's counts. */
  async countsByType(ctx: ApiContext, sourceId?: string): Promise<{ resource_type: string; count: number }[]> {
    const userId = this.who(ctx);
    const counted = await this.provider.countByType(userId, sourceId);
    // What awaits review is stored but is not a chart fact, so it is not counted as one.
    const inQuarantine = new Map<string, number>();
    for (const row of await this.provider.list(userId, sourceId ? { sourceId } : {})) {
      if (RecordsManager.needsReview(row.resource)) inQuarantine.set(row.resourceType, (inQuarantine.get(row.resourceType) ?? 0) + 1);
      else {
        const n = implantProcedures(row).filter(p => !RecordsManager.needsReview(p.resource)).length;
        if (n) {
          const procedures = counted.find(c => c.resourceType === 'Procedure');
          if (procedures) procedures.count += n;
          else counted.push({ resourceType: 'Procedure', count: n });
        }
      }
    }
    return counted
      .map((c) => ({ resource_type: c.resourceType, count: c.count - (inQuarantine.get(c.resourceType) ?? 0) }))
      .filter((c) => c.count > 0);
  }

  async typesHeld(ctx: ApiContext): Promise<string[]> {
    const types = await this.provider.typesHeld(this.who(ctx));
    if (!types.includes('Procedure') && (await this.list(ctx, 'Procedure')).length) types.push('Procedure');
    return types.sort();
  }

  /** The dashboard's recent activity: newest records across every type, Go's list-item shape. */
  async recent(ctx: ApiContext, limit: number): Promise<RecentItem[]> {
    const items = this.chartOnly(await this.provider.list(this.who(ctx))).map((r) => {
      const shaped = toResourceFhir(r.resource, r.sourceId);
      const date = String(shaped['sort_date'] ?? '').slice(0, 10);
      return { source_id: r.sourceId, source_resource_type: r.resourceType, source_resource_id: r.id, title: String(shaped['sort_title'] ?? ''), ...(date ? { date } : {}) };
    });
    items.sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''));
    return items.slice(0, limit);
  }

  private async inputs(ctx: ApiContext, resourceType: string): Promise<InputResource[]> {
    return this.chartOnly(await this.provider.list(this.who(ctx), { resourceType }))
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((r) => ({ sourceResourceType: resourceType, sourceResourceId: r.id, sourceId: r.sourceId, raw: r.resource }));
  }

  async conditions(ctx: ApiContext): Promise<ClassifiedCondition[]> { return reconcileConditions(await this.inputs(ctx, 'Condition')); }
  async allergies(ctx: ApiContext): Promise<ClassifiedAllergy[]> { return classifyAllergies(await this.inputs(ctx, 'AllergyIntolerance')); }
  async immunizations(ctx: ApiContext): Promise<ClassifiedImmunization[]> { return classifyImmunizations(await this.inputs(ctx, 'Immunization')); }
  /** Clinical & Social History Findings (yourphr#1113): social-history / SDOH Observations and SDOH Conditions. */
  async sdohFindings(ctx: ApiContext): Promise<SdohFinding[]> {
    return sdohFindings(await this.inputs(ctx, 'Observation'), await this.inputs(ctx, 'Condition'));
  }

  /**
   * The reconciled medication list. Each record's references (its Medication, the prescriber, the
   * reason's Condition) are read once and resolved only within the record's OWN source and only from
   * chart records: a same-id resource from another source, or one awaiting review, is never used —
   * an unresolved reference falls back to its display, which is safe; a wrong name is not.
   */
  async medications(ctx: ApiContext): Promise<ReconciledMedication[]> {
    const userId = this.who(ctx);
    const rows: StoredRecord[] = [];
    for (const type of ['MedicationRequest', 'MedicationStatement', 'MedicationDispense']) {
      rows.push(...this.chartOnly(await this.provider.list(userId, { resourceType: type })));
    }
    const fetched = new Map<string, StoredRecord | undefined>();
    for (const ref of new Set(rows.flatMap((r) => referencesToResolve(r.resource as unknown as Record<string, unknown>)))) {
      const [type, id] = ref.split('/') as [string, string];
      const stored = await this.provider.read(userId, type, id);
      fetched.set(ref, stored && !RecordsManager.needsReview(stored.resource) ? stored : undefined);
    }
    const inputs: MedInput[] = rows.map((r) => ({
      resource: r.resource,
      sourceId: r.sourceId,
      resolve: (ref) => {
        const hit = fetched.get(ref);
        return hit && hit.sourceId === r.sourceId ? (hit.resource as unknown as Record<string, unknown>) : undefined;
      },
    }));
    return reconcileMedications(inputs);
  }

  async ips(ctx: ApiContext, now = new Date()): Promise<IpsDocument> {
    const userId = this.who(ctx);
    return buildIps({ search: (request) => this.provider.search(userId, request) }, now);
  }

  /** The same readable summary as ips(), built only from the caller's records in one source. */
  async sourceReport(ctx: ApiContext, sourceId: string, sourceName: string, now = new Date()): Promise<IpsDocument> {
    const rows = this.chartOnly(await this.provider.list(this.who(ctx), { sourceId }));
    const report = await buildIps({
      search: async <T extends Resource>(request: SearchRequest<T>): Promise<Bundle<WithId<T>>> => {
        const matching = rows.filter((r) => r.resourceType === request.resourceType).slice(0, request.count ?? 20);
        return {
          resourceType: 'Bundle', type: 'searchset',
          entry: matching.map((r) => ({ resource: r.resource as WithId<T> })),
        };
      },
    }, now);
    const composition = report.bundle.entry?.[0]?.resource;
    if (composition?.resourceType === 'Composition') composition.title = 'Report — ' + sourceName;
    return report;
  }

  async provenance(ctx: ApiContext, resourceType: string, id: string): Promise<RecordProvenance | undefined> {
    const userId = this.who(ctx);
    let stored = await this.provider.read(userId, resourceType, id);
    if (!stored && resourceType === 'Procedure' && id.includes('#')) {
      const parent = await this.provider.read(userId, 'Device', id.split('#')[0]!);
      if (parent && !RecordsManager.needsReview(parent.resource)
        && implantProcedures(parent).some(p => p.id === id && !RecordsManager.needsReview(p.resource))) stored = parent;
    }
    if (!stored) return undefined;
    const history = await this.provider.history(userId, stored.resourceType, stored.id);
    const display = stored.sourceId === '' ? 'This instance (manual entry or upload)' : (await this.sourceDisplay(stored.sourceId)) || stored.sourceId;
    return {
      resourceType, id, sourceId: stored.sourceId, sourceDisplay: display,
      firstReceivedAt: history.firstReceivedAt ?? stored.lastUpdated, lastConfirmedAt: stored.lastUpdated, versions: Math.max(history.versions, 1),
    };
  }

  /**
   * The typed query (POST /query): where (comma = OR, parameters AND; tokens as code, system|code,
   * system|; date prefixes), limit/offset, group_by with count or max/min(sort_date), count_by.
   */
  async query(ctx: ApiContext, query: QueryRequest): Promise<Record<string, unknown>[] | AggregationRow[]> {
    const userId = this.who(ctx);
    if (!/^[A-Z][A-Za-z]+$/.test(query.from ?? '')) throw new ApiError(400, 'from must name a resource type');
    const where = Object.entries(query.where ?? {}).map(([param, raw]) => {
      if (!PARAM_NAME.test(param)) throw new ApiError(400, `invalid search parameter: ${param}`);
      return { param, alternatives: (Array.isArray(raw) ? raw : [raw]).flatMap((s) => String(s).split(',')) };
    });
    const rows = await this.provider.indexedSearch(userId, query.from, where);
    const sortDate = (r: StoredRecord): string => String(dateFor(r.resource) ?? '');

    const agg = query.aggregations;
    let groupBy = agg?.group_by;
    let orderBy = agg?.order_by;
    if (agg?.count_by) {
      groupBy = agg.count_by.field === '*' ? { field: 'source_resource_type' } : agg.count_by;
      orderBy = { field: '*', fn: 'count' };
    }
    if (!groupBy) {
      rows.sort((a, b) => sortDate(b).localeCompare(sortDate(a)));
      const offset = query.offset ?? 0;
      return rows.slice(offset, offset + (query.limit ?? 100)).map((r) => toResourceFhir(r.resource, r.sourceId));
    }
    if (!PARAM_NAME.test(groupBy.field) && groupBy.field !== 'source_resource_type') throw new ApiError(400, `invalid aggregation field: ${groupBy.field}`);
    const byDate = orderBy !== undefined && orderBy.field !== '*';
    if (byDate && orderBy!.field !== 'sort_date') throw new ApiError(400, `unsupported order_by field: ${orderBy!.field} (sort_date only)`);
    const groups = new Map<string, { count: number; max: string; min: string }>();
    for (const r of rows) {
      const labels = groupBy.field === 'source_resource_type' ? [query.from] : await this.provider.indexedValues(userId, query.from, r.id, groupBy.field);
      const date = sortDate(r);
      for (const label of labels) {
        const g = groups.get(label) ?? { count: 0, max: '', min: '' };
        g.count++;
        if (date !== '' && (g.max === '' || date > g.max)) g.max = date;
        if (date !== '' && (g.min === '' || date < g.min)) g.min = date;
        groups.set(label, g);
      }
    }
    const out: AggregationRow[] = [...groups.entries()].map(([label, g]) => ({ label, value: byDate ? ((orderBy!.fn ?? 'max') === 'min' ? g.min : g.max) : g.count }));
    out.sort((a, b) => (typeof a.value === 'number' && typeof b.value === 'number' ? b.value - a.value : String(b.value).localeCompare(String(a.value))));
    return out;
  }

  // --- per source (the Sources page; Sources stays a store until its own child) ---

  async sourceCounts(ctx: ApiContext, sourceId: string): Promise<{ source_id: string; resource_type: string; count: number }[]> {
    return (await this.provider.countByType(this.who(ctx), sourceId)).map((c) => ({ source_id: sourceId, resource_type: c.resourceType, count: c.count }));
  }

  /**
   * The person this account's own records are about (yourphr#696).
   *
   * A record the person writes has to say whose it is — `subject`, and `performer` when they
   * measured it themselves. That is the PGHD pattern: the resource states who asserted it, rather
   * than a flag beside it. But an account holds one `Patient` per connected source, because that is
   * what each provider sent, and identity is LOCAL: Epic's `Patient/123` and a clinic's
   * `Patient/456` are different resources about the same human.
   *
   * So the account's own `manual` source carries one person record, and it learns identifiers from
   * the sources the person has CONFIRMED are about them (yourphr#761). Each identifier keeps __the
   * system that issued it__: an MRN is exclusive to the organisation that issued it (it is the
   * number on that hospital's wristband), so recording "Epic knows this person as E12345" is a
   * fact, while re-stamping it as a YourPHR number would not be.
   *
   * Confirmation is the point. Until #761 this learned from EVERY source, which quietly assumed
   * that every portal someone can read is a portal about them — and portals grant proxy access, so
   * a parent reading a child's record had the child's MRN land on their own person record. A SMART
   * launch proves the login and names the Patient the token was issued for; it does not say the two
   * are the same human. The person says that, once, per source.
   *
   * What this deliberately does NOT do: merge clinical data, rewrite a provider's Patient, or
   * resolve a disagreement between two sources.
   */
  async selfPatient(ctx: ApiContext): Promise<{ reference: string; id: string }> {
    const userId = this.who(ctx);
    const manual = `source-${(await this.engine.managers.sources.manualSource(ctx)).id}`;

    // Every identifier the connected sources have told us about this person, each under its own
    // issuing system. Sorted so the record does not churn on every call.
    const learned = new Map<string, { system: string; value: string }>();
    const confirmed = await this.identityAnswers(ctx);
    for (const held of await this.provider.list(userId, { resourceType: 'Patient' })) {
      if (held.sourceId === manual) continue; // our own record is not evidence about itself
      if (confirmed.get(held.id)?.answer !== 'self') continue; // unanswered, or someone they care for
      for (const identifier of ((held.resource as { identifier?: { system?: string; value?: string }[] }).identifier ?? [])) {
        const system = (identifier.system ?? '').trim();
        const value = (identifier.value ?? '').trim();
        if (system === '' || value === '') continue; // an identifier with no system names nothing
        learned.set(`${system}|${value}`, { system, value });
      }
    }
    const identifier = [...learned.values()].sort((a, b) => `${a.system}|${a.value}`.localeCompare(`${b.system}|${b.value}`));

    const held = (await this.provider.list(userId, { resourceType: 'Patient', sourceId: manual }))
      .sort((a, b) => a.lastUpdated.localeCompare(b.lastUpdated))[0];
    const id = held?.resource?.id ?? randomUUID();
    const existing = (held?.resource as { identifier?: unknown[] } | undefined)?.identifier ?? [];

    // Written on first use, and again only when what we have learned actually changed.
    if (!held || JSON.stringify(existing) !== JSON.stringify(identifier)) {
      await this.writer(ctx, manual).upsert({
        resourceType: 'Patient',
        id,
        ...(identifier.length ? { identifier } : {}),
        meta: { tag: [{ ...PGHD_TAG }] },
      } as Resource);
    }
    return { reference: `Patient/${id}`, id };
  }

  /**
   * What the person has said about each source's Patient: theirs, or someone they care for
   * (yourphr#761).
   *
   * Read from Provenance records in their own manual source — one per answer, naming the source
   * Patient it is about. Nothing is assumed from their absence: no answer means the question has
   * not been put yet, which is what the review screen is for.
   */
  private async identityAnswers(ctx: ApiContext): Promise<Map<string, { answer: IdentityAnswer; at: string }>> {
    const manual = `source-${(await this.engine.managers.sources.manualSource(ctx)).id}`;
    const out = new Map<string, { answer: IdentityAnswer; at: string }>();
    for (const held of await this.provider.list(this.who(ctx), { resourceType: 'Provenance', sourceId: manual })) {
      const p = held.resource as { target?: { reference?: string }[]; recorded?: string; activity?: { coding?: { system?: string; code?: string }[] } };
      const code = (p.activity?.coding ?? []).find((c) => c.system === IDENTITY_ASSERTION)?.code;
      const target = (p.target ?? [])[0]?.reference ?? '';
      if ((code !== 'self' && code !== 'not-self') || !target.startsWith('Patient/')) continue;
      const id = target.slice('Patient/'.length);
      const at = p.recorded ?? '';
      // The latest answer stands: someone may correct themselves.
      if (!out.has(id) || at >= (out.get(id)?.at ?? '')) out.set(id, { answer: code, at });
    }
    return out;
  }

  /**
   * Every connected source's identity, what is known about it, and what the person has said
   * (yourphr#761).
   *
   * The account's own manual source is not in this list: a record the person typed is theirs by
   * construction. Nothing here merges anything — it reports.
   */
  async sourceIdentities(ctx: ApiContext): Promise<SourceIdentity[]> {
    const userId = this.who(ctx);
    const manualId = (await this.engine.managers.sources.manualSource(ctx)).id;
    const sources = (await this.engine.managers.sources.list(ctx)).filter((s) => s.id !== manualId);
    const answers = await this.identityAnswers(ctx);

    const held: { source: (typeof sources)[number]; patient: StoredRecord | undefined }[] = [];
    for (const source of sources) {
      const patients = await this.provider.list(userId, { resourceType: 'Patient', sourceId: `source-${source.id}` });
      held.push({ source, patient: patients.sort((a, b) => a.id.localeCompare(b.id))[0] });
    }

    const identities: SourceIdentity[] = held
      .filter((h) => h.patient !== undefined)
      .map(({ source, patient }) => {
        const demographics = demographicsOf(patient!.resource);
        // Real sources routinely have no display name — an upload, and anything carried over from
        // the Go stack — so what to call one is decided once, here (yourphr#761).
        const label = labelFor(source.display, demographics.name);
        const uploaded = source.platformType === 'manual';
        // The token named this very record — the evidence a hospital MPI cannot have. An upload
        // carries no such statement, whatever the file contains.
        const authenticated = !uploaded && source.patient !== '' && source.patient === patient!.id;
        const others = held
          .filter((o) => o.patient !== undefined && o.source.id !== source.id)
          .map((o) => {
            const theirs = demographicsOf(o.patient!.resource);
            return { label: labelFor(o.source.display, theirs.name), demographics: theirs };
          });
        const { evidence, suggested, conflicts } = evidenceFor({ label, authenticated, uploaded, demographics, others });
        for (const o of held) {
          if (o.patient === undefined || o.source.id === source.id) continue;
          evidence.push(...matchingEvidence(patient!.resource, {
            label: labelFor(o.source.display, demographicsOf(o.patient.resource).name),
            resource: o.patient.resource,
          }));
        }
        return {
          sourceId: `source-${source.id}`,
          display: source.display,
          label,
          patientId: patient!.id,
          demographics,
          answer: answers.get(patient!.id)?.answer ?? '',
          suggested,
          evidence,
          conflicts,
        };
      });

    // A number issued by one organisation turning up under another's system is worth a person's
    // attention, and is reported against the identities the person has confirmed as their own.
    const confirmed = identities.filter((i) => i.answer === 'self');
    const clashes = identifierConflicts(
      confirmed.map((i) => ({
        label: i.label,
        identifiers: (((held.find((h) => h.patient?.id === i.patientId)?.patient?.resource as { identifier?: { system?: string; value?: string }[] })?.identifier) ?? [])
          .filter((id) => !isLoginIdentifier(id))
          .map((id) => ({ system: (id.system ?? '').trim(), value: (id.value ?? '').trim() })),
      })),
    );
    for (const identity of confirmed) identity.conflicts = [...identity.conflicts, ...clashes];
    return identities.sort((a, b) => a.label.localeCompare(b.label));
  }

  /**
   * The person answers: this source's records are about me, or about someone I care for
   * (yourphr#761).
   *
   * Recorded as a Provenance — who said it, when, about which Patient — in their own manual source,
   * so the statement is a record of its own and the provider's Patient is never rewritten. The
   * answer changes what the person record learns; it changes no clinical record's attribution.
   */
  async assertIdentity(ctx: ApiContext, sourceId: string, answer: IdentityAnswer): Promise<{ sourceId: string; answer: IdentityAnswer }> {
    if (answer !== 'self' && answer !== 'not-self') throw new ApiError(400, 'the answer is either self or not-self');
    const identity = (await this.sourceIdentities(ctx)).find((i) => i.sourceId === sourceId);
    if (!identity) throw new ApiError(404, 'no such source identity');

    const manual = `source-${(await this.engine.managers.sources.manualSource(ctx)).id}`;
    await this.writer(ctx, manual).upsert({
      resourceType: 'Provenance',
      id: randomUUID(),
      target: [{ reference: `Patient/${identity.patientId}` }],
      recorded: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      activity: {
        coding: [{ system: IDENTITY_ASSERTION, code: answer, display: answer === 'self' ? 'The account holder says this is their own record' : 'The account holder says this record is about someone else' }],
      },
      agent: [{ who: { reference: (await this.selfPatient(ctx)).reference } }],
      meta: { tag: [{ ...PGHD_TAG }] },
    } as Resource);

    // What the person record knows follows from the answer, so it is rebuilt here rather than at
    // the next read: an identifier learned from a source they have just disowned must go.
    await this.selfPatient(ctx);
    return { sourceId, answer };
  }

  /**
   * The machines the person says they measure themselves with (yourphr#764).
   *
   * Only the ones they named themselves: a Device a hospital sent describes an implant or a piece of
   * their equipment, not something the person picks from a list when entering a reading.
   */
  async ownDevices(ctx: ApiContext): Promise<{ id: string; name: string }[]> {
    const manual = `source-${(await this.engine.managers.sources.manualSource(ctx)).id}`;
    return this.chartOnly(await this.provider.list(this.who(ctx), { resourceType: 'Device', sourceId: manual }))
      .filter((held) => !held.resource.meta?.profile?.some((profile) => profile.split('|')[0] === US_CORE_IMPLANTABLE_DEVICE))
      .map((held) => ({
        id: held.id,
        name: ((held.resource as { deviceName?: { name?: string }[] }).deviceName ?? []).map((n) => n.name ?? '').find((n) => n !== '') ?? '',
      }))
      .filter((d) => d.name !== '')
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * The Device record for a machine the person named, made once and reused after that (yourphr#764).
   *
   * It carries the name they typed and nothing else. A cuff called "Omron" is not evidence of a
   * manufacturer, a model or a serial number, so none is recorded — a device record that claims more
   * than the person said would be the same invention this entry path refuses everywhere else.
   *
   * Reuse is by the name as written, ignoring case and surrounding space, within the person's own
   * devices. Two readings they both attributed to "Omron cuff" came from one cuff.
   */
  async deviceFor(ctx: ApiContext, name: string): Promise<{ reference: string; id: string }> {
    const stated = name.trim();
    if (stated === '') throw new ApiError(400, 'a device needs a name');
    const existing = (await this.ownDevices(ctx)).find((d) => d.name.toLowerCase() === stated.toLowerCase());
    if (existing) return { reference: `Device/${existing.id}`, id: existing.id };

    const manual = `source-${(await this.engine.managers.sources.manualSource(ctx)).id}`;
    const id = randomUUID();
    await this.writer(ctx, manual).upsert({
      resourceType: 'Device',
      id,
      // `user-friendly-name` is FHIR's own type for what someone calls a device, as opposed to a
      // manufacturer's model name — which is what this is, and all it is.
      deviceName: [{ name: stated, type: 'user-friendly-name' }],
      patient: { reference: (await this.selfPatient(ctx)).reference },
      meta: { tag: [{ ...PGHD_TAG }] },
    } as Resource);
    return { reference: `Device/${id}`, id };
  }

  /** The reference to use for a device the caller names, by id or by name. Empty when they named none. */
  async deviceReference(ctx: ApiContext, byId: string, byName: string): Promise<string> {
    if (byId.trim() !== '') {
      const held = (await this.ownDevices(ctx)).find((d) => d.id === byId.trim());
      // A device id that is not one of theirs is a client mistake, not a fact to record.
      if (!held) throw new ApiError(400, 'that is not one of your devices');
      return `Device/${held.id}`;
    }
    if (byName.trim() === '') return ''; // they named no device, which is an answer
    return (await this.deviceFor(ctx, byName)).reference;
  }

  async patientOf(ctx: ApiContext, sourceId: string): Promise<Record<string, unknown> | null> {
    const patients = (await this.provider.list(this.who(ctx), { resourceType: 'Patient', sourceId })).sort((a, b) => b.lastUpdated.localeCompare(a.lastUpdated));
    return patients[0] ? toResourceFhir(patients[0].resource, sourceId) : null;
  }

  async exportSource(ctx: ApiContext, sourceId: string): Promise<{ resourceType: 'Bundle'; type: 'collection'; total: number; entry: { resource: unknown }[] }> {
    const entry = (await this.provider.list(this.who(ctx), { sourceId })).map((r) => ({ resource: withoutLoginIdentifiers(r.resource) as unknown }));
    return { resourceType: 'Bundle', type: 'collection', total: entry.length, entry };
  }

  /** Removes every record a source wrote for the caller: rows, index, history. Returns the row count. */
  async removeSource(ctx: ApiContext, sourceId: string): Promise<number> {
    return this.provider.removeBySource(this.who(ctx), sourceId);
  }

  /** Everything the caller holds, then the handle — the account is going. */
  async removeAll(ctx: ApiContext): Promise<number> {
    const userId = this.who(ctx);
    const n = await this.provider.removeAll(userId);
    await this.favoritesProvider?.removeAll(userId);
    await this.provider.release(userId);
    return n;
  }

  // --- find anything by words (yourphr#599) ---

  /**
   * GET /secure/resources/search?q=…: the caller's records whose human-readable text matches every
   * word, best match first, in the dashboard's ResourceListItem shape plus a snippet. Under two
   * characters answers nothing (Go's rule for the same box). Isolation is the owner seam: the
   * provider searches one account's text and nothing else.
   */
  async searchText(ctx: ApiContext, q: string, page: { limit?: number; page?: number } = {}): Promise<(RecentItem & { snippet: string })[]> {
    const userId = this.who(ctx);
    const query = q.trim();
    if (query.length < 2) return [];
    const limit = Math.min(Math.max(page.limit ?? 20, 1), 100);
    const offset = Math.max(page.page ?? 0, 0) * limit;
    // Expand before paging: a Device hit can expose two independently addressable procedures.
    const items: (RecentItem & { snippet: string })[] = [];
    let hitOffset = 0;
    const batchSize = 100;
    while (items.length < offset + limit) {
      const hits = await this.provider.textSearch(userId, query, { limit: batchSize, offset: hitOffset });
      for (const hit of hits) {
        const stored = await this.provider.read(userId, hit.resourceType, hit.id);
        if (!stored) continue;
        if (RecordsManager.needsReview(stored.resource)) continue; // kept, but not yet a chart fact
        const projections: StoredRecord[] = [];
        for (const projection of implantProcedures(stored)) {
          if (!RecordsManager.needsReview(projection.resource)
            && await this.provider.textMatches(textFor(projection.resource), query)) projections.push(projection);
        }
        for (const row of [stored, ...projections]) {
          const shaped = toResourceFhir(row.resource, row.sourceId);
          const date = String(shaped['sort_date'] ?? '').slice(0, 10);
          items.push({ source_id: row.sourceId, source_resource_type: row.resourceType, source_resource_id: row.id, title: String(shaped['sort_title'] ?? '') || row.resourceType, ...(date ? { date } : {}), snippet: row === stored ? hit.snippet : textFor(row.resource) });
        }
      }
      if (hits.length < batchSize) break;
      hitOffset += hits.length;
    }
    return items.slice(offset, offset + limit);
  }

  // --- the resource graph (yourphr#605): Go's MedicalHistory graph, scoped to what the page reads ---

  /**
   * POST /secure/resource/graph/MedicalHistory. Go builds a directed graph of every record (vertices)
   * and reference (edges), reverses edges into the graph's "source" types so Encounters are roots,
   * then flattens each requested root: every record reachable from it, in either direction, except
   * Binary, deduplicated, newest first. Here the edges are the search index's reference values —
   * a query, not a crawl — walked both ways from each requested record. Only MedicalHistory exists;
   * the page asks for its Encounters and reads `related_resources` off each.
   */
  async graph(ctx: ApiContext, graphType: string, ids: { source_id?: string; source_resource_type?: string; source_resource_id?: string }[]): Promise<{ results: Record<string, Record<string, unknown>[]> }> {
    const userId = this.who(ctx);
    if (graphType !== 'MedicalHistory') throw new ApiError(400, `unsupported graph type ${JSON.stringify(graphType)} — only MedicalHistory exists here`);
    if (!Array.isArray(ids) || ids.length === 0) throw new ApiError(400, 'resource_ids is required');
    const byDateDesc = (a: Record<string, unknown>, b: Record<string, unknown>): number => String(b['sort_date'] ?? '').localeCompare(String(a['sort_date'] ?? ''));
    const results: Record<string, Record<string, unknown>[]> = {};
    let walked = 0;
    for (const id of ids) {
      const resourceType = String(id.source_resource_type ?? '');
      const resourceId = String(id.source_resource_id ?? '');
      if (!resourceType || !resourceId) continue;
      // Let the server answer between visits (yourphr#910): a page can ask for thousands.
      if (++walked % 50 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
      const root = await this.provider.read(userId, resourceType, resourceId);
      if (!root) continue; // not this account's, or gone — silently absent, as Go's IN query leaves it
      // Bounded (yourphr#910): a visit's related records are what it points to and what points at
      // it, plus ONE hop out from those (a report's results, an observation's performer). Never back
      // in through anything else, and never through the Patient: nearly every record references the
      // Patient, so an unbounded walk pulled the whole chart into every visit and hung production.
      const rootKey = `${resourceType}/${resourceId}`;
      const visited = new Set<string>([rootKey]);
      const queue: { key: string; depth: number }[] = [{ key: rootKey, depth: 0 }];
      const related: Record<string, unknown>[] = [];
      while (queue.length > 0) {
        const { key: current, depth } = queue.shift()!;
        if (depth >= 2) continue;
        const [type, rid] = current.split('/') as [string, string];
        const neighbours = new Set<string>(await this.provider.referencesFrom(userId, type, rid));
        if (depth === 0) for (const r of await this.provider.referencedBy(userId, current)) neighbours.add(`${r.resourceType}/${r.id}`);
        for (const next of neighbours) {
          if (visited.has(next) || next.startsWith('Binary/') || next.startsWith('Patient/')) continue;
          visited.add(next);
          const [nType, nId] = next.split('/') as [string, string];
          const stored = await this.provider.read(userId, nType, nId);
          if (!stored) continue; // a dangling reference: the record was never synced
          related.push(toResourceFhir(stored.resource, stored.sourceId));
          queue.push({ key: next, depth: depth + 1 });
        }
      }
      related.sort(byDateDesc);
      (results[resourceType] ??= []).push({ ...toResourceFhir(root.resource, root.sourceId), related_resources: related });
    }
    for (const list of Object.values(results)) list.sort(byDateDesc);
    return { results };
  }

  // --- favourites (yourphr#616): an annotation on a record, through the same door ---

  /** Only Practitioner is starred — the one kind the UI stars, so a typo cannot star the world. */
  static supportsFavorites(resourceType: string): boolean {
    return resourceType === 'Practitioner';
  }

  private favorites_(): BaseFavoritesProvider {
    if (!this.favoritesProvider) throw new ApiError(501, 'favourites are not available on this instance');
    return this.favoritesProvider;
  }

  private checkFavorite(fav: Favorite): void {
    if (!fav.source_id || !fav.resource_type || !fav.resource_id) throw new ApiError(400, 'invalid request payload');
    if (!RecordsManager.supportsFavorites(fav.resource_type)) throw new ApiError(400, 'only Practitioner resources are supported');
  }

  async favorites(ctx: ApiContext, resourceType: string): Promise<Favorite[]> {
    const userId = this.who(ctx);
    if (!RecordsManager.supportsFavorites(resourceType)) throw new ApiError(400, 'only Practitioner resources are supported');
    return this.favorites_().list(userId, resourceType);
  }

  async addFavorite(ctx: ApiContext, fav: Favorite, at = new Date()): Promise<Favorite> {
    const userId = this.who(ctx);
    this.checkFavorite(fav);
    await this.favorites_().add(userId, fav, at);
    return fav;
  }

  async removeFavorite(ctx: ApiContext, fav: Favorite): Promise<boolean> {
    const userId = this.who(ctx);
    this.checkFavorite(fav);
    return this.favorites_().remove(userId, fav);
  }

  // --- writes: the worker and the migration tool ---

  /** A writer bound to the caller's account and one source — what a sync pass or an import writes through. */
  writer(ctx: ApiContext, sourceId: string): RecordsWriter {
    return this.provider.writer(this.who(ctx), sourceId);
  }

  /** A document already in the caller's own records. Another account's document is never found here. */
  async patientDocument(ctx: ApiContext, value: unknown): Promise<PatientDocument | undefined> {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string') throw new ApiError(400, 'Choose a document from your uploaded documents.');
    const raw = value.trim();
    if (raw === '') return undefined;
    const id = raw.startsWith('DocumentReference/') ? raw.slice('DocumentReference/'.length) : raw;
    const held = await this.provider.read(this.who(ctx), 'DocumentReference', id);
    if (!held) throw new ApiError(400, 'That document is not in your records. Choose a document you uploaded on the Sources page.');
    return patientDocumentOf(held.resource as DocumentReference, held.id);
  }

  /** Replace a patient-entered vital, allergy, medication, condition, immunization or procedure; the id and the source stay as they are. */
  async editPatientEntry(ctx: ApiContext, resourceType: string, id: string, body: unknown): Promise<{ resource: Resource; sourceId: string; sortTitle: string; review: string[] }> {
    const userId = this.who(ctx);
    const stored = await this.provider.read(userId, resourceType, id);
    if (!stored) throw new ApiError(404, 'not found');
    if (!(await this.engine.managers.sources.isManual(ctx, stored.sourceId))) {
      throw new ApiError(409, 'this record was not entered by you, so it cannot be edited here');
    }
    const kinds = new Map<string, string[]>([
      ['Observation', ['vital']],
      ['AllergyIntolerance', ['allergy', 'allergies']],
      ['MedicationStatement', ['medication', 'medications']],
      ['Condition', ['condition', 'conditions', 'problem', 'problems']],
      ['Immunization', ['immunization', 'immunizations']],
      ['Procedure', ['procedure', 'procedures']],
      ['FamilyMemberHistory', ['family-history', 'family_history', 'familymemberhistory']],
      ['Goal', ['goal', 'goals']],
      ['Encounter', ['visit', 'visits', 'encounter']],
      ['Coverage', ['insurance', 'coverage']],
      ['DocumentReference', DOCUMENT_KINDS],
    ]);
    type EntryResource = {
      id?: string;
      meta?: Resource['meta'];
      subject?: { reference?: string };
      patient?: { reference?: string };
      device?: { reference?: string };
      effectiveDateTime?: string;
      recordedDate?: string;
      dateAsserted?: string;
      startDate?: string;
      startCodeableConcept?: { text?: string };
      occurrenceDateTime?: string;
      occurrenceString?: string;
      recorded?: string;
      performedDateTime?: string;
      performedString?: string;
      performer?: { actor?: { display?: string } }[];
      relationship?: { text?: string };
      condition?: { onsetPeriod?: { start?: string }; onsetString?: string }[];
      note?: { text?: string }[];
      period?: { start?: string };
      class?: { display?: string };
      participant?: { individual?: { display?: string } }[];
      extension?: { url: string; valueString?: string }[];
      beneficiary?: { reference?: string };
      subscriberId?: string;
      subscriber?: { display?: string };
    };
    const old = stored.resource as unknown as EntryResource;
    const marked = old.meta?.source === PATIENT_ENTRY_SOURCE
      || (old.meta?.tag ?? []).some((t) => t.system === RECORD_ORIGIN && (t.code === PGHD || t.code === 'patient-reported'));
    if (!kinds.has(resourceType) || !marked) {
      throw new ApiError(409, 'only a vital, allergy, medication, condition, immunization, procedure, family history, visit, goal, insurance or document you entered can be edited here');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, 'a patient entry is required');
    const entry = { ...(body as Record<string, unknown>) };
    for (const field of ['kind', 'vital', 'name', 'unit', 'status', 'device', 'device_name', 'effective_date_time']) {
      if (entry[field] !== undefined && entry[field] !== null && typeof entry[field] !== 'string') {
        throw new ApiError(400, field + ' must be text');
      }
    }
    for (const field of ['value', 'systolic', 'diastolic']) {
      if (entry[field] !== undefined && entry[field] !== null && typeof entry[field] !== 'number') {
        throw new ApiError(400, field + ' must be a number');
      }
    }
    const request = entry as PatientEntryRequest;
    const lab = resourceType === 'Observation' && isLabEntry(old);
    const reported = resourceType === 'Observation' ? symptomEntryKind(old) : undefined;
    if (!request.kind || request.kind.trim() === '') request.kind = reported ?? (lab ? 'lab' : kinds.get(resourceType)![0]!);
    if (resourceType === 'Observation' && reported !== requestedSymptomKind(request.kind)) {
      throw new ApiError(409, 'a correction cannot change a symptom, a lifestyle fact or another observation into a different kind of record');
    }
    if (resourceType === 'Observation' && lab !== LAB_KINDS.includes(request.kind.trim().toLowerCase())) {
      throw new ApiError(409, 'a correction cannot change a lab result into another kind of observation, or another observation into a lab result');
    }

    const dateField = resourceType === 'Procedure' ? 'performedDateTime' : resourceType === 'Immunization' ? 'occurrenceDateTime' : resourceType === 'Observation' ? 'effectiveDateTime' : resourceType === 'AllergyIntolerance' || resourceType === 'Condition' ? 'recordedDate' : 'dateAsserted';
    const dateOmitted = request.effective_date_time === undefined || request.effective_date_time === null || request.effective_date_time.trim() === '';
    if (dateOmitted && old[dateField]) request.effective_date_time = old[dateField];
    if (dateOmitted && resourceType === 'Immunization' && !old.occurrenceDateTime && old.occurrenceString) request.effective_date_time = old.occurrenceString;
    if (resourceType === 'Procedure') {
      if (dateOmitted && !old.performedDateTime && old.performedString) request.effective_date_time = old.performedString;
      if (entry['performer'] === undefined && old.performer?.[0]?.actor?.display) request.performer = old.performer[0].actor.display;
    }
    if (resourceType === 'Encounter') {
      const previousDate = old.period?.start
        ?? old.extension?.find((e) => e.url === VISIT_ORIGINAL_DATE)?.valueString;
      if (dateOmitted && previousDate) request.effective_date_time = previousDate;
      if (entry['encounter_class'] === undefined && old.class?.display) request.encounter_class = old.class.display;
      const previousPerson = old.participant?.[0]?.individual?.display;
      if (entry['performer'] === undefined && previousPerson) request.performer = previousPerson;
    }
    if (resourceType === 'Coverage') {
      const previousDate = old.period?.start
        ?? old.extension?.find((e) => e.url === VISIT_ORIGINAL_DATE)?.valueString;
      if (dateOmitted && previousDate) request.effective_date_time = previousDate;
      if (entry['member_id'] === undefined && old.subscriberId) request.member_id = old.subscriberId;
      if (entry['policy_holder'] === undefined && old.subscriber?.display) request.policy_holder = old.subscriber.display;
    }
    const subject = (resourceType === 'AllergyIntolerance' || resourceType === 'Immunization' || resourceType === 'FamilyMemberHistory' ? old.patient?.reference : resourceType === 'Coverage' ? old.beneficiary?.reference : old.subject?.reference) ?? '';

    if (resourceType === 'FamilyMemberHistory') {
      const previous = old.condition?.[0];
      const onset = previous?.onsetPeriod?.start ?? previous?.onsetString;
      if (dateOmitted && onset) request.effective_date_time = onset;
      if ((entry['relationship'] === undefined || entry['relationship'] === null) && old.relationship?.text) {
        request.relationship = old.relationship.text;
      }
    }
    if (resourceType === 'Goal' && dateOmitted) {
      const previous = old.startDate ?? old.startCodeableConcept?.text;
      if (previous) request.effective_date_time = previous;
    }
    if (resourceType === 'DocumentReference') {
      const previous = stored.resource as DocumentReference;
      const previousDate = previous.context?.period?.start
        ?? previous.extension?.find((e) => e.url === VISIT_ORIGINAL_DATE)?.valueString;
      if (dateOmitted && previousDate) request.effective_date_time = previousDate;
      const statedAuthor = previous.author?.find(isStatedDocumentAuthor)?.display;
      if ((entry['original_author'] === undefined || entry['original_author'] === null) && statedAuthor) {
        request.original_author = statedAuthor;
      }
    }
    const now = new Date();
    let built: BuiltRecord;
    try {
      // Build once before resolving a device, so an empty correction creates nothing.
      built = buildPatientRecord(request, now, { subject });
    } catch (err) {
      if (err instanceof PatientEntryError) throw new ApiError(400, err.message);
      throw err;
    }
    if (built.resource.resourceType !== resourceType) {
      throw new ApiError(409, 'a correction cannot change the type of a record');
    }
    if (resourceType === 'DocumentReference') {
      const previous = stored.resource as DocumentReference;
      const saved = previous.context?.related?.[0]?.reference;
      let document: PatientDocument | undefined;
      if ((entry['document'] === undefined || entry['document'] === null) && saved) {
        const held = await this.provider.read(userId, 'DocumentReference', saved.slice('DocumentReference/'.length));
        // The uploaded document may since have been removed; the entry keeps what it said about it.
        document = held
          ? patientDocumentOf(held.resource as DocumentReference, held.id)
          : {
              reference: saved,
              content: previous.content,
              authors: (previous.author ?? []).filter((a, i) => !isStatedDocumentAuthor(a) && !(i === 0 && a.reference === subject)),
            };
      } else {
        document = await this.patientDocument(ctx, entry['document']);
      }
      if (document?.reference === 'DocumentReference/' + id) {
        throw new ApiError(400, 'Choose the document you uploaded, not this record itself.');
      }
      try {
        built = buildPatientRecord(request, now, { subject, ...(document ? { document } : {}) });
      } catch (err) {
        if (err instanceof PatientEntryError) throw new ApiError(400, err.message);
        throw err;
      }
    }
    let device = '';
    if (resourceType === 'Observation') {
      if (entry['device'] === undefined && entry['device_name'] === undefined) {
        device = old.device?.reference ?? '';
      } else {
        device = await this.deviceReference(ctx, request.device ?? '', request.device_name ?? '');
      }
      if (device !== '') built = buildPatientRecord(request, now, { subject, device });
    }

    const resource = built.resource as unknown as EntryResource;
    if (resourceType === 'Immunization' && old.recorded) resource.recorded = old.recorded;
    if ((lab || reported) && dateOmitted && !old.effectiveDateTime) {
      // The builder has already noted the missing date. Keep the person's unreadable date, if there was one.
      const previous = (old.note ?? []).map((n) => n.text ?? '').find((t) => t.startsWith('the date "') && t.endsWith('" could not be read, so this record has no date yet'));
      if (previous) {
        const noDate = reported ? SYMPTOM_MISSING_DATE : 'This record has no date. Enter the date of the lab test.';
        const missing = built.review.indexOf(noDate);
        if (missing !== -1) {
          built.review[missing] = previous;
          resource.note = (resource.note ?? []).map((n) => n.text === noDate ? { ...n, text: previous } : n);
        }
      }
    }
    if (!lab && !reported && dateOmitted && !old[dateField] && resourceType !== 'Immunization' && resourceType !== 'Procedure' && resourceType !== 'FamilyMemberHistory' && resourceType !== 'Encounter' && resourceType !== 'Goal' && resourceType !== 'Coverage' && resourceType !== 'DocumentReference') {
      delete resource[dateField];
      const reason = 'this record still has no date; enter the date it refers to';
      built.review.push(reason);
      resource.note = [...(resource.note ?? []), { text: reason }];
    }
    const builtMeta = resource.meta ?? {};
    const extraTags = (old.meta?.tag ?? []).filter((t) => !(t.system === RECORD_ORIGIN && [PGHD, NEEDS_REVIEW, 'patient-reported'].includes(t.code ?? '')) && !(t.system === LAB_ENTRY_TAG.system && t.code === LAB_ENTRY_TAG.code) && !isSymptomEntryTag(t));
    const tags = [...(builtMeta.tag ?? [])].filter((t) => !(t.system === RECORD_ORIGIN && t.code === NEEDS_REVIEW));
    if (built.review.length) tags.push({ system: RECORD_ORIGIN, code: NEEDS_REVIEW, display: 'Needs review' });
    resource.id = stored.id;
    resource.meta = { ...(old.meta ?? {}), source: PATIENT_ENTRY_SOURCE, tag: [...tags, ...extraTags] };

    const current = await this.provider.read(userId, resourceType, id);
    if (!current) throw new ApiError(404, 'not found');
    if (current.sourceId !== stored.sourceId) throw new ApiError(409, 'this record changed while it was being edited');
    const writer = this.writer(ctx, stored.sourceId);
    const outcome = writer.upsertPatientEdit ? await writer.upsertPatientEdit(resource as unknown as Resource) : await writer.upsert(resource as unknown as Resource);
    if (outcome !== 'stale' && outcome !== 'unchanged') {
      await this.writePatientEntryProvenance(ctx, resource as unknown as Resource, stored.sourceId, 'UPDATE');
    }
    return { resource: resource as unknown as Resource, sourceId: stored.sourceId, sortTitle: built.sortTitle, review: built.review };
  }

  /** Create a record from the patient-entry form and keep a Provenance for that creation (yourphr#313). */
  async createPatientEntry(ctx: ApiContext, resource: Resource): Promise<{ id: string; outcome: 'created' | 'updated' | 'unchanged' }> {
    const saved = await this.savePatientRecord(ctx, resource);
    if (saved.outcome !== 'unchanged') {
      const stored = await this.provider.read(this.who(ctx), resource.resourceType, saved.id);
      if (!stored) throw new ApiError(500, 'the saved record could not be read');
      await this.writePatientEntryProvenance(ctx, resource, stored.sourceId, saved.outcome === 'created' ? 'CREATE' : 'UPDATE');
    }
    return saved;
  }

  /** Who created or corrected a patient entry, when, and through which system. Holds no clinical content. */
  private async writePatientEntryProvenance(ctx: ApiContext, resource: Resource, sourceId: string, action: 'CREATE' | 'UPDATE'): Promise<void> {
    const self = await this.selfPatient(ctx);
    const provenance: Provenance = {
      resourceType: 'Provenance',
      id: randomUUID(),
      target: [{ reference: resource.resourceType + '/' + resource.id }],
      recorded: new Date().toISOString(),
      activity: {
        coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-DataOperation', code: action, display: action === 'CREATE' ? 'create' : 'update' }],
      },
      agent: [
        {
          type: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-ParticipationType', code: 'AUT', display: 'author' }] },
          who: { reference: self.reference },
        },
        {
          type: { coding: [{ system: 'http://hl7.org/fhir/us/core/CodeSystem/us-core-provenance-participant-type', code: 'transmitter', display: 'Transmitter' }] },
          who: { display: 'YourPHR' },
        },
      ],
      meta: { source: PATIENT_ENTRY_SOURCE, tag: [{ ...PGHD_TAG }, { ...PATIENT_ENTRY_PROVENANCE }] },
    };
    await this.writer(ctx, sourceId).upsert(provenance);
  }

  /** A deleted or discarded patient entry takes the provenance written for it along. */
  private async removePatientEntryProvenance(ctx: ApiContext, stored: StoredRecord): Promise<void> {
    if (stored.resourceType === 'Provenance' || stored.resource.meta?.source !== PATIENT_ENTRY_SOURCE) return;
    const userId = this.who(ctx);
    const target = stored.resourceType + '/' + stored.id;
    for (const held of await this.provider.list(userId, { resourceType: 'Provenance', sourceId: stored.sourceId })) {
      const entry = held.resource as Provenance;
      if (entry.meta?.tag?.some((t) => t.system === PATIENT_ENTRY_PROVENANCE.system && t.code === PATIENT_ENTRY_PROVENANCE.code)
        && entry.target.some((t) => t.reference === target)) {
        await this.provider.removeRecord(userId, 'Provenance', held.id);
      }
    }
  }

  /**
   * Save a record the PATIENT wrote (yourphr#683).
   *
   * Distinct from `writer()` above, which the worker and the migration use: those write on behalf
   * of a provider that asserted something. This writes on behalf of the person, through their own
   * `manual` source, so provenance stays truthful and a hand-entered practitioner can never be
   * mistaken for one Epic sent.
   *
   * Upsert by the resource's own id, which is what makes create and update the same operation —
   * the Angular app POSTs a new Practitioner and PUTs an edited one, and both are "this is what I
   * say about this record now".
   */
  async savePatientRecord(ctx: ApiContext, resource: Resource): Promise<{ id: string; outcome: 'created' | 'updated' | 'unchanged' }> {
    ctx.requireAuthenticated();
    if (!resource || typeof resource !== 'object') throw new ApiError(400, 'a resource is required');
    const type = (resource as { resourceType?: unknown }).resourceType;
    if (typeof type !== 'string' || type === '') throw new ApiError(400, 'the resource needs a resourceType');
    const id = (resource as { id?: unknown }).id;
    if (typeof id !== 'string' || id.trim() === '') throw new ApiError(400, 'the resource needs an id');

    // An edit lands where the record already lives when that is one of the caller's OWN manual
    // sources (yourphr#736). Before manualSource matched exactly, a migrated instance could file a
    // hand-entered record under an older manual source; sending its edit to "Added by you" instead
    // would be refused as a cross-source collision and the patient could never correct it. A record
    // held by a synced provider is not theirs to overwrite, and still goes to their own source —
    // where the store refuses the collision, as it should.
    const sources = this.engine.managers.sources;
    const held = await this.provider.read(this.who(ctx), type, id);
    const target = held && held.sourceId !== '' && (await sources.isManual(ctx, held.sourceId)) ? held.sourceId : `source-${(await sources.manualSource(ctx)).id}`;
    // What the patient writes is PGHD, and says so wherever the record travels (yourphr#806).
    const writer = this.writer(ctx, target);
    const tagged = withPghdTag(resource as never) as Resource;
    const outcome = writer.upsertPatientEdit ? await writer.upsertPatientEdit(tagged) : await writer.upsert(tagged);
    return { id, outcome: outcome === 'stale' ? 'unchanged' : outcome };
  }

  /**
   * Save a record a CONNECTED DEVICE sent (yourphr#806, #314) — into that device's own source,
   * never the patient's `manual` one, so its provenance says which device it came from.
   *
   * `sourceId` must be one of the caller's device sources; anything else is refused, including
   * their manual source and a synced provider's. Upsert by the resource's own id, like
   * savePatientRecord: a re-sent daily summary replaces that day's. A record another source holds
   * under the same id is refused by the store's collision rule, never overwritten.
   */
  /**
   * Drop a daily rollup so a later upload can write that same id into the source that now owns
   * the day (yourphr#314). Only a `pghd-` Observation already held by one of the caller's device
   * sources can move. A clinical record is left where it is.
   */
  async releaseDeviceRollup(ctx: ApiContext, sourceId: string, id: string): Promise<void> {
    ctx.requireAuthenticated();
    if (!id.startsWith('pghd-')) throw new ApiError(403, 'only a device rollup can move between device sources');
    if (!(await this.engine.managers.sources.isDevice(ctx, sourceId))) throw new ApiError(403, 'records from a connected device go only into that device\'s own source');
    const stored = await this.provider.read(this.who(ctx), 'Observation', id);
    if (!stored || stored.sourceId !== sourceId) return;
    await this.provider.removeRecord(this.who(ctx), 'Observation', id);
  }

  async saveDeviceRecord(ctx: ApiContext, sourceId: string, resource: Resource): Promise<{ id: string; outcome: 'created' | 'updated' | 'unchanged' }> {
    ctx.requireAuthenticated();
    if (!(await this.engine.managers.sources.isDevice(ctx, sourceId))) throw new ApiError(403, 'records from a connected device go only into that device\'s own source');
    if (!resource || typeof resource !== 'object') throw new ApiError(400, 'a resource is required');
    const type = (resource as { resourceType?: unknown }).resourceType;
    if (typeof type !== 'string' || type === '') throw new ApiError(400, 'the resource needs a resourceType');
    const id = (resource as { id?: unknown }).id;
    if (typeof id !== 'string' || id.trim() === '') throw new ApiError(400, 'the resource needs an id');
    const outcome = await this.writer(ctx, sourceId).upsert(await this.asDeviceReading(ctx, sourceId, resource));
    return { id, outcome: outcome === 'stale' ? 'unchanged' : outcome };
  }

  /**
   * The PGHD shape every device-written record carries (yourphr#806, Jim 2026-09-30), applied here
   * rather than trusted from the caller: the PGHD tag always; and on an Observation, `performer` →
   * the patient and `device` → the device, when the sender did not already say. The device is a
   * `Device` in the device's own source with `patient` set — R4's way of saying "this person's own
   * device". An app that names the hardware keeps its own `device`; otherwise it is the app's.
   */
  private async asDeviceReading(ctx: ApiContext, sourceId: string, resource: Resource): Promise<Resource> {
    const tagged = withPghdTag(resource as never) as Resource & { performer?: unknown[]; device?: unknown };
    if (tagged.resourceType !== 'Observation') return tagged;
    const self = await this.selfPatient(ctx);
    const deviceId = `yourphr-${sourceId}`;
    if (!(await this.provider.read(this.who(ctx), 'Device', deviceId))) {
      await this.writer(ctx, sourceId).upsert(withPghdTag({
        resourceType: 'Device',
        id: deviceId,
        status: 'active',
        deviceName: [{ name: await this.engine.managers.sources.displayOf(sourceId), type: 'user-friendly-name' }],
        patient: { reference: self.reference },
      } as never) as Resource);
    }
    return {
      ...tagged,
      ...(tagged.performer?.length ? {} : { performer: [{ reference: self.reference }] }),
      ...(tagged.device ? {} : { device: { reference: `Device/${deviceId}` } }),
    } as Resource;
  }

  /**
   * The records that REFER to one resource — what the practitioner-history page calls "history"
   * (yourphr#683): the encounters that name this practitioner.
   *
   * Reads the same edge the medical-history graph walks, so the two agree by construction rather
   * than by two implementations of "related".
   */
  async referencing(ctx: ApiContext, resourceType: string, id: string, onlyType?: string): Promise<RecentItem[]> {
    const userId = this.who(ctx);
    const out: RecentItem[] = [];
    for (const ref of await this.provider.referencedBy(userId, `${resourceType}/${id}`)) {
      if (onlyType && ref.resourceType !== onlyType) continue;
      const stored = await this.provider.read(userId, ref.resourceType, ref.id);
      if (!stored) continue;
      const shaped = toResourceFhir(stored.resource, stored.sourceId);
      const date = String(shaped['sort_date'] ?? '').slice(0, 10);
      out.push({ source_id: stored.sourceId, source_resource_type: stored.resourceType, source_resource_id: stored.id, title: String(shaped['sort_title'] ?? '') || stored.resourceType, ...(date ? { date } : {}) });
    }
    return out.sort((a, b) => String(b.date ?? '').localeCompare(String(a.date ?? '')));
  }

  /**
   * Every record of one type a source holds, whole — for the sync's own use (yourphr#776), which
   * reads the attachments off the DocumentReferences it stored. Not an API read: nothing here is
   * shaped for a page, and the caller is the sync of the owner's own source.
   */
  async heldBySource(ctx: ApiContext, sourceId: string, resourceType: string): Promise<Resource[]> {
    return (await this.provider.list(this.who(ctx), { resourceType, sourceId })).map((r) => r.resource);
  }

  async exists(ctx: ApiContext, resourceType: string, id: string): Promise<boolean> {
    return (await this.provider.read(this.who(ctx), resourceType, id)) !== undefined;
  }

  // --- the base contract ---

  async integrityOk(): Promise<boolean> {
    return this.provider.integrityOk();
  }

  /**
   * Offline compaction of the records store (yourphr#781) — the `compact` command's door. No request
   * context, on purpose, as with `reset-password`: it is never reachable from a route, and the
   * authority to run it is being able to run a process against the data directory.
   */
  async compact(options: { dryRun?: boolean; vacuum?: boolean } = {}): Promise<CompactReport> {
    return this.provider.compact(options);
  }

  /**
   * Is the search index built by this build's derivation (yourphr#713)? For the boot log and the
   * `reindex` command — no request context, like `compact`. Admins ask through searchIndex(ctx).
   */
  searchIndexStatus(): SearchIndexStatus {
    return this.provider.searchIndex();
  }

  /**
   * At boot (yourphr#854): an out-of-date index is a notice on the admin home with a link to where it
   * is rebuilt — not only a row two clicks deep. Keyed, so restarts replace it rather than stack
   * copies; a current index resolves any left standing.
   */
  async noticeIfSearchIndexStale(): Promise<void> {
    if (!this.engine.has('notifications') || !this.engine.has('users')) return;
    const notifications = this.engine.managers.notifications;
    if (!this.provider.searchIndex().stale) {
      await notifications.resolve(STALE_INDEX_NOTICE);
      return;
    }
    const admins = await this.engine.managers.users.holders(ApiContext.system('search index notice: who holds admin', 'records', this.engine), 'admin');
    await notifications.createNotification({
      key: STALE_INDEX_NOTICE, type: 'system', level: 'warning', targetUsers: admins, link: '/admin/database',
      title: 'Search index out of date — rebuild needed',
      message: 'This version finds records by more of what they say. Records stored before the upgrade are not found that way until the index is rebuilt. Rebuilding takes about a minute per 20,000 records, and members see a maintenance page meanwhile.',
    });
  }

  /** The admin's view: the index's version and the rebuild in progress or last finished. */
  searchIndex(ctx: ApiContext): SearchIndexStatus & { rebuild: SearchIndexRebuild } {
    ctx.require('admin-read');
    const run = this.engine.has('backgroundJobs') ? this.engine.managers.backgroundJobs.latestRun(SEARCH_INDEX_REBUILD_JOB) : undefined;
    const rebuild: SearchIndexRebuild = !run ? { state: 'idle' } : {
      state: run.status === 'completed' ? 'done' : run.status === 'failed' ? 'failed' : 'running',
      by: run.requestedBy,
      startedAt: run.startedAt.toISOString(),
      ...(run.completedAt ? { finishedAt: run.completedAt.toISOString() } : {}),
      ...(run.progress ? { progress: run.progress } : {}),
      ...(run.result?.summary ? { summary: run.result.summary } : {}),
      ...(run.result?.error ? { error: run.result.error } : {}),
    };
    return { ...this.provider.searchIndex(), rebuild };
  }

  /**
   * Rebuild every account's search index from stored content (yourphr#713), as a background job.
   * Wrapped in maintenance mode (Jim's decision on #713, option A): turned on for the rebuild so no
   * member reads a half-built index, and back off afterwards — unless it was already on, in which
   * case the operator turned it on and it stays on. 409 while one is running.
   */
  startSearchIndexRebuild(ctx: ApiContext): SearchIndexRebuild {
    ctx.require('admin-system');
    if (!this.engine.has('backgroundJobs')) throw new ApiError(500, 'background jobs are not available on this instance');
    if (!this.engine.has('settings')) throw new ApiError(500, 'maintenance mode is not available on this instance (no settings manager)');
    if (this.searchIndex(ctx).rebuild.state === 'running') throw new ApiError(409, 'a search index rebuild is already running');
    this.engine.managers.backgroundJobs.enqueue(SEARCH_INDEX_REBUILD_JOB, ctx);
    return this.searchIndex(ctx).rebuild;
  }

  private async rebuildUnderMaintenance(progress: (message: string) => void, ctx: ApiContext): Promise<{ success: boolean; summary?: string; error?: string }> {
    const settings = this.engine.managers.settings;
    const wasOn = this.engine.managers.configuration.getBool(MAINTENANCE_ENABLED_KEY);
    try {
      if (!wasOn) settings.configSet(ctx, MAINTENANCE_ENABLED_KEY, true);
      const done = await this.provider.rebuildSearchIndex({
        onProgress: (accountsDone, accounts) => progress(`account ${Math.min(accountsDone + 1, accounts)} of ${accounts}`),
      });
      if (this.engine.has('notifications')) await this.engine.managers.notifications.resolve(STALE_INDEX_NOTICE);
      return { success: true, summary: `Rebuilt ${done.records.toLocaleString('en-US')} records across ${done.accounts} account(s).` };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    } finally {
      if (!wasOn) {
        try {
          settings.configSet(ctx, MAINTENANCE_ENABLED_KEY, false);
        } catch (err) {
          this.log(`maintenance mode could not be turned back off after the rebuild: ${(err as Error).message}`);
        }
      }
    }
  }

  /** The admin's view of the last integrity check (yourphr#856). */
  integrityStatus(ctx: ApiContext): IntegrityStatus {
    ctx.require('admin-read');
    const run = this.engine.has('backgroundJobs') ? this.engine.managers.backgroundJobs.latestRun(INTEGRITY_CHECK_JOB) : undefined;
    const running = run?.status === 'running' || run?.status === 'pending';
    return this.integrity ? { ...this.integrity, running } : { ok: null, detail: '', running };
  }

  /**
   * Start an integrity check of the records store (yourphr#856): the scheduler's call (at boot,
   * then daily) and an admin's. Returns at once; one runs at a time.
   */
  startIntegrityCheck(ctx: ApiContext): void {
    if (ctx.system === '') ctx.require('admin-system');
    if (!this.engine.has('backgroundJobs')) return;
    this.engine.managers.backgroundJobs.enqueue(INTEGRITY_CHECK_JOB, ctx);
  }

  /** When the last check finished, or undefined — what the scheduler reads to decide whether one is due. */
  lastIntegrityCheckAt(): Date | undefined {
    return this.integrity ? new Date(this.integrity.checkedAt) : undefined;
  }

  private async runIntegrityCheck(): Promise<{ success: boolean; summary?: string; error?: string }> {
    const result = await this.provider.checkIntegrity();
    this.integrity = { ...result, checkedAt: new Date().toISOString() };
    return result.ok
      ? { success: true, summary: 'The records database passed its integrity check.' }
      : { success: false, error: `The records database FAILED its integrity check: ${result.detail}. Restore from a backup taken before this date, and keep this one.` };
  }

  /** The `reindex` command's door (yourphr#713): no request context, like `compact` — the authority is running a process against the data directory. */
  async rebuildSearchIndexOffline(options: { userId?: string; onProgress?: (accountsDone: number, accounts: number) => void } = {}): Promise<{ accounts: number; records: number }> {
    return this.provider.rebuildSearchIndex(options);
  }

  /** The admin's Database card: where the PHI store lives and its size. */
  storage(ctx: ApiContext): { location: string; sizeBytes: number } {
    ctx.require('admin-read');
    return this.provider.storage();
  }

  async backup(options: { destination: string; key: string; maxBackups?: number; now?: Date; alsoExport?: unknown[]; payloads?: BackupData[] }): Promise<BackupData & { file: string; sizeBytes: number; pruned: string[] }> {
    const result = await this.provider.backup(options);
    return { manager: this.name, takenAt: (options.now ?? new Date()).toISOString(), files: [result.file], ...result };
  }

  /** The base contract (yourphr#615): the backup named in `data.files` is staged under this store's key and applied at the next start — a live file is never overwritten. */
  async restore(data: BackupData, options: { key: string }): Promise<void> {
    const file = data.files?.[0];
    if (!file) throw new ApiError(400, 'a records restore needs the backup file to stage');
    await this.provider.stageRestore(file, options.key);
  }

  /** Other managers' payloads carried in a backup file (yourphr#631) — the PHI store wrote them, so it reads them. */
  async readPayloads(file: string, options: { key: string }): Promise<Record<string, BackupData>> {
    return this.provider.readPayloads(file, options.key);
  }
}
