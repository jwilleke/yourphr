/**
 * PhrManager — the one door to health records (operator decision 2026-10-15:
 * "access to records goes through one door, and core decides").
 *
 * Routes, page plugins, jobs, importers and exports call PhrManager; nothing
 * else in phr touches phr.db (PhrRecordStore is the only code with SQL).
 * PhrManager decides nothing itself: every call goes through `access()`,
 * which
 *   1. asks core's decision point (the PDP) about the action,
 *   2. checks the owner — the user the records are about — against the
 *      caller (interim rule, replaced by core's owner rule in ngdpbase#1823),
 *   3. refuses or allows, and records an audit event either way, carrying
 *      the owner (the user's access view is built from these), and only then
 *   4. hands the work a store handle bound to that owner.
 *
 * The owner is never taken from the request body or URL as authority: a call
 * names whose records it wants, and the door checks that name; the store
 * handle then only ever touches that owner's rows. Under a proxy grant core
 * makes the subject the user represented, so "owner = subject" lets Jim
 * act for Mom within her grant, and the audit names Jim as the actor.
 */
import type { ActorContext, AddonHost, AuditEvent, Decision, PermissionSubject } from '@jwilleke/ngdpbase-types';
import { createHash } from 'node:crypto';
import { PhrRecordStore, StoreError, type OwnerHandle, type StoredRecord } from './PhrRecordStore.js';
import type { PhrFileData } from '../importers/shims.js';
import { localId, localiseRecords } from './localIds.js';
import { isStoreUnavailable } from '../importers/wearable/samples.js';
import { prepareWearables, writeWearables, WEARABLE_SOURCE, type WearableBatch } from './wearables.js';
import { uploadedSha256, vaultFileIds } from './vaultRefs.js';
import type { SearchFilter } from './fhirIndex.js';
import { NOTE_MAX_CHARS, NOTE_SOURCE, buildNote, isPatientNote, noteAbout, type NoteTarget } from './notes.js';
import { NOT_RECORD_KINDS, kindName, recordDate, recordName, recordValue, shownAsRecord } from '../display.js';
import { BUILT_SECTIONS, type SectionId } from '../sections.js';

/** What importing one file did, in counts. Never record content. */
export interface FileImportReport {
  created: number;
  updated: number;
  unchanged: number;
  /** Records without an id, or Bundle entries without a resource. */
  skipped: number;
  /** Records the store refused as conflicting with what it holds. */
  conflicts: number;
  /** Documents the user deleted, which an import leaves deleted. */
  deleted?: number;
}

/** The part of core's AttachmentManager that deletes documents' vault files. */
export interface DocumentVault {
  ownStoreFingerprints(ctx: ActorContext, store: string): Promise<Map<string, string> | null>;
  getPrivateStoreAttachments(ctx: ActorContext): Promise<Array<{ identifier: string; store?: unknown; mentions?: unknown }>>;
  deleteAttachment(id: string, ctx: ActorContext): Promise<boolean>;
}

export interface DocumentDeletion {
  deletedFiles: number;
  /** Files kept because another health record or a vault page still uses them. */
  keptFiles: number;
}

export interface WearableImportReport extends FileImportReport {
  /** Raw readings, each its own original. */
  samples: { created: number; updated: number; unchanged: number; skipped: number };
  /** Readings that were not valid, by position; never their content. */
  errors: WearableBatch['errors'];
}

/**
 * The caller (only what the door uses): core's ApiContext for a request, or
 * the context an import run carries, a user's or a background job's.
 */
export interface PhrCaller {
  readonly subject: ActorContext | null;
  readonly ipAddress: string | undefined;
  /** Core's refusal: 401 or 403 (and a step-up prompt, if one is ever configured). Always throws. */
  enforceDeny(permission: string, decision: Decision): Promise<never>;
}

/** The actions phr declares as permissions (config/default-config.json), each with its audit event. */
export type PhrAction = 'phr-read' | 'phr-write' | 'phr-delete';

export type Decide = (subject: ActorContext | null, request: { action: string }) => Promise<Decision>;
export type RecordAudit = (event: AuditEvent) => Promise<unknown>;

export interface PhrManagerDeps {
  store: PhrRecordStore;
  /** Core's PolicyDecisionPoint.decide. */
  decide: Decide;
  /** core's recordAuditEvent, bound to the audit sink. */
  recordAudit: RecordAudit;
  host: Pick<AddonHost, 'addonAuditEventName' | 'actorOf'>;
  /**
   * Has the user this caller acts as turned health records on, and accepted
   * phr's current terms and privacy policy? Null when they have; otherwise the
   * reason. The door refuses every read and write until they have.
   */
  optedIn: (caller: PhrCaller) => Promise<string | null>;
  /**
   * The identity @id (a `urn:uuid`) of the user this context acts as: core's
   * IdentityManager.getByUserIdentifier(ctx, actorOf(ctx).user). Under a
   * proxy grant that is the represented user. phr keys every record by it,
   * never by username (ngdpbase identity model). Null when there is none.
   */
  identityOf: (ctx: ActorContext) => Promise<string | null>;
  /**
   * The username of the user an owner @id names (the identity record's
   * `identifier`), for the audit's `metadata.owner`: core's per-user audit
   * view matches that field against the username until identity model step 6
   * (ngdpbase#2041) moves audit to @id. Null when the @id names no account.
   */
  usernameOf: (ownerId: string) => Promise<string | null>;
  /** Core's AttachmentManager, for deleting a document's own vault files. */
  vault?: () => DocumentVault | null;
}

/** One dashboard section as drawn: its count and its first rows. */
export interface DashboardSection { id: SectionId; count: number; rows: StoredRecord[] }

/** Everything the health dashboard draws, from one door call (yourphr#1095). */
export interface Dashboard {
  sections: DashboardSection[];
  /** Records placed in a section (the section counts added up). */
  placedTotal: number;
  /** Records of every kind shown as a record (countsByType, notes and Provenance left out). */
  recordTotal: number;
  recent: StoredRecord[];
  /** Search results, when the page asked for a search. */
  found?: StoredRecord[];
  /** The user's DocumentReference records, when the page asked for a search (yourphr#1186). */
  documents?: StoredRecord[];
  /** The user's own notes, by the record each is about ("Type/id"). */
  notes: Map<string, StoredRecord[]>;
}

/** One section, a page of it at a time. */
export interface DashboardSectionPage {
  id: SectionId; count: number; rows: StoredRecord[]; page: number; pageSize: number; notes: Map<string, StoredRecord[]>;
  /** With `all`: every row of the section is in `rows` (count <= SECTION_ALL_LIMIT), so a page can sort and filter them. */
  loadedAll?: boolean;
}

/** The composable widgets, each audited as `dashboard:<view>` (yourphr#1173). */
export type WidgetView = 'glance' | 'newest' | 'section' | 'visit-summary' | 'body-map';

/** What a widget asks for in its one door call. */
export interface WidgetWant {
  sections?: readonly SectionId[];
  /** Record kinds read whole (newest first), e.g. 'Condition', 'Procedure', 'ImagingStudy'. */
  kinds?: readonly string[];
  /** How many of the newest records (1 to 50). */
  recent?: number;
  notes?: boolean;
}

/** A section read whole for a widget. `loadedAll` is false only past SECTION_ALL_LIMIT rows. */
export interface WidgetSection { id: SectionId; count: number; rows: StoredRecord[]; loadedAll: boolean }

export interface WidgetData {
  sections: WidgetSection[];
  kinds: Map<string, StoredRecord[]>;
  recent: StoredRecord[];
  /** Records of every kind shown as a record. */
  recordTotal: number;
  notes: Map<string, StoredRecord[]>;
}

/** One record for its detail view: the record, its Provenance, and the user's notes on it. */
export interface RecordView { record: StoredRecord | undefined; provenance: StoredRecord[]; notes: StoredRecord[] }

/** A user's notes, grouped by the record each is about. */
function notesByRecord(h: OwnerHandle): Map<string, StoredRecord[]> {
  const byRecord = new Map<string, StoredRecord[]>();
  for (const n of h.list('Communication', 1000)) {
    if (!isPatientNote(n.resource)) continue;
    const about = noteAbout(n.resource);
    if (!about) continue;
    byRecord.set(about, [...(byRecord.get(about) ?? []), n]);
  }
  return byRecord;
}

export const SECTION_PAGE_SIZE = 50;
/** The most rows one `section(..., { all: true })` call reads: a household's list, not a warehouse. */
export const SECTION_ALL_LIMIT = 2000;

/** What a call is about: whose records (an identity @id), and which (a kind, and for one record its id). */
interface Target { owner: string; resourceType: string; id?: string }
/** A call's target before the door resolves it: no owner means the caller's own record. */
type Asked = Omit<Target, 'owner'> & { owner?: string };

// policyIds is empty: no core policy decided these refusals, phr's own door rule did.
const refusedOwner: Decision = { permit: false, applicable: true, reason: 'not-the-owner', policyIds: [] };

export class PhrManager {
  constructor(private readonly deps: PhrManagerDeps) {}

  /** Imports and document deletions take turns, so a file is never deleted while an import links to it. */
  private fileQueue: Promise<void> = Promise.resolve();
  private async serialized<T>(work: () => Promise<T>): Promise<T> {
    const before = this.fileQueue;
    let release!: () => void;
    this.fileQueue = new Promise<void>((resolve) => { release = resolve; });
    await before;
    try { return await work(); } finally { release(); }
  }

  /** Explicit restores waiting between the restore request and the import engine's receive (owner + document id). */
  private readonly restoring = new Map<string, (() => boolean) | undefined>();

  /** Let a later restore try again when the queued import ended without reaching phr. */
  async watchRestore(caller: PhrCaller, id: string, finished: () => boolean): Promise<void> {
    const key = await this.restoreKey(caller, id);
    if (this.restoring.has(key)) this.restoring.set(key, finished);
  }

  private async restoreKey(caller: PhrCaller, id: string): Promise<string> {
    return [await this.me(caller), id].join(' ');
  }

  /** The caller's own deleted document; 404 for anything else. */
  async deletedDocument(caller: PhrCaller, id: string): Promise<StoredRecord> {
    return this.access(caller, 'phr-write', { resourceType: 'DocumentReference', id }, (h) => {
      const r = h.readIncludingDeleted('DocumentReference', id);
      if (!r?.deleted) throw new StoreError(404, 'that deleted document was not found');
      return r;
    });
  }

  async beginRestore(caller: PhrCaller, id: string): Promise<void> {
    await this.deletedDocument(caller, id);
    const key = await this.restoreKey(caller, id);
    if (this.restoring.get(key)?.()) this.restoring.delete(key);
    if (this.restoring.has(key)) throw new StoreError(409, 'this document is already being restored');
    this.restoring.set(key, undefined);
  }

  async endRestore(caller: PhrCaller, id: string): Promise<void> {
    this.restoring.delete(await this.restoreKey(caller, id));
  }

  async deletedDocuments(caller: PhrCaller): Promise<StoredRecord[]> {
    return this.access(caller, 'phr-read', { resourceType: 'DocumentReference' }, (h) => h.deletedDocuments());
  }

  /** Restore a deleted document that links to no vault file. Uploaded files are restored through the import engine. */
  async restoreUnlinkedDocument(caller: PhrCaller, id: string): Promise<void> {
    await this.serialized(() => this.access(caller, 'phr-write', { resourceType: 'DocumentReference', id }, (h) => {
      const r = h.readIncludingDeleted('DocumentReference', id);
      if (!r?.deleted) throw new StoreError(404, 'that deleted document was not found');
      if (vaultFileIds(r.resource).size > 0 || uploadedSha256(r.resource)) {
        throw new StoreError(409, 'restore this document by uploading its original file');
      }
      h.undelete('DocumentReference', id);
    }));
  }

  /**
   * Core's protection check (ngdpbase#2838): which of these files the owner's
   * current health records still name. Not gated on the user's health-records
   * switch: turning it off hides records, it does not make their files unused.
   * Returns ids only.
   */
  heldVaultFiles(owners: readonly string[], ids: readonly string[]): string[] {
    const held = new Set<string>();
    for (const owner of new Set(owners)) {
      if (!owner) continue;
      for (const id of this.deps.store.forOwner(owner).referencedVaultFiles(ids)) held.add(id);
    }
    return ids.filter((id) => held.has(id));
  }


  /** The user this caller acts as: themselves, or the user a proxy grant represents. */
  private subjectName(caller: PhrCaller): string | null {
    const subject = caller.subject;
    if (!subject) return null;
    const name = subject.username;
    if (typeof name !== 'string' || name === '') return null;
    // A request's subject says whether it signed in. A job's context names the
    // user it runs for and is never anonymous; core's PDP has already decided it.
    return !('isAuthenticated' in subject) || subject.isAuthenticated === true ? name : null;
  }

  /** The identity @id of the user this caller acts as, or null for no signed-in user. */
  private async me(caller: PhrCaller): Promise<string | null> {
    if (this.subjectName(caller) === null || !caller.subject) return null;
    return this.deps.identityOf(caller.subject);
  }

  /**
   * The door. Every public method goes through here, and nothing reaches the
   * store any other way.
   */
  private async access<T>(caller: PhrCaller, action: PhrAction, asked: Asked, work: (h: OwnerHandle) => T): Promise<T> {
    const me = await this.me(caller);
    const target: Target = { ...asked, owner: asked.owner ?? me ?? '' };
    const decision = await this.deps.decide(caller.subject, { action });
    if (!decision.permit) {
      await this.audit(caller, action, target, 'deny', decision.reason);
      return caller.enforceDeny(action, decision);
    }
    // Interim owner rule (until core decides it, ngdpbase#1823): only the owner,
    // or someone core has made the owner's subject (a proxy), may touch the
    // records. Owners are identity @ids, compared as such.
    if (target.owner === '' || me === null || target.owner !== me) {
      await this.audit(caller, action, target, 'deny', refusedOwner.reason);
      return caller.enforceDeny(action, refusedOwner);
    }
    // Nothing of a user's health record is reachable until they have opted in.
    const notYet = await this.deps.optedIn(caller);
    if (notYet !== null) {
      const refusal: Decision = { permit: false, applicable: true, reason: 'not-opted-in', policyIds: [] };
      await this.audit(caller, action, target, 'deny', refusal.reason);
      return caller.enforceDeny(action, refusal);
    }
    await this.audit(caller, action, target, 'allow');
    return work(this.deps.store.forOwner(target.owner));
  }

  private async audit(caller: PhrCaller, action: PhrAction, target: Target, result: 'allow' | 'deny', reason?: string): Promise<void> {
    const who = caller.subject
      ? this.deps.host.actorOf(caller.subject)
      : { user: 'unknown', ipAddress: caller.ipAddress, metadata: { actorMissing: true } };
    const { metadata, ...fields } = who as { user: string; actor?: string; ipAddress?: string; metadata?: Record<string, unknown> };
    const owner = target.owner ? await this.deps.usernameOf(target.owner) : null;
    const event: AuditEvent = {
      eventType: this.deps.host.addonAuditEventName(action),
      action,
      result,
      severity: result === 'deny' ? 'medium' : 'low',
      resourceType: `phr-record:${target.resourceType}`,
      resource: target.id ? `${target.resourceType}/${target.id}` : target.resourceType,
      ...(reason ? { reason } : {}),
      ...fields,
      // Never record content: the owner, the kind and the id only. The owner is
      // the username of the stored owner (@id), never taken from the request:
      // core's "entries about me" view matches it (ngdpbase#2041 moves it to @id).
      ipAddress: fields.ipAddress,
      metadata: { ...(metadata ?? {}), ...(owner ? { owner } : {}) }
    };
    await this.deps.recordAudit(event);
  }

  /** One record. Undefined when it doesn't exist (or was removed). */
  async read(caller: PhrCaller, resourceType: string, id: string, owner?: string): Promise<StoredRecord | undefined> {
    const target = { owner, resourceType, id };
    return this.access(caller, 'phr-read', target, (h) => h.read(resourceType, id));
  }

  /** One kind of a user's records, newest first. A refusal is a refusal, never an empty list. */
  async list(caller: PhrCaller, resourceType: string, owner?: string): Promise<StoredRecord[]> {
    const target = { owner, resourceType };
    return this.access(caller, 'phr-read', target, (h) => h.list(resourceType));
  }

  async history(caller: PhrCaller, resourceType: string, id: string, owner?: string): Promise<StoredRecord[]> {
    const target = { owner, resourceType, id };
    return this.access(caller, 'phr-read', target, (h) => h.history(resourceType, id));
  }

  /**
   * A user's Observations for the trends page (yourphr#940), newest first:
   * one door call and one audit event, at most `max` (TRENDS_LIMIT) records.
   * `truncated` says there were more.
   */
  async observations(caller: PhrCaller, max = 2000, owner?: string): Promise<{ records: StoredRecord[]; truncated: boolean }> {
    const target = { owner, resourceType: 'trends:Observation' };
    const limit = Math.min(Math.max(Math.floor(max) || 1, 1), 2000);
    return this.access(caller, 'phr-read', target, (h) => {
      const rows = h.list('Observation', limit + 1);
      return { records: rows.slice(0, limit), truncated: rows.length > limit };
    });
  }

  /** One kind of a user's records matching every filter (FHIR search parameters), newest first. */
  async search(caller: PhrCaller, resourceType: string, filters: readonly SearchFilter[], page?: { count?: number; offset?: number }, owner?: string): Promise<{ total: number; records: StoredRecord[] }> {
    const target = { owner, resourceType };
    return this.access(caller, 'phr-read', target, (h) => h.search(resourceType, filters, page));
  }

  /** A user's records whose words match, any kind. */
  async findText(caller: PhrCaller, query: string, limit?: number, owner?: string): Promise<StoredRecord[]> {
    const target = { owner, resourceType: 'text-search' };
    return this.access(caller, 'phr-read', target, (h) => h.findText(query, limit));
  }

  /** What a user holds, at a glance: counts by kind and the newest records. One door call. */
  async overview(caller: PhrCaller, recentLimit = 10, owner?: string): Promise<{ counts: { resourceType: string; count: number }[]; recent: StoredRecord[] }> {
    const target = { owner, resourceType: 'overview' };
    return this.access(caller, 'phr-read', target, (h) => ({ counts: h.countsByType(), recent: h.recent(recentLimit, NOT_RECORD_KINDS) }));
  }

  /**
   * A user's note about one of their records, stored as its own record
   * (a patient-entered Communication). Refused if the record isn't theirs or
   * doesn't exist; the note's text is never audited.
   */
  async addNote(caller: PhrCaller, about: NoteTarget, text: string, owner?: string): Promise<StoredRecord> {
    const words = text.trim();
    if (words === '') throw new StoreError(400, 'a note needs some words');
    if (words.length > NOTE_MAX_CHARS) throw new StoreError(400, `a note is at most ${NOTE_MAX_CHARS} characters`);
    const target = { owner, resourceType: 'Communication' };
    const viaProxy = (caller.subject as { viaProxy?: { actor?: string } } | null)?.viaProxy?.actor;
    return this.access(caller, 'phr-write', target, (h) => {
      if (!h.read(about.resourceType, about.id)) throw new StoreError(404, 'that record was not found');
      // The note names users by their sign-in names, a label for users to read; the record is keyed by @id.
      const named = caller.subject?.username ?? '';
      const author = viaProxy ? { username: viaProxy, actingFor: named } : { username: named };
      return h.put(buildNote(about, words, author), NOTE_SOURCE);
    });
  }

  /** A user's notes, grouped by the record each is about ("Type/id"), newest first. */
  async notes(caller: PhrCaller, owner?: string): Promise<Map<string, StoredRecord[]>> {
    const target = { owner, resourceType: 'Communication' };
    return this.access(caller, 'phr-read', target, (h) => notesByRecord(h));
  }

  /**
   * The health dashboard (yourphr#1095): each built section's count and first
   * rows, the newest records, the user's notes, and search results when asked.
   * One door call and one audit event per page view; the audit carries no
   * search words and no content.
   */
  async dashboard(caller: PhrCaller, opts: { perSection?: number; recent?: number; query?: string } = {}, owner?: string): Promise<Dashboard> {
    const target = { owner, resourceType: 'dashboard' };
    const perSection = Math.min(Math.max(opts.perSection ?? 5, 1), 50);
    return this.access(caller, 'phr-read', target, (h) => {
      const counts = new Map(h.countsBySection().map((c) => [c.section, c.count]));
      const sections = BUILT_SECTIONS.map((s) => {
        const count = counts.get(s.id) ?? 0;
        return { id: s.id, count, rows: count > 0 ? h.sectionRows(s.id, perSection, 0) : [] };
      });
      const placedTotal = [...counts.values()].reduce((n, c) => n + c, 0);
      const recordTotal = h.countsByType().filter((c) => shownAsRecord(c.resourceType)).reduce((n, c) => n + c.count, 0);
      const query = (opts.query ?? '').trim();
      const found = query ? h.findText(query, 25).filter((r) => shownAsRecord(r.resourceType)) : undefined;
      // The user's kept documents, so a search can also look inside kept PDFs (yourphr#1186), in this same door call.
      const documents = query ? h.list('DocumentReference') : undefined;
      return {
        sections, placedTotal, recordTotal,
        recent: h.recent(opts.recent ?? 10, NOT_RECORD_KINDS),
        ...(found ? { found } : {}),
        ...(documents ? { documents } : {}),
        notes: notesByRecord(h)
      };
    });
  }

  /**
   * One dashboard section, a page at a time (page 1 first). Audited as `dashboard:<section>`.
   * With `all`, one call reads up to `max` (SECTION_ALL_LIMIT) rows at once, so the page can sort and
   * filter the whole section and still make one audit event; `loadedAll` says whether it fit.
   */
  async section(caller: PhrCaller, id: SectionId, page = 1, owner?: string, opts: { all?: boolean; max?: number } = {}): Promise<DashboardSectionPage> {
    const target = { owner, resourceType: `dashboard:${id}` };
    const p = Math.min(Math.max(Math.floor(page) || 1, 1), 10000);
    return this.access(caller, 'phr-read', target, (h) => {
      const count = h.countsBySection().find((c) => c.section === id)?.count ?? 0;
      if (opts.all) {
        const max = Math.min(Math.max(Math.floor(opts.max ?? SECTION_ALL_LIMIT) || 1, 1), SECTION_ALL_LIMIT);
        if (count <= max) {
          return { id, count, rows: count > 0 ? h.sectionRows(id, max, 0) : [], page: 1, pageSize: SECTION_PAGE_SIZE, notes: notesByRecord(h), loadedAll: true };
        }
      }
      const rows = count > 0 ? h.sectionRows(id, SECTION_PAGE_SIZE, (p - 1) * SECTION_PAGE_SIZE) : [];
      return { id, count, rows, page: p, pageSize: SECTION_PAGE_SIZE, notes: notesByRecord(h), ...(opts.all ? { loadedAll: false } : {}) };
    });
  }

  /**
   * What one composable widget draws (yourphr#1173 steps 3 and 4): whole
   * sections (up to SECTION_ALL_LIMIT rows each, current first), whole kinds
   * (up to the same limit, newest first), the newest records, and the user's
   * notes when asked. One door call and one audit event per render, audited
   * as `dashboard:<view>`; never content.
   */
  async widget(caller: PhrCaller, view: WidgetView, want: WidgetWant = {}, owner?: string): Promise<WidgetData> {
    const target = { owner, resourceType: `dashboard:${view}` };
    return this.access(caller, 'phr-read', target, (h) => {
      const counts = new Map(h.countsBySection().map((c) => [c.section, c.count]));
      const sections = (want.sections ?? []).map((id) => {
        const count = counts.get(id) ?? 0;
        return { id, count, rows: count > 0 ? h.sectionRows(id, SECTION_ALL_LIMIT, 0) : [], loadedAll: count <= SECTION_ALL_LIMIT };
      });
      const kinds = new Map((want.kinds ?? []).map((k) => [k, h.list(k, SECTION_ALL_LIMIT)] as const));
      const recordTotal = h.countsByType().filter((c) => shownAsRecord(c.resourceType)).reduce((n, c) => n + c.count, 0);
      const recent = want.recent ? h.recent(Math.min(Math.max(Math.floor(want.recent), 1), 50), NOT_RECORD_KINDS) : [];
      return { sections, kinds, recent, recordTotal, notes: want.notes ? notesByRecord(h) : new Map<string, StoredRecord[]>() };
    });
  }

  /**
   * One record for its detail view: the record as stored, the Provenance
   * phr keeps for it (where it came from, yourphr#784), and the user's notes
   * on it. Audited per record, as read is.
   */
  async recordView(caller: PhrCaller, resourceType: string, id: string, owner?: string): Promise<RecordView> {
    const target = { owner, resourceType, id };
    return this.access(caller, 'phr-read', target, (h) => {
      const record = h.read(resourceType, id);
      if (!record) return { record: undefined, provenance: [], notes: [] };
      const ref = `${resourceType}/${id}`;
      const provenance = h.search('Provenance', [{ code: 'target', operator: 'eq', value: ref }], { count: 20 }).records;
      return { record, provenance, notes: notesByRecord(h).get(ref) ?? [] };
    });
  }

  /**
   * The choices for the "Which record?" dropdown of phr's note form, for this
   * viewer only (core's forms add-on calls this with the viewer, and again on
   * submit, refusing any value it didn't offer). Value "Type/id", label in
   * plain words. A viewer who may not read records gets no choices.
   */
  async toFormOptions(_args: Record<string, string>, viewer: unknown): Promise<{ value: string; label: string }[]> {
    const who = viewer as (PermissionSubject & { ipAddress?: string }) | null | undefined;
    if (!who || who.isAuthenticated !== true) return [];
    const caller: PhrCaller = { subject: who, ipAddress: who.ipAddress, enforceDeny: async () => { throw new StoreError(403, 'not allowed'); } };
    try {
      const { recent } = await this.overview(caller, 200);
      return recent
        .filter((r) => shownAsRecord(r.resourceType))
        .map((r) => {
          const name = recordName(r.resource) ?? 'Name not stated';
          const value = recordValue(r.resource);
          const date = recordDate(r.resource) ?? 'date not stated';
          return { value: `${r.resourceType}/${r.id}`, label: `${name}${value ? ` — ${value}` : ''} (${kindName(r.resourceType, 1)}, ${date})` };
        });
    } catch {
      return [];
    }
  }

  /** Add or update a record for the owner, from a named source. */
  async write(caller: PhrCaller, resource: Record<string, unknown>, sourceId: string, owner?: string): Promise<StoredRecord> {
    const resourceType = typeof resource.resourceType === 'string' ? resource.resourceType : '';
    const id = typeof resource.id === 'string' ? resource.id : undefined;
    const target = { owner, resourceType, id };
    return this.access(caller, 'phr-write', target, (h) => h.put(resource, sourceId));
  }

  /**
   * Import one file's records (ngdpbase's import engine hands them here, one
   * file at a time): one door call, one audit event and one transaction for
   * the file, never one per record. Idempotent: the same record content makes
   * no new version. Each record gets phr's own id and a Provenance keeping the
   * original (yourphr#784).
   */
  async importFile(caller: PhrCaller, file: PhrFileData, sourceId = 'folder', owner?: string, restoreDocument?: string): Promise<FileImportReport> {
    const target = { owner, resourceType: 'records-import' };
    return this.serialized(() => this.access(caller, 'phr-write', target, (h) => h.inTransaction(() => this.writeFile(h, file, sourceId, restoreDocument))));
  }

  /**
   * Write one file's records for the handle's owner: phr's own id for each
   * and a Provenance keeping the original (yourphr#784). A record with no id
   * gets one derived from its content and fullUrl (yourphr#1091); only a
   * record with no resourceType is skipped. A conflicting one is counted,
   * never overwritten.
   */
  private writeFile(h: OwnerHandle, file: PhrFileData, sourceId: string, restoreDocument?: string): FileImportReport {
    const report: FileImportReport = { created: 0, updated: 0, unchanged: 0, skipped: file.skippedEntries, conflicts: 0 };
    const typed = file.resources.map((r) => typeof r.resourceType === 'string' && r.resourceType !== '');
    const kept = withContentIds(file.resources.filter((_r, i) => typed[i]), file.fullUrls?.filter((_u, i) => typed[i]));
    const keptUrls = file.fullUrls?.filter((_u, i) => typed[i]);
    report.skipped += file.resources.length - kept.length;
    const local = localiseRecords(kept, keptUrls, `urn:yourphr:source:${sourceId}`);
    for (const [i, resource] of local.resources.entries()) {
      try {
        // A document the user deleted stays deleted in every import scope, until the user restores it.
        if (resource.resourceType === 'DocumentReference' && resource.id !== restoreDocument) {
          const existing = h.readIncludingDeleted('DocumentReference', String(resource.id));
          if (existing?.deleted && existing.sourceId === sourceId) {
            report.deleted = (report.deleted ?? 0) + 1;
            continue;
          }
        }
        const r = h.put(resource, sourceId);
        report[r.outcome]++;
        if (r.outcome !== 'unchanged') h.put(local.provenanceFor(i, r.lastUpdated), sourceId);
      } catch (err) {
        if (err instanceof StoreError && err.status === 409) { report.conflicts++; continue; }
        throw err;
      }
    }
    return report;
  }

  /**
   * Wearable readings, from an imported file or a direct upload (yourphr#994):
   * the same normalization and the same door. Raw readings and the Observations
   * derived from them are written in one transaction, for the caller only.
   * A storage failure is a 503: nothing was written, and the same upload can be sent again.
   */
  async importWearables(caller: PhrCaller, raw: unknown): Promise<WearableImportReport> {
    // Authorize and audit before telling the caller anything about the batch.
    return this.access(caller, 'phr-write', { resourceType: 'records-import' }, (h) => {
      const batch = prepareWearables(raw);
      try {
        return h.inTransaction(() => {
          const origin = 'urn:yourphr:source:' + WEARABLE_SOURCE;
          const written = writeWearables(h, batch, (id) => h.read('Observation', localId(origin, 'Observation', id))?.resource);
          const report = this.writeFile(h, { resources: written.resources, skippedEntries: 0 }, WEARABLE_SOURCE);
          if (report.conflicts > 0) throw new StoreError(409, 'a wearable record conflicts with an existing health record');
          return { ...report, samples: written.samples, errors: batch.errors };
        });
      } catch (err) {
        if (err instanceof StoreError || !isStoreUnavailable(err)) throw err;
        throw new StoreError(503, 'the wearable readings could not be saved right now — send the same upload again later');
      }
    });
  }

  /**
   * Before an import keeps an uploaded document: the deleted record of the same bytes,
   * when this user has not asked to restore it. Then the file is not kept again.
   */
  async deletedUpload(caller: PhrCaller, sha256: string): Promise<StoredRecord | undefined> {
    const id = localId('urn:yourphr:source:folder', 'DocumentReference', `upload-doc-${sha256.slice(0, 40)}`);
    if (this.restoring.has(await this.restoreKey(caller, id))) return undefined;
    // Most uploads are not deleted documents: look first, and go through the audited door only when one is.
    const owner = await this.me(caller);
    if (!owner) return undefined;
    if (!this.deps.store.forOwner(owner).readIncludingDeleted('DocumentReference', id)?.deleted) return undefined;
    return this.access(caller, 'phr-write', { resourceType: 'DocumentReference', id }, (h) => {
      const r = h.readIncludingDeleted('DocumentReference', id);
      return r?.deleted ? r : undefined;
    });
  }

  /**
   * Remove one document from the caller's health records (yourphr#1168), and delete
   * its files from the caller's own PHR vault when no other current record names them.
   * Links to files outside that vault are only removed from the record.
   */
  async deleteDocument(caller: PhrCaller, id: string): Promise<DocumentDeletion> {
    return this.serialized(async () => {
      const target = { resourceType: 'DocumentReference', id };
      const doc = await this.access(caller, 'phr-delete', target, (h) => {
        const r = h.read('DocumentReference', id);
        if (!r) throw new StoreError(404, 'that document was not found');
        return r;
      });
      const h = this.deps.store.forOwner((await this.me(caller))!);
      const ids = [...vaultFileIds(doc.resource)];
      const shared = new Set(this.otherReferences(h, id, ids));
      const candidates = ids.filter((x) => !shared.has(x));
      let keptFiles = ids.length - candidates.length;
      const toDelete: string[] = [];
      const vault = this.deps.vault?.() ?? null;
      const subject = caller.subject as ActorContext;

      if (candidates.length > 0) {
        if (!vault) throw new StoreError(503, 'your PHR vault is not available; nothing was deleted');
        const own = await vault.ownStoreFingerprints(subject, 'phr');
        if (own === null) throw new StoreError(409, 'your PHR vault is locked or cannot be opened; unlock it and try again. Nothing was deleted');
        const ownIds = new Set(own.values());
        const inVault = candidates.filter((x) => ownIds.has(x));
        if (inVault.length > 0) {
          const metadata = await vault.getPrivateStoreAttachments(subject);
          for (const fileId of inVault) {
            const file = metadata.find((f) => f.identifier === fileId && f.store === 'phr');
            if (!file) throw new StoreError(409, 'a file of this document could not be checked; nothing was deleted');
            // A vault page that uses the file keeps it.
            if (Array.isArray(file.mentions) && file.mentions.length > 0) keptFiles++;
            else toDelete.push(fileId);
          }
        }
      }

      // Remove the record first: core refuses to delete a file while a current record names it.
      h.remove('DocumentReference', id);
      let deletedFiles = 0;
      for (const fileId of toDelete) {
        let ok = false;
        try {
          ok = h.referencedVaultFiles([fileId]).length === 0 && await vault!.deleteAttachment(fileId, subject);
        } catch {
          ok = false;
        }
        if (!ok) {
          if (deletedFiles === 0 && toDelete.length === 1) {
            h.undelete('DocumentReference', id);
            throw new StoreError(409, 'the file could not be deleted from your PHR vault; the document was kept');
          }
          throw new StoreError(500, 'the document was removed, but a file could not be deleted from your PHR vault; check Unused files in your vaults in your profile');
        }
        deletedFiles++;
      }
      return { deletedFiles, keptFiles };
    });
  }

  /** Files of this document that another current record also names. */
  private otherReferences(h: OwnerHandle, id: string, ids: readonly string[]): string[] {
    return h.referencedVaultFiles(ids, id);
  }

  /** Remove a file an import kept for a document the user deleted, when nothing names it. Best effort. */
  async discardDeletedUpload(caller: PhrCaller, fileId: string): Promise<void> {
    await this.serialized(async () => {
      const owner = await this.me(caller);
      const vault = this.deps.vault?.() ?? null;
      if (!owner || !vault || !caller.subject) return;
      const h = this.deps.store.forOwner(owner);
      if (h.referencedVaultFiles([fileId]).length > 0) return;
      const subject = caller.subject as ActorContext;
      const own = await vault.ownStoreFingerprints(subject, 'phr');
      if (!own || ![...own.values()].includes(fileId)) return;
      const file = (await vault.getPrivateStoreAttachments(subject)).find((f) => f.identifier === fileId && f.store === 'phr');
      if (!file || (Array.isArray(file.mentions) && file.mentions.length > 0)) return;
      await vault.deleteAttachment(fileId, subject);
    });
  }


  async remove(caller: PhrCaller, resourceType: string, id: string, owner?: string): Promise<boolean> {
    const target = { owner, resourceType, id };
    return this.access(caller, 'phr-delete', target, (h) => h.remove(resourceType, id));
  }
}

const contentHash = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 24);

/** A value as JSON with object keys sorted, so the same content always reads the same. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * Give each record with no id a stable one: a hash of its content and fullUrl.
 * A fullUrl can be shared by many records (a collection URL), so it only
 * seeds the hash. Identical records in one file stay separate records, the
 * nth copy hashing with n.
 */
function withContentIds(resources: Record<string, unknown>[], fullUrls: readonly (string | undefined)[] | undefined): Record<string, unknown>[] {
  const seen = new Map<string, number>();
  return resources.map((r, i) => {
    if (typeof r.id === 'string' && r.id !== '') return r;
    const seed = `${String(r.resourceType)}\u0000${fullUrls?.[i] ?? ''}\u0000${canonicalJson(r)}`;
    const n = (seen.get(seed) ?? 0) + 1;
    seen.set(seed, n);
    return { ...r, id: `c${contentHash(n === 1 ? seed : `${seed}\u0000${n}`)}` };
  });
}
