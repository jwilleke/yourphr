/**
 * Sources (yourphr#612): what a member connected and how it is kept current — the one door to
 * connected_sources and to the source client. Owns the background pass that was src/worker:
 *
 *   - Token refresh runs BEFORE sync and is accounted separately ("token-refresh: attempted N,
 *     refreshed M") — that exact log line is what proved the Epic confidential-client fix live.
 *   - Refresh only near expiry: refreshing every tick churns refresh tokens for nothing, and some
 *     providers rotate the refresh token on every use.
 *   - One source failing must not cost the others their sync (yourphr#539's rule within a source).
 *   - Every pass records a job — outcome, counts, duration, error (yourphr#441).
 *   - The page cap rides in from configuration (sync.max-pages) — yourphr#439 is what a missing cap does.
 *
 * Ownership is the seam: every member-facing method takes the caller's context and answers only
 * for the caller's own sources (the worker acts for each owner as a named system principal).
 */
import { BaseManager, type BackupData } from '../../framework/BaseManager.js';
import type { Engine } from '../../framework/Engine.js';
import { ApiContext, ApiError } from '../../framework/ApiContext.js';
import { backgroundJobShape, type JobRecord } from '../../framework/managers/JobsManager.js';
import type { BaseSourcesProvider, ConnectedSource, DocumentStatus, DynamicClient, NewSource, Reauthorization } from '../providers/BaseSourcesProvider.js';

/**
 * Go's platform_type for a source nobody syncs: the records the patient writes, and every file
 * they upload (yourphr#736). Go gave both this name, so a migrated instance holds both kinds under
 * it and the two are told apart by what they carry — see manualSource and uploadSourceFor.
 */
export const MANUAL_PLATFORM_TYPE = 'manual';
/**
 * A connected device (yourphr#806, #314): a mobile device app or a scale the patient granted, one
 * source per grant, named in the patient's words. Its records are credited to IT — never to the
 * patient's `manual` source, which would make a watch's heart rate read as hand-typed. It holds no
 * provider tokens, so the sync pass never touches it (isDisconnected), and nothing fetches from it.
 */
export const DEVICE_PLATFORM_TYPE = 'device';

/** The admin-home notice standing while a source's kind does not match its account's (yourphr#919). */
export const TEST_ACCOUNT_MISMATCH_NOTICE = 'sources.test-account-mismatch';

/**
 * What a source this account adds is labelled (yourphr#919): a test account's uploads and devices
 * are test data like its sandbox connections, so they say so rather than claiming 'production'.
 */
function environmentOf(ctx: ApiContext): 'sandbox' | 'production' {
  return ctx.isTest ? 'sandbox' : 'production';
}
/** The display of the ONE source holding what the patient wrote themselves (yourphr#683). */
export const MANUAL_SOURCE_DISPLAY = 'Added by you';
/** What one document may weigh when nothing is configured (yourphr#776): 20 MiB of content. */
const DEFAULT_MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;
/**
 * Types whose records name the people, places and organizations behind them (yourphr#280): who saw
 * the patient (participant, performer, requester, asserter, recorder), where (location), and for
 * whom (serviceProvider, managingOrganization, insurer).
 */
const REFERENCE_OWNER_TYPES = [
  'Encounter', 'Procedure', 'ServiceRequest', 'DiagnosticReport', 'Observation', 'Immunization',
  'MedicationRequest', 'MedicationStatement', 'MedicationAdministration', 'MedicationDispense',
  'Condition', 'AllergyIntolerance', 'CareTeam', 'CarePlan', 'DocumentReference', 'Coverage', 'Goal', 'Device', 'Patient',
] as const;
/**
 * The display of the ONE source per account holding the PDFs, DICOM files and images it uploaded
 * (yourphr#737). One, not one per file: a document's ids come from its content, so a second upload
 * of the same file must land beside the first to read as "already there" rather than as a refused
 * cross-source collision.
 */
export const UPLOADED_DOCUMENTS_DISPLAY = 'Uploaded documents';
/** The converter format id of a document upload — matches DocumentFileConverterProvider's. */
const DOCUMENT_FORMAT = 'document';
import type { BaseSourceClientProvider } from '../providers/BaseSourceClientProvider.js';
import type { RecordsWriter } from '../providers/BaseRecordsProvider.js';
import type { BaseDocumentConverterProvider, ConverterStatus } from '../providers/BaseDocumentConverterProvider.js';
import type { EventBus } from '../../events/index.js';
import { providerRequiresLegalConsent } from '../../account/index.js';
import { emptySyncReport, storeEntries } from '../../sync/index.js';
import { documentSummary, fetchDocuments, type DocumentPassReport } from '../../sync/documents.js';
import { ATTACHMENT_OWNER_TYPES, FhirHttpError, REFERENCED_TYPES, attachmentRefs, decodeCapability, encodeCapability, grantsRead, narrowTypes, referencedRecords, type AttachmentRef } from '../../sources/index.js';
import { resourceTypesFromScopes } from '../../migrate/index.js';
import { UploadFormatError, isCdaDocument, parseFhirUpload, patientOf, type ParsedUpload } from '../../upload/index.js';
import { isZip, readZip } from '../../upload/zip.js';
import { archiveFileProblem, damagedFilesMessage, zeroFilledProblem, type DamagedFile } from '../../upload/integrity.js';
import type { Resource } from '@medplum/fhirtypes';

declare module '../../framework/Engine.js' {
  interface ManagerRegistry {
    sources: SourcesManager;
  }
}

export type { ConnectedSource, NewSource, DynamicClient };

/** Refresh when this close to expiry — half the typical sandbox hour, same intent as Go's loop. */
const REFRESH_MARGIN_SECONDS = 10 * 60;

/**
 * How stale a stored CapabilityStatement may be before it is read again (yourphr#756). Weekly: a
 * server gains a resource type rarely, and re-reading every sync would spend a request per cycle to
 * learn nothing. A source that has never read one re-reads on its next sync, whatever its age.
 */
const CAPABILITY_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;

export interface PassReport {
  refreshAttempted: number;
  refreshed: number;
  synced: number;
  failed: number;
}

export interface SourceImportReport {
  imported: string[];
  skippedExisting: string[];
  needsReconnect: string[];
  /** Legacy source id -> spike source id, for imported AND already-present sources alike. */
  idMap: Record<string, number>;
}

export interface SourcesOptions {
  /** Pages one TYPE may fetch (yourphr#759). */
  maxPages: number;
  /**
   * Pages one SOURCE's whole sync may fetch (yourphr#759). Without it a provider with years of one
   * type spends the run on that type and the rest of the record never arrives — and #754's
   * per-category fan-out multiplies the searches a single type makes.
   */
  maxPagesPerSync?: number;
  /**
   * Documents one source's sync may fetch (yourphr#776): the Binaries its DocumentReferences and
   * DiagnosticReports point at. A provider with thousands is worked through over several syncs, this
   * many at a time. 0 or absent: documents are not fetched — the records keep their metadata only.
   */
  maxDocumentsPerSync?: number;
  /**
   * Referenced records (Practitioner, PractitionerRole, Organization, Location) one sync may read by
   * id (yourphr#280); the rest wait for the next sync. Absent: 100. 0: none are read.
   */
  maxReferencesPerSync?: number;
  /** The largest document, in bytes of content, this instance keeps (yourphr#776). */
  maxDocumentBytes?: number;
  /** Seconds one sync may spend fetching documents before it leaves the rest for the next one (yourphr#776). */
  maxDocumentSeconds?: number;
  /** Documents requested at once (yourphr#776). */
  documentConcurrency?: number;
  log?: (line: string) => void;
  /** Lines only an operator chasing a problem wants (the log level at debug): one per referenced read. */
  debug?: (line: string) => void;
  /**
   * Whether a source's owner may ask its FHIR server one read-only question with its token
   * (`debug-probe`) and read why each document was not fetched (`debug-documents`) — for finding
   * out what a provider will serve. Off unless yourphr.debug.source-probe.enabled.
   */
  debugProbes?: () => boolean;
  events?: EventBus;
  /**
   * Formats an upload is converted FROM before import (yourphr#735) — ngdpbase's ImportManager
   * converter list. The first whose canHandle says yes converts; a file none claims is read as FHIR.
   */
  converters?: BaseDocumentConverterProvider[];
}

/** What an upload did (yourphr#736): the sync report's counts, so the page can say what happened. */
/** An upload read and checked, and its source chosen — ready to be written. */
interface PreparedUpload {
  source: ConnectedSource;
  parsed: ParsedUpload;
  format: string;
  filename: string;
}

/**
 * What an import did, in plain language for its notice (yourphr#913, wording from the Sources page's
 * uploadResultMessage, #736/#262): what was added, refreshed, already there, and what was left out.
 */
export function uploadSummary(r: UploadReport): string {
  const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
  // A document is two records (the file and the entry pointing at it) but one thing to the person (yourphr#737).
  if (r.format === DOCUMENT_FORMAT) {
    if (r.created > 0) return `Kept as a document. Find it under ${UPLOADED_DOCUMENTS_DISPLAY} on the Sources page.`;
    if (r.updated > 0) return 'You already had this document; its name was updated.';
    if (r.collisions > 0) return 'This document was left out because another of your sources already has it.';
    return 'You already had this document; nothing changed.';
  }
  const parts: string[] = [];
  if (r.created > 0) parts.push(`Added ${plural(r.created, 'new record', 'new records')}.`);
  if (r.updated > 0) parts.push(`Updated ${plural(r.updated, 'record', 'records')} you already had from this file.`);
  if (r.created === 0 && r.updated === 0 && r.unchanged > 0) parts.push(`You already had ${r.unchanged === 1 ? 'the 1 record' : `all ${r.unchanged} records`} in this file; nothing changed.`);
  else if (r.unchanged > 0) parts.push(`${plural(r.unchanged, 'record was', 'records were')} already up to date.`);
  if (r.stale) parts.push(r.stale === 1 ? '1 older record was left out because a newer copy is already stored.' : r.stale + ' older records were left out because newer copies are already stored.');
  if (r.created === 0 && r.updated === 0 && r.unchanged === 0 && !r.stale) parts.push('Nothing new was added.');
  if (r.collisions > 0) parts.push(`${plural(r.collisions, 'record was', 'records were')} left out because another of your connected sources already has ${r.collisions === 1 ? 'it' : 'them'}.`);
  const damaged = r.damagedFiles ?? [];
  const skipped = Math.max(0, r.skipped - damaged.length);
  if (skipped > 0) parts.push(`${plural(skipped, 'part', 'parts')} of the file could not be read and ${skipped === 1 ? 'was' : 'were'} skipped.`);
  if (damaged.length > 0) parts.push(damagedFilesMessage(damaged));
  return parts.join(' ');
}

export interface UploadReport {
  /** The format converted from ('ccda', or 'document' for a PDF, DICOM file or image kept whole — yourphr#737), 'zip' for a portal download read whole (yourphr#786), or 'fhir' when the file was FHIR already. */
  format: string;
  received: number;
  created: number;
  updated: number;
  /** Already held and identical, so nothing was written (yourphr#781). */
  unchanged: number;
  /** Records another source already holds under the same id — refused, never merged. */
  collisions: number;
  /** Entries or lines that could not be read. */
  skipped: number;
  /** Older copies left out because a newer record is already stored. */
  stale?: number;
  /** Files in an archive that look damaged, each with the reason. Copy these again (yourphr#1300). */
  damagedFiles?: DamagedFile[];
}

/**
 * A connected source in the shape of Go's SourceCredential (yourphr#594). The public id is
 * `source-<n>`, the same string every record of that source carries, so /explore/:source and
 * ?sourceID line up. Secrets are Go's "[REDACTED]" when present and '' when disconnected; fields
 * this stack does not hold are absent, not invented — the Angular code defaults every one of them.
 */
export function sourceShape(source: ConnectedSource, latestJob: JobRecord | undefined): Record<string, unknown> {
  const redact = (secret: string): string => (secret === '' ? '' : '[REDACTED]');
  return {
    id: `source-${source.id}`,
    ...(source.lastSyncAt > 0 ? { updated_at: new Date(source.lastSyncAt * 1000).toISOString() } : {}),
    user_id: source.userId,
    display: source.display,
    ...(source.platformType !== '' ? { platform_type: source.platformType } : {}),
    ...(source.environment !== '' ? { environment: source.environment } : {}),
    patient: source.patient,
    client_id: source.clientId,
    api_endpoint_base_url: source.fhirBaseUrl,
    access_token: redact(source.accessToken),
    refresh_token: redact(source.refreshToken),
    expires_at: source.expiresAt,
    ...(latestJob ? { latest_background_job: backgroundJobShape(latestJob, source.userId) } : {}),
  };
}

/**
 * A filename fit to show as a source's name: the last path segment, no control characters, capped.
 * Browsers send only the base name, but a hand-rolled client can send anything.
 */
export function cleanFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  return base.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 120);
}

/** No access token and no refresh token: the source was disconnected, not merely expired. */
export function isDisconnected(source: ConnectedSource): boolean {
  return source.accessToken === '' && source.refreshToken === '';
}

/**
 * Whether a grant lets the app read a Binary (yourphr#776). The record screens ask for types by
 * `patient/<Type>.read`, and a wildcard covers Binary as it covers every other type; SMART v2 writes
 * the same thing as `.rs` or `.cruds`. '' — a server that never stated its grant — is not a no: the
 * catalog entry's request stands and a refusal will say so.
 */
export function grantsBinaryRead(grantedScopes: string): boolean {
  if (grantedScopes.trim() === '') return true;
  return grantedScopes.split(/\s+/).some((scope) => /^(patient|user|system)\/(Binary|\*)\.(read|\*|[cruds]*r[cruds]*)$/.test(scope));
}

export class SourcesManager extends BaseManager {
  readonly name = 'sources';
  override readonly dependsOn = ['records', 'jobs'] as const;
  private readonly log: (line: string) => void;
  private readonly debug: (line: string) => void;
  /**
   * Sources the worker has already reported as expired-with-no-refresh-token (yourphr#706). One
   * log line and one failure job per outage, not one per 15-minute cycle — and no doomed fetches
   * against the provider with a token known to be dead. Per-process on purpose: a restart repeats
   * the warning once, which is a feature.
   */
  private readonly unrefreshable = new Set<number>();
  /**
   * Sources already reported as not serving a readable CapabilityStatement (yourphr#756). Once per
   * outage, not once per cycle — the same rule as `unrefreshable`, for the same reason.
   */
  private readonly capabilityWarned = new Set<number>();
  /** Sources with a sync currently in flight (yourphr#916): refuses a second concurrent sync. */
  private readonly syncing = new Set<number>();
  /**
   * Referenced records a provider refused or does not have (yourphr#280), per source, as "Type/id".
   * Not asked again until a restart: a 403 or 404 does not change from one cycle to the next, and
   * asking every 15 minutes would only add load. Per process: a restart asks once more.
   */
  private readonly unreadableRefs = new Map<number, Set<string>>();

  constructor(
    engine: Engine,
    private readonly provider: BaseSourcesProvider,
    private readonly client: BaseSourceClientProvider,
    private readonly options: SourcesOptions
  ) {
    super(engine);
    this.log = options.log ?? (() => undefined);
    this.debug = options.debug ?? (() => undefined);
  }

  override async initialize(config: Record<string, unknown> = {}): Promise<void> {
    await super.initialize(config);
    await this.provider.initialize();
    this.log(`sources: client provider '${this.client.name}'`);
  }

  /** The per-member event stream the Sources page follows (source_sync / source_complete). */
  get events(): EventBus | undefined {
    return this.options.events;
  }

  // --- ownership -------------------------------------------------------------------------------

  /** The caller's source by its public id — undefined for another member's or a malformed id. */
  async get(ctx: ApiContext, publicId: string): Promise<ConnectedSource | undefined> {
    ctx.requireAuthenticated();
    const m = publicId.match(/^source-(\d+)$/);
    if (!m) return undefined;
    return this.owned(ctx, Number(m[1]));
  }

  /** The caller's source by row id. */
  async owned(ctx: ApiContext, id: number): Promise<ConnectedSource | undefined> {
    ctx.requireAuthenticated();
    const s = await this.provider.byId(id);
    return s && s.userId === ctx.username ? s : undefined;
  }

  /** The caller's sources, oldest first. */
  async list(ctx: ApiContext): Promise<ConnectedSource[]> {
    ctx.requireAuthenticated();
    return (await this.provider.list()).filter((s) => s.userId === ctx.username);
  }

  /**
   * The caller's source that a new authorization for this server and patient would duplicate
   * (yourphr#705), or undefined. The same rule `importLegacy` uses for "the same source": one
   * account, one FHIR server (compared without case or a trailing slash), one patient. A
   * disconnected source counts: reconnecting it is the point. Uploads and the patient's own records
   * (no FHIR server) never match.
   */
  async sameSource(ctx: ApiContext, fhirBaseUrl: string, patient: string): Promise<ConnectedSource | undefined> {
    const base = (u: string): string => u.trim().replace(/\/+$/, '').toLowerCase();
    if (base(fhirBaseUrl) === '' || patient === '') return undefined;
    return (await this.list(ctx)).find((s) => s.patient === patient && base(s.fhirBaseUrl) === base(fhirBaseUrl));
  }

  /**
   * Reconnect in place (yourphr#705): a fresh authorization's tokens and grant onto the caller's
   * existing source, so it keeps its id, its records and its history instead of a second source
   * fetching the same records (which the records store would refuse as cross-source collisions).
   * Clears what an old grant left behind: the paused-sync notice and document refusals that a new
   * grant may now allow.
   */
  async reauthorize(ctx: ApiContext, source: ConnectedSource, fields: Reauthorization): Promise<ConnectedSource> {
    const mine = await this.owned(ctx, source.id);
    if (!mine) throw new ApiError(404, 'no such source');
    await this.provider.reauthorize(mine.id, fields);
    await this.provider.resetDocumentRetries(mine.id);
    this.unrefreshable.delete(mine.id);
    this.log(`connect: source ${mine.id} (${mine.display}): reconnected in place${fields.clientId !== mine.clientId ? ' under a new client id' : ''}`);
    return (await this.provider.byId(mine.id))!;
  }

  /** A source's name for the records that carry its id — '' when the source is gone. */
  async displayOf(sourceId: string): Promise<string> {
    const numeric = Number(sourceId.replace('source-', ''));
    return (await this.provider.byId(numeric))?.display ?? '';
  }

  /** How many sources the instance holds — the admin's database page. */
  count(): Promise<number> {
    return this.provider.count();
  }

  // --- shapes ----------------------------------------------------------------------------------

  async shape(source: ConnectedSource): Promise<Record<string, unknown>> {
    return sourceShape(source, await this.engine.managers.jobs.latest(source.id));
  }

  async listShaped(ctx: ApiContext): Promise<Record<string, unknown>[]> {
    return Promise.all((await this.list(ctx)).map((s) => this.shape(s)));
  }

  async getShaped(ctx: ApiContext, publicId: string): Promise<Record<string, unknown> | undefined> {
    const s = await this.get(ctx, publicId);
    return s ? this.shape(s) : undefined;
  }

  /** The source page's header: the source, its type counts and its patient (yourphr#594). */
  async summary(ctx: ApiContext, publicId: string): Promise<Record<string, unknown> | undefined> {
    const s = await this.get(ctx, publicId);
    if (!s) return undefined;
    const records = this.engine.managers.records;
    return { source: await this.shape(s), resource_type_counts: await records.sourceCounts(ctx, publicId), patient: await records.patientOf(ctx, publicId) };
  }

  // --- connect / disconnect / remove -----------------------------------------------------------

  /** Connects a source for the caller; a system principal (migration, seeding) may add for the account it acts for. */
  async add(ctx: ApiContext, source: NewSource): Promise<ConnectedSource> {
    ctx.requireAuthenticated();
    // The shared public-demo account may not bring outside data in (yourphr#496). Enforced HERE
    // rather than at the route because this is the door every connected source comes through, so
    // a new caller cannot arrive without the check.
    if (this.engine.has('demo')) this.engine.managers.demo.refuseConnect(ctx);
    if (source.userId !== ctx.username) throw new ApiError(403, 'a source can only be connected for the signed-in account');
    return this.provider.add(source);
  }

  /**
   * At boot (yourphr#919): every source whose kind does not match its account — sandbox data in a
   * real account, or a real provider's data in a test account. The catalog refuses both from now
   * on; this finds what is already there, from before the flag or from a flag changed since. A
   * notice on the admin home, keyed so restarts replace it; none found resolves any left standing.
   * Answers what it found, for the log line and the tests.
   */
  async noticeTestAccountMismatches(): Promise<{ username: string; display: string; environment: string }[]> {
    if (!this.engine.has('users')) return [];
    const users = this.engine.managers.users;
    const found: { username: string; display: string; environment: string }[] = [];
    const testers = new Map<string, boolean>();
    for (const s of await this.provider.list()) {
      if (s.environment !== 'sandbox' && s.environment !== 'production') continue; // unknown is never guessed
      if (!testers.has(s.userId)) testers.set(s.userId, await users.isTest(s.userId));
      if ((s.environment === 'sandbox') !== testers.get(s.userId)) found.push({ username: s.userId, display: s.display, environment: s.environment });
    }
    for (const f of found) this.log(`sources: ${f.username} holds a ${f.environment} source "${f.display}" but is ${f.environment === 'sandbox' ? 'not ' : ''}a test account`);
    if (!this.engine.has('notifications')) return found;
    const notifications = this.engine.managers.notifications;
    if (found.length === 0) {
      await notifications.resolve(TEST_ACCOUNT_MISMATCH_NOTICE);
      return found;
    }
    const accounts = [...new Set(found.map((f) => f.username))].sort();
    const admins = await users.holders(ApiContext.system('test-account check: who holds admin', 'sources', this.engine), 'admin');
    await notifications.createNotification({
      key: TEST_ACCOUNT_MISMATCH_NOTICE, type: 'system', level: 'warning', targetUsers: admins, link: '/admin/users',
      title: `${found.length} source${found.length === 1 ? '' : 's'} in the wrong kind of account`,
      message: `Test data and real data are kept in separate accounts. These accounts hold a source of the other kind: ${accounts.join(', ')}. Mark the account as a test account (or not) on Users, or remove the source from that account.`,
    });
    return found;
  }

  /**
   * The account's own source — where records the PATIENT wrote go (yourphr#683).
   *
   * Find-or-create, and the whole point is that patient-authored records are NOT anonymous. Every
   * record in this stack is attributed to the source that said it (yourphr#611); writing a
   * hand-entered practitioner with no source, or under a synced provider's source, would make the
   * record claim an origin it does not have. A patient correcting their own care team is a
   * different kind of statement from Epic asserting it, and the store should be able to tell them
   * apart forever.
   *
   * `platformType: 'manual'` is Go's name for exactly this, carried by the migration
   * (`LegacySource.platformType`), so a migrated instance and a fresh one agree.
   *
   * It holds no credentials and no endpoint, so the worker has nothing to sync and skips it — the
   * same shape as a disconnected source.
   */
  async manualSource(ctx: ApiContext): Promise<ConnectedSource> {
    ctx.requireAuthenticated();
    // Matched EXACTLY, not "the first manual source" (yourphr#736): uploads are manual sources too,
    // and a migrated instance carries Go's, so the first one could be an uploaded bundle — and a
    // practitioner the patient typed in would then claim to have come from that file.
    const existing = (await this.list(ctx)).find((s) => s.platformType === MANUAL_PLATFORM_TYPE && s.display === MANUAL_SOURCE_DISPLAY);
    if (existing) return existing;
    return this.add(ctx, {
      userId: ctx.username,
      display: MANUAL_SOURCE_DISPLAY,
      fhirBaseUrl: '',
      tokenUrl: '',
      clientId: '',
      patient: '',
      resourceTypes: [],
      accessToken: '',
      refreshToken: '',
      expiresAt: 0,
      platformType: MANUAL_PLATFORM_TYPE,
      environment: environmentOf(ctx),
    });
  }

  /**
   * A source for one connected device (yourphr#806), created when the patient grants it. The label
   * is what the patient called it ("Jim's iPhone — Apple Health"): it is what "where this came
   * from" and the sources list show, so it is required and kept short.
   */
  async addDeviceSource(ctx: ApiContext, label: string): Promise<ConnectedSource> {
    ctx.requireAuthenticated();
    const display = label.trim();
    if (display === '' || display.length > 80) throw new ApiError(400, 'a connected device needs a name of 1 to 80 characters');
    return this.add(ctx, {
      userId: ctx.username,
      display,
      fhirBaseUrl: '',
      tokenUrl: '',
      clientId: '',
      patient: '',
      resourceTypes: [],
      accessToken: '',
      refreshToken: '',
      expiresAt: 0,
      platformType: DEVICE_PLATFORM_TYPE,
      environment: environmentOf(ctx),
    });
  }

  /** Whether the caller's source with this public id is a connected device's (yourphr#806). */
  async isDevice(ctx: ApiContext, publicId: string): Promise<boolean> {
    return (await this.get(ctx, publicId))?.platformType === DEVICE_PLATFORM_TYPE;
  }

  /** Whether the caller's source with this public id is one nobody syncs — theirs to write into. */
  async isManual(ctx: ApiContext, publicId: string): Promise<boolean> {
    return (await this.get(ctx, publicId))?.platformType === MANUAL_PLATFORM_TYPE;
  }

  // --- upload (yourphr#736, #735) ---------------------------------------------------------------

  /** Whether an upload in this format would be converted — the Sources page asks before offering (yourphr#397). */
  converterStatus(ctx: ApiContext, formatId: string): ConverterStatus {
    ctx.requireAuthenticated();
    const converter = (this.options.converters ?? []).find((c) => c.formatId === formatId);
    return converter?.status() ?? { enabled: false, ready: false, setup_hint: `Import from ${formatId} is not part of this build.` };
  }

  /**
   * The source an upload lands in: the caller's existing upload source for the same patient, or a
   * new one.
   *
   * Reused, not one-per-file as Go had it, because this store refuses a cross-source id collision
   * where Go's (source, type, id) key quietly duplicated. One-per-file here would make a re-upload
   * an empty new source beside a list of refusals, and a second C-CDA document for the same person
   * would lose its Patient (the converter mints the same deterministic id for both). Reusing the
   * source makes a re-upload what a resync is: records updated in place. It also picks up a Go
   * upload source carried over by the migration, which already holds those very records.
   *
   * Only a file that names its patient can be matched. One that names none gets a source of its
   * own — a guess at which person a patientless file belongs to is exactly the guess not to make.
   */
  private async uploadSourceFor(ctx: ApiContext, patient: string, filename: string, now: number): Promise<ConnectedSource> {
    if (patient !== '') {
      const held = (await this.list(ctx)).find((s) => s.platformType === MANUAL_PLATFORM_TYPE && s.patient === patient && s.display !== MANUAL_SOURCE_DISPLAY && s.display !== UPLOADED_DOCUMENTS_DISPLAY);
      if (held) return held;
    }
    const day = new Date(now * 1000).toISOString().slice(0, 10);
    return this.add(ctx, {
      userId: ctx.username,
      display: filename === '' ? `Uploaded ${day}` : `Uploaded ${filename}`,
      fhirBaseUrl: '',
      tokenUrl: '',
      clientId: '',
      patient,
      resourceTypes: [],
      accessToken: '',
      refreshToken: '',
      expiresAt: 0,
      platformType: MANUAL_PLATFORM_TYPE,
      environment: environmentOf(ctx),
    });
  }

  /** The account's one source for uploaded documents (yourphr#737), made on first use. */
  private async documentsSourceFor(ctx: ApiContext): Promise<ConnectedSource> {
    const held = (await this.list(ctx)).find((s) => s.platformType === MANUAL_PLATFORM_TYPE && s.display === UPLOADED_DOCUMENTS_DISPLAY);
    if (held) return held;
    return this.add(ctx, {
      userId: ctx.username,
      display: UPLOADED_DOCUMENTS_DISPLAY,
      fhirBaseUrl: '',
      tokenUrl: '',
      clientId: '',
      patient: '',
      resourceTypes: [],
      accessToken: '',
      refreshToken: '',
      expiresAt: 0,
      platformType: MANUAL_PLATFORM_TYPE,
      environment: environmentOf(ctx),
    });
  }

  /**
   * An uploaded file, imported (Go's CreateManualSource, yourphr#736). Converted first when a
   * converter claims it (C-CDA, yourphr#735), then read as FHIR and written through the same
   * `storeEntries` a sync page uses. The whole file is read BEFORE a source is created, so a file
   * that cannot be read leaves nothing behind. A job is recorded either way, as for a sync.
   *
   * A zip — a portal's "download my records" as the patient has it — is read whole (yourphr#786):
   * every record inside is imported as this one upload. `maxUnpackedBytes` caps what it may unpack.
   */
  /**
   * Import an uploaded file and wait for it — the whole import, start to finish. Kept for the CLI and
   * the harnesses; the Sources page uses startUpload (yourphr#913), which returns at once.
   */
  async importUpload(ctx: ApiContext, upload: { filename: string; bytes: Buffer; maxUnpackedBytes?: number }, now = Math.floor(Date.now() / 1000)): Promise<{ source: Record<string, unknown>; data: UploadReport }> {
    const prepared = await this.prepareUpload(ctx, upload, now);
    const { job, data } = await this.storeUpload(ctx, prepared, now);
    if (job.outcome !== 'success') throw new ApiError(500, `the import stopped part-way: ${job.error}`, { error_code: 'upload_failed' });
    return { source: sourceShape((await this.provider.byId(prepared.source.id)) ?? prepared.source, job), data };
  }

  /**
   * Set and walk away (yourphr#913, a rule): the file is read, converted and checked here — so an
   * unreadable or empty file is still refused at once — then the records are written in the
   * background and the person gets a notice saying what was added. Returns the new source.
   */
  async startUpload(ctx: ApiContext, upload: { filename: string; bytes: Buffer; maxUnpackedBytes?: number }, now = Math.floor(Date.now() / 1000)): Promise<{ source: Record<string, unknown> }> {
    const prepared = await this.prepareUpload(ctx, upload, now);
    const name = prepared.filename || 'your file';
    void this.storeUpload(ctx, prepared, now).then(
      ({ job, data }) => this.notifyUpload(ctx, job.outcome === 'success' ? (data.damagedFiles?.length ? 'warning' : 'success') : 'error', job.outcome === 'success' ? `${name} imported` : `Importing ${name} did not finish`,
        job.outcome === 'success' ? uploadSummary(data) : `The import stopped part-way: ${job.error}. Upload the file again to finish; records already imported are kept.` + (prepared.parsed.damagedFiles?.length ? ' ' + damagedFilesMessage(prepared.parsed.damagedFiles) : '')),
      (err: Error) => { this.log(`upload: ${name} failed: ${err.message}`); return this.notifyUpload(ctx, 'error', `Importing ${name} did not finish`, `The import stopped: ${err.message}. Upload the file again to finish.`); },
    );
    return { source: sourceShape(prepared.source, undefined) };
  }

  private async notifyUpload(ctx: ApiContext, level: 'success' | 'warning' | 'error', title: string, message: string): Promise<void> {
    if (!this.engine.has('notifications')) return;
    await this.engine.managers.notifications.createNotification({ type: 'system', level, targetUsers: [ctx.username], link: '/sources', title, message })
      .catch((err: Error) => this.log(`upload: notice not sent: ${err.message}`));
  }

  /** Read, convert and check an upload, and file it under its source. Throws 400 for a file that cannot be imported. */
  private async prepareUpload(ctx: ApiContext, upload: { filename: string; bytes: Buffer; maxUnpackedBytes?: number }, now: number): Promise<PreparedUpload> {
    ctx.requireAuthenticated();
    // Before any conversion work, not just at add(): the shared demo account may not bring outside data in (yourphr#496).
    if (this.engine.has('demo')) this.engine.managers.demo.refuseConnect(ctx);
    const filename = cleanFilename(upload.filename);

    let parsed: ParsedUpload;
    let format = 'fhir';
    try {
      if (isZip(upload.bytes)) {
        format = 'zip';
        parsed = await this.readArchive(upload.bytes, upload.maxUnpackedBytes ?? 100 * 1024 * 1024);
      } else {
        let bytes = upload.bytes;
        const converter = (this.options.converters ?? []).find((c) => c.canHandle(bytes, filename));
        // Documents check their size cap first, in their own converter.
        if (converter?.formatId !== DOCUMENT_FORMAT) {
          const zero = zeroFilledProblem(bytes);
          if (zero) {
            throw new UploadFormatError(zero === 'the file contains only zero bytes'
              ? 'the file contains only zero bytes and may be damaged — copy or download it again'
              : zero + ' — copy or download it again');
          }
        }
        if (converter) {
          bytes = await converter.convert(bytes, filename);
          format = converter.formatId;
          parsed = parseFhirUpload(bytes);
        } else {
          try {
            parsed = parseFhirUpload(bytes);
          } catch (err) {
            // Content decides the type; the name only explains why an unreadable file failed.
            // Keep the original path so an imaging folder is recognised (yourphr#1070).
            if (err instanceof UploadFormatError && bytes.length > 0) {
              const problem = archiveFileProblem(upload.filename, bytes);
              if (problem) throw new UploadFormatError(problem + ' — copy or download it again');
            }
            throw err;
          }
        }
      }
    } catch (err) {
      if (err instanceof UploadFormatError) throw new ApiError(400, `${filename || 'the file'} could not be imported: ${err.message}`, { error_code: 'upload_unreadable' });
      throw err;
    }
    if (parsed.resources.length === 0) throw new ApiError(400, parsed.damagedFiles?.length ? (filename || 'the file') + ' could not be imported. ' + damagedFilesMessage(parsed.damagedFiles) : `${filename || 'the file'} holds no FHIR records`, { error_code: 'upload_empty' });

    if (format === DOCUMENT_FORMAT) {
      // A PDF, scan or image names no patient. It is the account holder's own (yourphr#737): the
      // DocumentReference's subject is their person record, the one hand-entered records point at.
      if (this.engine.has('records')) {
        const self = await this.engine.managers.records.selfPatient(ctx);
        for (const r of parsed.resources) if (r.resourceType === 'DocumentReference') (r as { subject?: { reference: string } }).subject = { reference: self.reference };
      }
      return { source: await this.documentsSourceFor(ctx), parsed, format, filename };
    }
    const source = await this.uploadSourceFor(ctx, patientOf(parsed.resources), filename, now);
    return { source, parsed, format, filename };
  }

  /** Write a prepared upload's records — in groups that yield to the event loop (storeEntries). */
  private async storeUpload(ctx: ApiContext, prepared: PreparedUpload, now: number): Promise<{ job: JobRecord; data: UploadReport }> {
    const { source, parsed, format } = prepared;
    const publicId = `source-${source.id}`;
    const report = emptySyncReport();
    report.skipped.push(...parsed.skipped);
    this.options.events?.publish(source.userId, { event_type: 'source_sync', source_id: publicId });
    let job: JobRecord;
    try {
      try {
        await storeEntries(parsed.resources.map((resource) => ({ resource })), this.engine.managers.records.writer(ctx, publicId), report, new Set());
        await this.provider.markSynced(source.id, now);
        job = { sourceId: source.id, outcome: 'success', received: report.received, created: report.created, updated: report.updated, error: '', startedAt: now, finishedAt: now };
      } catch (err) {
        job = { sourceId: source.id, outcome: 'failure', received: report.received, created: report.created, updated: report.updated, error: (err as Error).message.slice(0, 512), startedAt: now, finishedAt: now };
      }
      job = await this.engine.managers.jobs.record(ctx, job);
    } finally {
      this.options.events?.publish(source.userId, { event_type: 'source_complete', source_id: publicId });
    }
    const data: UploadReport = { ...(report.stale ? { stale: report.stale } : {}), format, received: report.received, created: report.created, updated: report.updated, unchanged: report.unchanged, collisions: report.collisions.length, skipped: report.skipped.length, ...(parsed.damagedFiles?.length ? { damagedFiles: parsed.damagedFiles } : {}) };
    this.log(`upload: source ${source.id} (${data.format}): received ${data.received}, created ${data.created}, updated ${data.updated}, unchanged ${data.unchanged}, collisions ${data.collisions}, skipped ${data.skipped}`);
    return { job, data };
  }

  /**
   * The records in a portal's download zip, as one upload (yourphr#786). Each document a converter
   * claims (C-CDA) is converted, and each FHIR JSON / NDJSON file read as it is. Everything else a
   * portal packs beside the records — the PDF, the HTML viewer, its images, the XDM `METADATA.XML` —
   * is passed over without a word: it is not a record, so "could not be read" would be untrue.
   *
   * A document that is a record but does not read is reported as skipped, and the rest still
   * import. The same resource in several documents (a CCD repeats the allergy list in each) is
   * kept once, the last copy winning, so a first import reads as "added", not "updated".
   */
  private async readArchive(bytes: Buffer, maxUnpackedBytes: number): Promise<ParsedUpload> {
    const out: ParsedUpload = { resources: [], skipped: [] };
    let documents = 0;
    for (const entry of readZip(bytes, { maxTotalBytes: maxUnpackedBytes })) {
      const base = (entry.name.split('/').pop() ?? '').toLowerCase();
      if (base === '' || base.startsWith('.') || entry.name.startsWith('__MACOSX/')) continue;
      const problem = archiveFileProblem(entry.name, entry.bytes);
      if (problem) {
        (out.damagedFiles ??= []).push({ filename: entry.name, reason: problem });
        out.skipped.push({ reason: problem, detail: entry.name });
        continue;
      }
      let fhir: Buffer;
      // XML only when its root IS a ClinicalDocument: the viewer's stylesheet merely mentions one.
      const xml = entry.bytes.subarray(0, 64).toString('utf8').replace(/^\uFEFF/, '').trimStart().startsWith('<');
      // Documents are NOT kept from a zip (yourphr#737): a portal's zip packs its viewer's images and
      // a printable copy beside the records, and those are not the person's documents. Importing a
      // folder of documents is yourphr#939.
      const converter = xml && !isCdaDocument(entry.bytes) ? undefined : (this.options.converters ?? []).find((c) => c.formatId !== DOCUMENT_FORMAT && c.canHandle(entry.bytes, base));
      if (converter) fhir = await converter.convert(entry.bytes, base);
      else if (/\.(json|ndjson|jsonl|phr)$/.test(base)) fhir = entry.bytes;
      else continue;
      documents++;
      try {
        const one = parseFhirUpload(fhir);
        out.resources.push(...one.resources);
        out.skipped.push(...one.skipped.map((s) => ({ ...s, detail: `${entry.name}: ${s.detail}` })));
      } catch (err) {
        if (!(err instanceof UploadFormatError)) throw err;
        out.skipped.push({ reason: err.message, detail: entry.name });
      }
    }
    if (documents === 0 && out.damagedFiles?.length) throw new UploadFormatError('the zip holds no health records this can read. ' + damagedFilesMessage(out.damagedFiles));
    if (documents === 0) throw new UploadFormatError('the zip holds no health records this can read — it should contain the C-CDA (.xml) or FHIR (.json) files your portal exported');
    const byKey = new Map<string, Resource>();
    const unkeyed: Resource[] = [];
    for (const r of out.resources) r.id ? byKey.set(`${r.resourceType}/${r.id}`, r) : unkeyed.push(r);
    out.resources = [...byKey.values(), ...unkeyed];
    return out;
  }

  /** Disconnect (Go's #437): the tokens go, the records stay; the worker skips it. */
  async disconnect(ctx: ApiContext, publicId: string): Promise<boolean> {
    const s = await this.get(ctx, publicId);
    if (!s) return false;
    await this.provider.clearTokens(s.id);
    return true;
  }

  /**
   * Disconnects every source of the caller the predicate names — consent revocation's rule. The
   * count is what this call actually disconnected: a source already disconnected is skipped rather
   * than counted again, so a second revocation reports 0 instead of repeating the first one's
   * number (the yourphr#528 family — a counter that overstates is a counter that lies).
   */
  async disconnectWhere(ctx: ApiContext, predicate: (source: ConnectedSource) => boolean): Promise<number> {
    let disconnected = 0;
    for (const s of await this.list(ctx)) {
      if (!predicate(s) || isDisconnected(s)) continue;
      await this.provider.clearTokens(s.id);
      disconnected++;
    }
    return disconnected;
  }

  /**
   * Go's rule on consent revocation (yourphr#596, #619): the sources that required the legal
   * consent are disconnected with it — tokens cleared, the rows kept so the page can say why.
   */
  disconnectConsentRequired(ctx: ApiContext): Promise<number> {
    return this.disconnectWhere(ctx, (s) => providerRequiresLegalConsent(s.display, s.fhirBaseUrl, s.platformType));
  }

  /** The source's records go through the Records door; then the source and its job history. */
  async remove(ctx: ApiContext, publicId: string): Promise<number | undefined> {
    const s = await this.get(ctx, publicId);
    if (!s) return undefined;
    // Disconnect first (yourphr#905): the removal runs in batches, and a sync landing in between
    // must not write the source's records back.
    await this.provider.clearTokens(s.id);
    const rows = await this.engine.managers.records.removeSource(ctx, publicId);
    await this.engine.managers.jobs.removeForSource(s.id);
    await this.provider.remove(s.id);
    return rows;
  }

  /**
   * Start removing a source (or only its records) and return at once — set and walk away
   * (yourphr#905, a rule). The removal runs in the background in batches that keep the server
   * responsive; the person gets a notice when it ends. A source being removed stops syncing
   * immediately. False when there is no such source.
   */
  async startRemoval(ctx: ApiContext, publicId: string, keepSource: boolean): Promise<boolean> {
    const s = await this.get(ctx, publicId);
    if (!s) return false;
    if (!keepSource) await this.provider.clearTokens(s.id);
    const name = s.display || 'a source';
    void (async () => {
      let level: 'success' | 'error' = 'success';
      let message: string;
      try {
        const rows = keepSource ? await this.removeData(ctx, publicId) : await this.remove(ctx, publicId);
        message = keepSource
          ? `Removed ${rows ?? 0} record(s) imported from ${name}. The source is still connected.`
          : `Removed ${name} and the ${rows ?? 0} record(s) imported from it.`;
      } catch (err) {
        level = 'error';
        message = `Removing ${name} stopped part-way: ${(err as Error).message}. Try again to finish it.`;
        this.log(`sources: removal of source ${s.id} failed: ${(err as Error).message}`);
      }
      if (!this.engine.has('notifications')) return;
      await this.engine.managers.notifications.createNotification({
        type: 'system', level, targetUsers: [ctx.username], link: '/sources',
        title: level === 'success' ? `${name} removed` : `Removing ${name} did not finish`,
        message,
      }).catch((err: Error) => this.log(`sources: removal notice not sent: ${err.message}`));
    })();
    return true;
  }

  /** The records go, the source stays — Go's "clear data" (yourphr#594). */
  async removeData(ctx: ApiContext, publicId: string): Promise<number | undefined> {
    const s = await this.get(ctx, publicId);
    return s ? this.engine.managers.records.removeSource(ctx, publicId) : undefined;
  }

  /** Account deletion: every source the caller owns, with its history. The records are the Records manager's to remove. */
  async removeAll(ctx: ApiContext): Promise<number> {
    const owned = await this.list(ctx);
    for (const s of owned) {
      await this.engine.managers.jobs.removeForSource(s.id);
      await this.provider.remove(s.id);
    }
    return owned.length;
  }

  /** A readable report of one source, behind the same ownership check as its FHIR export. */
  async exportReport(ctx: ApiContext, publicId: string): Promise<{ filename: string; bundle: import('@medplum/fhirtypes').Bundle } | undefined> {
    const s = await this.get(ctx, publicId);
    if (!s) return undefined;
    const report = await this.engine.managers.records.sourceReport(ctx, publicId, s.display);
    const slug = s.display.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'source';
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    return { filename: 'yourphr-' + slug + '-' + stamp + '.html', bundle: report.bundle };
  }

  async exportBundle(ctx: ApiContext, publicId: string): Promise<{ filename: string; bundle: unknown } | undefined> {
    const s = await this.get(ctx, publicId);
    if (!s) return undefined;
    const bundle = await this.engine.managers.records.exportSource(ctx, publicId);
    const slug = s.display.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'source';
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    return { filename: `yourphr-${slug}-${stamp}.json`, bundle };
  }

  // --- dynamic clients (yourphr#540) -----------------------------------------------------------

  async saveDynamicClient(ctx: ApiContext, sourceId: number, client: DynamicClient): Promise<void> {
    if (!(await this.owned(ctx, sourceId))) throw new ApiError(404, 'source not found');
    await this.provider.saveDynamicClient(sourceId, client);
  }

  async dynamicClientFor(ctx: ApiContext, sourceId: number): Promise<DynamicClient | undefined> {
    if (!(await this.owned(ctx, sourceId))) return undefined;
    return this.provider.dynamicClientFor(sourceId);
  }

  // --- sync ------------------------------------------------------------------------------------

  /**
   * "Sync now" (yourphr#594): the scheduled sync, run early, for one of the caller's sources.
   * Answers as Go does — the source with its fresh job, and the rows the upsert touched.
   */
  async syncNow(ctx: ApiContext, publicId: string, now = Math.floor(Date.now() / 1000)): Promise<{ source: Record<string, unknown>; data: number } | undefined> {
    const s = await this.get(ctx, publicId);
    if (!s) return undefined;
    const sync = this.syncOne(ctx, s, now);
    if (!sync) throw new ApiError(409, 'a sync is already running for this source');
    const job = await sync;
    if (job.outcome !== 'success') throw new ApiError(502, job.error || 'sync failed');
    return { source: sourceShape((await this.provider.byId(s.id)) ?? s, job), data: job.created + job.updated };
  }

  /**
   * Start a manual sync in the background and return at once — set and walk away (yourphr#916).
   * Refuses a second sync of the same source while one is running; sends a notice when done or failed.
   */
  async startSync(ctx: ApiContext, publicId: string, now = Math.floor(Date.now() / 1000)): Promise<'started' | 'busy' | 'not_found'> {
    const s = await this.get(ctx, publicId);
    if (!s) return 'not_found';
    const sync = this.syncOne(ctx, s, now);
    if (!sync) return 'busy';
    const name = s.display || 'a source';
    void (async () => {
      let level: 'success' | 'error' = 'success';
      let title: string;
      let message: string;
      let link = '/sources';
      try {
        const job = await sync;
        if (job.outcome === 'success') {
          title = `${name} synced`;
          const touched = job.created + job.updated;
          message = touched > 0
            ? `Synced ${name}: ${job.created} new, ${job.updated} updated.`
            : `Synced ${name}; everything was already up to date.`;
        } else {
          level = 'error';
          title = `Syncing ${name} failed`;
          message = job.error || 'Sync failed.';
          link = '/background-jobs';
        }
      } catch (err) {
        level = 'error';
        title = `Syncing ${name} failed`;
        message = (err as Error).message || 'Sync failed.';
        link = '/background-jobs';
        this.log(`sources: background sync of source ${s.id} failed: ${(err as Error).message}`);
      }
      if (!this.engine.has('notifications')) return;
      await this.engine.managers.notifications.createNotification({
        type: 'system', level, targetUsers: [ctx.username], link,
        title, message,
      }).catch((err: Error) => this.log(`sources: sync notice not sent: ${err.message}`));
    })();
    return 'started';
  }

  /** The initial import after connecting: in the background, as Go's is; the page follows it on the event stream. */
  syncInBackground(ctx: ApiContext, source: ConnectedSource): void {
    void this.syncOne(ctx, source)?.catch((err: Error) => this.log(`initial sync failed for source ${source.id}: ${err.message}`));
  }

  /**
   * One worker pass: refresh what is near expiry, then sync every connected source, isolating
   * failures. Deterministic (`now` injected) so the harness needs no real clock.
   */
  async pass(now = Math.floor(Date.now() / 1000)): Promise<PassReport> {
    const report: PassReport = { refreshAttempted: 0, refreshed: 0, synced: 0, failed: 0 };
    for (const source of await this.provider.list()) {
      if (isDisconnected(source)) continue; // disconnected on purpose (yourphr#594): nothing to refresh, nothing to fetch with
      if (this.syncing.has(source.id)) continue;
      const ctx = ApiContext.system('worker', source.userId, this.engine);
      // Expired and unrefreshable: the worker can do nothing but hammer the provider with a dead
      // token (yourphr#706). Say so once, record one failure job so the Sources page shows why the
      // sync stopped, then stay quiet until a reconnect changes the tokens. A user-triggered Sync
      // still goes through startSync and reports its own error.
      if (source.expiresAt < now && source.refreshToken === '') {
        if (!this.unrefreshable.has(source.id)) {
          this.unrefreshable.add(source.id);
          this.log(`token-refresh: source ${source.id} (${source.display}): access token expired and no refresh token is available; reconnect the source — its scheduled sync is paused until then`);
          await this.engine.managers.jobs.record(ctx, { sourceId: source.id, outcome: 'failure', received: 0, created: 0, updated: 0, error: 'access token expired and no refresh token is available; reconnect the source', startedAt: now, finishedAt: now });
        }
        continue;
      }
      this.unrefreshable.delete(source.id);
      const sync = this.syncOne(ctx, source, now, report);
      if (!sync) continue;
      const job = await sync;
      if (job.outcome === 'success') report.synced++;
      else report.failed++;
    }
    this.log(`token-refresh: attempted ${report.refreshAttempted}, refreshed ${report.refreshed}`);
    return report;
  }

  /**
   * The types worth asking this source for now: its stored CapabilityStatement narrows the
   * scope-derived list, and a statement older than a week (or never read) is read again first
   * (yourphr#756). Never widens, never fatal — a server that will not answer `/metadata` simply
   * leaves the list as it was, with a note.
   */
  private async typesToFetch(source: ConnectedSource, accessToken: string, now: number, notes: string[]): Promise<string[]> {
    if (source.platformType === MANUAL_PLATFORM_TYPE) return source.resourceTypes; // nobody fetches an upload
    // What the server GRANTED wins over what was stored at connect (yourphr#757): a re-consent can
    // change it, and the refresh above keeps it current. '' means the server never stated one.
    const wanted = source.grantedScopes === '' ? source.resourceTypes : resourceTypesFromScopes(source.grantedScopes);
    let capability = decodeCapability(source.capability);
    if (!capability || now - capability.readAt > CAPABILITY_MAX_AGE_SECONDS) {
      const read = await this.client.readCapability(source, accessToken, now);
      if (read.capability) {
        capability = read.capability;
        this.capabilityWarned.delete(source.id);
        await this.provider.updateCapability(source.id, encodeCapability(read.capability));
      } else {
        if (!this.capabilityWarned.has(source.id)) {
          this.capabilityWarned.add(source.id);
          notes.push(`could not read the provider's capability statement (${read.reason})${capability ? '; using the one last read' : '; asking for every granted type'}`);
        }
      }
    }
    // Binary is read by id from an attachment's URL, never searched for (yourphr#776): asking for
    // `Binary?patient=` would be refused, and its scope is what lets the document pass run.
    const searchable = wanted.filter((t) => t !== 'Binary');
    if (!capability) return searchable;
    const { keep, dropped } = narrowTypes(capability, searchable);
    if (dropped.length) notes.push(`not asking for ${dropped.map((d) => `${d.type} (${d.reason})`).join(', ')}`);
    return keep;
  }

  /**
   * The documents the source's records point at (yourphr#776): follow each attachment to its Binary,
   * store it, and say what happened. Runs after the records are in, from what is STORED — so a
   * source connected before this existed gets its documents on its next sync, with no re-import.
   *
   * It can never fail a sync. A document the provider refuses is recorded and left; a whole pass
   * that cannot run (no grant, a store error) is a note on the job, because the records the sync
   * brought in are real whatever happens to the documents behind them.
   */
  private async documentPass(ctx: ApiContext, source: ConnectedSource, accessToken: string, writer: RecordsWriter, now: number): Promise<string> {
    const budget = this.options.maxDocumentsPerSync ?? 0;
    if (budget <= 0 || source.platformType === MANUAL_PLATFORM_TYPE || source.platformType === DEVICE_PLATFORM_TYPE) return '';
    if (!grantsBinaryRead(source.grantedScopes)) {
      return 'documents not fetched: the grant does not include Binary read (patient/Binary.read) — reconnect once the catalog entry asks for it';
    }
    try {
      const publicId = `source-${source.id}`;
      const records = this.engine.managers.records;
      const refs = new Map<string, AttachmentRef>();
      const cannot = new Map<string, number>();
      for (const type of ATTACHMENT_OWNER_TYPES) {
        for (const resource of await records.heldBySource(ctx, publicId, type)) {
          const found = attachmentRefs(resource, source.fhirBaseUrl);
          for (const ref of found.refs) if (!refs.has(ref.binaryId)) refs.set(ref.binaryId, ref);
          for (const skip of found.skipped) cannot.set(skip.reason, (cannot.get(skip.reason) ?? 0) + 1);
        }
      }
      const maxBytes = this.options.maxDocumentBytes ?? DEFAULT_MAX_DOCUMENT_BYTES;
      const report: DocumentPassReport = await fetchDocuments({
        refs: [...refs.values()], writer, now, maxBytes,
        statuses: await this.provider.documentStatuses(source.id),
        saveStatus: (status) => this.provider.saveDocumentStatus(source.id, status),
        fetchOne: (ref) => this.client.fetchDocument(source, accessToken, ref, maxBytes),
        maxDocuments: budget, concurrency: this.options.documentConcurrency, maxSeconds: this.options.maxDocumentSeconds,
      });
      const left = [...cannot.entries()].map(([reason, n]) => `${n} not followed (${reason})`);
      return [documentSummary(report), ...left].filter(Boolean).join('; ');
    } catch (err) {
      this.log(`sync: source ${source.id} (${source.display}): documents: ${(err as Error).message}`);
      return `documents: the pass stopped (${(err as Error).message.slice(0, 120)}); what was fetched is kept`;
    }
  }

  /**
   * The people, places and organizations the source's records point at (yourphr#280): read each
   * referenced Practitioner, PractitionerRole, Organization and Location by id and store it, so a
   * visit's doctor, a procedure's performer or a visit's facility is a record with a name instead
   * of a bare id. Providers serve these by id, not by patient, so the per-type searches never bring
   * them in. Two rounds: what a PractitionerRole or Location points at in turn (the practitioner,
   * the organization) is read too.
   *
   * Like the document pass it never fails a sync: a refusal is remembered and left, a stop is a note.
   * A record already held, by this source or another of the account's, is not read again.
   */
  private async referencePass(ctx: ApiContext, source: ConnectedSource, accessToken: string, writer: RecordsWriter): Promise<string> {
    const budget = this.options.maxReferencesPerSync ?? 100;
    const tag = `sync: source ${source.id} (${source.display}): referenced records`;
    if (!this.client.readsReferences || budget <= 0 || source.platformType === MANUAL_PLATFORM_TYPE || source.platformType === DEVICE_PLATFORM_TYPE || source.fhirBaseUrl === '') {
      this.debug(`${tag}: pass not run (client reads references: ${this.client.readsReferences}, budget ${budget}, platform ${source.platformType}, FHIR base ${source.fhirBaseUrl ? 'set' : 'empty'})`);
      return '';
    }
    const publicId = `source-${source.id}`;
    const records = this.engine.managers.records;
    const unreadable = this.unreadableRefs.get(source.id) ?? new Set<string>();
    this.unreadableRefs.set(source.id, unreadable);
    const readable = REFERENCED_TYPES.filter((t) => grantsRead(source.grantedScopes, t));
    const notGranted = REFERENCED_TYPES.filter((t) => !readable.includes(t));
    // Scopes are not secrets; they are the first thing to check when a type is never read.
    this.debug(`${tag}: granted scopes ${JSON.stringify(source.grantedScopes)}; reading ${readable.join(', ') || 'none'}${notGranted.length ? `; not granted, skipped: ${notGranted.join(', ')}` : ''}; ${unreadable.size} remembered as unreadable from earlier syncs; budget ${budget}`);
    let read = 0;
    let refused = 0;
    let left = 0;
    let held = 0;
    let remembered = 0;
    let ungranted = 0;
    let empty = 0;
    // The first refusal's own words: "403 for every read" and "404 for one stale id" need different
    // fixes, and a count alone cannot tell them apart.
    let firstRefusal = '';
    // "Location 404" -> how many: whether a provider refuses a whole type or only some ids.
    const refusals = new Map<string, number>();
    try {
      // The records that name others, plus the referenced records already held: a Location read on
      // an earlier sync (the budget ran out) still has its organization to follow.
      let owners: Resource[] = [];
      for (const type of [...REFERENCE_OWNER_TYPES, ...REFERENCED_TYPES]) owners.push(...(await records.heldBySource(ctx, publicId, type)));
      const asked = new Set<string>();
      for (let round = 0; round < 2 && owners.length > 0; round++) {
        const next: Resource[] = [];
        for (const owner of owners) {
          for (const ref of referencedRecords(owner, source.fhirBaseUrl)) {
            const key = `${ref.type}/${ref.id}`;
            if (asked.has(key)) continue;
            asked.add(key);
            if (unreadable.has(key)) { remembered++; continue; }
            if (!readable.includes(ref.type)) { ungranted++; continue; }
            if (await records.exists(ctx, ref.type, ref.id)) { held++; continue; }
            if (read + refused >= budget) { left++; continue; }
            try {
              const r = await this.client.readReferenced(source, accessToken, writer, ref.type, ref.id);
              if (r.received > 0) {
                read++;
                this.debug(`${tag}: round ${round + 1}: ${key} read (named by ${owner.resourceType}/${owner.id})`);
                const stored = (await records.heldBySource(ctx, publicId, ref.type)).find((x) => x.id === ref.id);
                if (stored) next.push(stored);
              } else {
                empty++;
                this.debug(`${tag}: round ${round + 1}: ${key} answered with no record (named by ${owner.resourceType}/${owner.id})`);
              }
            } catch (err) {
              const status = err instanceof FhirHttpError ? String(err.status) : (err as Error).name;
              this.debug(`${tag}: round ${round + 1}: ${key} refused (named by ${owner.resourceType}/${owner.id}): ${(err as Error).message.slice(0, 600)}`);
              if (err instanceof FhirHttpError && err.status === 401) throw err; // the token is refused: every read would be
              unreadable.add(key);
              refused++;
              const bucket = `${ref.type} ${status}`;
              refusals.set(bucket, (refusals.get(bucket) ?? 0) + 1);
              if (!firstRefusal) firstRefusal = `${key}: ${(err as Error).message.slice(0, 200)}`;
            }
          }
        }
        owners = next;
      }
    } catch (err) {
      this.log(`${tag}: ${(err as Error).message}`);
      return `referenced records: the pass stopped (${(err as Error).message.slice(0, 120)}); ${read} read`;
    }
    this.debug(`${tag}: ${read} read, ${refused} refused, ${empty} answered empty, ${held} already held, ${remembered} remembered as unreadable, ${ungranted} of types not granted, ${left} over budget`);
    if (read + refused + left === 0) return '';
    const byStatus = [...refusals.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} x${n}`).join(', ');
    if (firstRefusal) this.log(`${tag}: ${refused} refused or missing (${byStatus}), first: ${firstRefusal}`);
    return `referenced records (doctors, places, organizations): ${read} read${refused ? `, ${refused} refused or missing (${byStatus}; first: ${firstRefusal})` : ''}${left ? `, ${left} left for the next sync` : ''}`;
  }

  /**
   * Debug only: one GET on the source's own FHIR server with its current token, the answer handed
   * back as is — to find out what a provider serves, not to import. `target` is a
   * path under the source's FHIR base (`DocumentReference?patient=...`) or an absolute URL under it;
   * anything else is refused, so the token never leaves for another host. Nothing is stored. The
   * token is used as stored: an expired one is refused rather than refreshed here, so a probe never
   * races a sync's refresh — sync the source first.
   */
  async debugProbe(ctx: ApiContext, publicId: string, target: string, accept: string, now = Math.floor(Date.now() / 1000)): Promise<Record<string, unknown> | undefined> {
    if (this.options.debugProbes?.() !== true) throw new ApiError(404, 'source probes are off (yourphr.debug.source-probe.enabled)');
    if (ctx.viaToken) throw new ApiError(403, 'not through an agent token: sign in as the source\'s owner');
    const s = await this.get(ctx, publicId);
    if (!s) return undefined;
    if (s.fhirBaseUrl === '' || s.accessToken === '') throw new ApiError(409, 'this source has no FHIR server or token to ask');
    if (s.expiresAt < now + 60) throw new ApiError(409, 'the access token has expired or is about to; sync the source first');
    const url = probeUrl(s.fhirBaseUrl, target);
    if (!url) throw new ApiError(400, `not a path or URL under ${s.fhirBaseUrl}`);
    const answer = await this.client.probe(s, s.accessToken, url, accept || 'application/fhir+json');
    // The shape of the request only (yourphr#909): no record or source ids, no query string, which
    // can carry patient ids and demographic search terms.
    this.log(`debug-probe: ${ctx.actor} GET ${probeShape(s.fhirBaseUrl, url)} -> ${answer.status} (${answer.body.length} bytes)`);
    const textual = /json|xml|text|html/i.test(answer.contentType);
    return {
      url, status: answer.status, content_type: answer.contentType, bytes: answer.body.length,
      ...(textual ? { body: answer.body.toString('utf8') } : { body_base64: answer.body.toString('base64') }),
    };
  }

  /** Debug only: every document of a source and where it stands, with the provider's reason (yourphr#776). */
  async debugDocuments(ctx: ApiContext, publicId: string): Promise<DocumentStatus[] | undefined> {
    if (this.options.debugProbes?.() !== true) throw new ApiError(404, 'source probes are off (yourphr.debug.source-probe.enabled)');
    if (ctx.viaToken) throw new ApiError(403, 'not through an agent token: sign in as the source\'s owner');
    const s = await this.get(ctx, publicId);
    return s ? [...(await this.provider.documentStatuses(s.id)).values()] : undefined;
  }

  /** Where a source's documents stand (yourphr#776) — counts by state, for the source page. */
  async documentCounts(ctx: ApiContext, publicId: string): Promise<Record<string, number> | undefined> {
    const s = await this.get(ctx, publicId);
    return s ? { ...(await this.provider.documentCounts(s.id)) } : undefined;
  }

  /** Records what a sync did, marks the source synced when it worked, and says it once in the log. */
  private async recordJob(
    ctx: ApiContext,
    source: ConnectedSource,
    now: number,
    outcome: { received: number; created: number; updated: number; unchanged?: number; detail: string; failed?: boolean }
  ): Promise<JobRecord> {
    const ok = !outcome.failed;
    if (ok) await this.provider.markSynced(source.id, now);
    const job: JobRecord = {
      sourceId: source.id, outcome: ok ? 'success' : 'failure',
      received: outcome.received, created: outcome.created, updated: outcome.updated,
      error: outcome.detail.slice(0, 512), startedAt: now, finishedAt: now,
    };
    this.log(`sync: source ${source.id} (${source.display}): ${job.outcome}, ${outcome.received} received (${outcome.created} new, ${outcome.updated} updated${outcome.unchanged !== undefined ? `, ${outcome.unchanged} unchanged` : ''})${outcome.detail ? ` — ${outcome.detail.slice(0, 1024)}` : ''}`);
    return this.engine.managers.jobs.record(ctx, job);
  }

  /** Reserve the source before any caller can start another refresh or import. */
  private syncOne(ctx: ApiContext, source: ConnectedSource, now = Math.floor(Date.now() / 1000), report?: PassReport): Promise<JobRecord> | undefined {
    if (this.syncing.has(source.id)) return undefined;
    this.syncing.add(source.id);
    return this.runSync(ctx, source, now, report);
  }

  /** Refresh and sync one reserved source, recording the job either way. */
  private async runSync(ctx: ApiContext, source: ConnectedSource, now: number, report?: PassReport): Promise<JobRecord> {
    const publicId = `source-${source.id}`;
    try {
      this.options.events?.publish(source.userId, { event_type: 'source_sync', source_id: publicId });
      // --- refresh, only near expiry, accounted separately ---
      let accessToken = source.accessToken;
      if (source.expiresAt < now + REFRESH_MARGIN_SECONDS) {
        if (report) report.refreshAttempted++;
        if (source.refreshToken === '') {
          this.log(`token-refresh: source ${source.id} (${source.display}): access token expired and no refresh token is available; reconnect the source`);
        } else {
          try {
            // A confidential client authenticates its refresh exactly as its code exchange (yourphr#872).
            // The same goes for a private_key_jwt entry (yourphr#1050): it signs its refresh with the instance key.
            const auth = this.engine.has('catalog') ? await this.engine.managers.catalog.refreshAuthFor(ctx, source) : { clientSecret: '', tokenAuthMethod: '', environment: '' };
            const fresh = await this.client.refresh(source, now, auth.clientSecret, auth.tokenAuthMethod, auth.environment);
            if (fresh.tokenUrl !== source.tokenUrl) await this.provider.updateTokenUrl(source.id, fresh.tokenUrl); // discovered once, persisted (yourphr#584)
            await this.provider.updateTokens(source.id, fresh.accessToken, fresh.refreshToken, fresh.expiresAt);
            // A re-consent can widen or narrow the grant, and the refresh restates it (yourphr#757).
            if (fresh.scope !== '' && fresh.scope !== source.grantedScopes) {
              await this.provider.updateGrantedScopes(source.id, fresh.scope);
              await this.provider.resetDocumentRetries(source.id); // a refusal may have been the old grant's (yourphr#776)
              this.log(`grant: source ${source.id} (${source.display}): the provider restated it as ${fresh.scope}`);
              source = { ...source, grantedScopes: fresh.scope };
            }
            accessToken = fresh.accessToken;
            if (report) report.refreshed++;
          } catch (err) {
            this.log(`token-refresh: source ${source.id} (${source.display}): ${(err as Error).message}`);
          }
        }
      }
      // --- sync, one source's failure never reaching the next ---
      const writer = this.engine.managers.records.writer(ctx, publicId);
      let received = 0;
      let created = 0;
      let updated = 0;
      let unchanged = 0;
      let stale = 0;
      // Each type is fetched on its own (yourphr#753, Go parity). A real server refuses some types
      // routinely — Epic answers 403 for a type the app was not granted and 400 for a search it
      // will not run without a category — and one refusal used to abandon every type after it,
      // importing nothing. Now a refused type is skipped and NAMED in the job; only a 401 ends the
      // sync, because every later request would carry the same refused token.
      const skipped: string[] = [];
      /** What a type had to be asked differently for — a category fan-out (yourphr#754), say. */
      const notes: string[] = [];
      let fatal = '';
      let succeeded = 0;
      if (source.resourceTypes.length === 0 && source.platformType !== MANUAL_PLATFORM_TYPE) {
        fatal = 'nothing to sync: the catalog entry\'s scopes name no patient/<Type> read scope (e.g. patient/*.read)';
      }

      // What this server serves (yourphr#756): read once at connect, re-read when stale, and used
      // only to NARROW — a type the server does not have, or cannot search by patient, is not asked
      // for at all rather than refused every cycle. An unreadable statement changes nothing.
      const types = fatal ? [] : await this.typesToFetch(source, accessToken, now, notes);

      // The budget for this source's whole sync (yourphr#759): each type may spend up to the
      // per-type cap, and no more than what the sync has left. Exhausting it truncates the rest
      // LOUDLY — a partial import that looks complete is the failure worth avoiding.
      let pagesLeft = this.options.maxPagesPerSync ?? Number.MAX_SAFE_INTEGER;

      // One operation instead of a search per type, where the server advertises it (yourphr#758).
      // A server that advertises it and then refuses costs one request, not the sync: the per-type
      // path below runs exactly as it would have.
      if (!fatal && types.length > 0 && decodeCapability(source.capability)?.everything) {
        try {
          const all = await this.client.fetchEverything(source, accessToken, writer, Math.min(this.options.maxPages, pagesLeft));
          const documents = await this.documentPass(ctx, source, accessToken, writer, now);
          const references = await this.referencePass(ctx, source, accessToken, writer);
          const job = await this.recordJob(ctx, source, now, {
            received: all.received, created: all.created, updated: all.updated, unchanged: all.unchanged,
            detail: [`fetched through Patient/$everything${all.truncated ? ' — stopped at the page cap, this provider has more than the budget allows' : ''}`, documents, references, all.stale ? 'skipped ' + all.stale + ' older record(s); kept newer stored copies' : ''].filter(Boolean).join('; '),
          });
          return job;
        } catch (err) {
          if (err instanceof FhirHttpError && err.status === 401) {
            fatal = `Patient/$everything: ${(err as Error).message} — the provider refused the access token; reconnect the source`;
          } else {
            notes.push(`Patient/$everything was advertised but refused (${(err as Error).message.slice(0, 120)}); asked type by type instead`);
          }
        }
      }
      const notFetched: string[] = [];
      // `fatal` can be set above by a 401 from $everything: the token is refused, so every search
      // below would be refused the same way.
      for (const resourceType of fatal ? [] : types) {
        if (pagesLeft <= 0) { notFetched.push(resourceType); continue; }
        try {
          const r = await this.client.fetchPages(source, resourceType, accessToken, writer, Math.min(this.options.maxPages, pagesLeft));
          received += r.received;
          created += r.created;
          updated += r.updated;
          unchanged += r.unchanged ?? 0;
          stale += r.stale ?? 0;
          pagesLeft -= r.pages ?? 0;
          if (r.truncated) notes.push(`${resourceType}: stopped at the page cap — this provider has more than the budget allows`);
          if (r.detail) notes.push(`${resourceType}: ${r.detail}`);
          succeeded++;
        } catch (err) {
          const message = `${resourceType}: ${(err as Error).message}`;
          if (err instanceof FhirHttpError && err.status === 401) {
            fatal = `${message} — the provider refused the access token; reconnect the source`;
            break;
          }
          skipped.push(message);
        }
      }
      if (notFetched.length) notes.push(`the page budget ran out: ${notFetched.join(', ')} not fetched this cycle`);
      if (stale > 0) notes.push('skipped ' + stale + ' older record(s); kept newer stored copies');
      const ok = !fatal && (succeeded > 0 || types.length === 0);
      // The documents behind the records just stored (yourphr#776). Skipped when the token was
      // refused — every request would be — and never part of whether the sync succeeded.
      if (!fatal) {
        const documents = await this.documentPass(ctx, source, accessToken, writer, now);
        if (documents) notes.push(documents);
        // The doctors, places and organizations those records name (yourphr#280); same rules.
        const references = await this.referencePass(ctx, source, accessToken, writer);
        if (references) notes.push(references);
      }
      const detail = [fatal, ...(skipped.length ? [`skipped ${skipped.length} of ${types.length} types: ${skipped.join('; ')}`] : []), ...notes].filter(Boolean).join('; ');
      // One line per sync, success or not: the job row alone was the only trace, and the container
      // log said nothing when an import came back empty.
      return await this.recordJob(ctx, source, now, { received, created, updated, unchanged, detail, failed: !ok });
    } finally {
      this.syncing.delete(source.id);
      this.options.events?.publish(source.userId, { event_type: 'source_complete', source_id: publicId });
    }
  }

  // --- operator views --------------------------------------------------------------------------

  /** Go's AdminMetricsResponse over the job history: no scrape endpoint here, counters from what ran. */
  async adminMetrics(ctx: ApiContext): Promise<Record<string, unknown>> {
    ctx.require('admin-read');
    const bySource = new Map((await this.provider.list()).map((s) => [s.id, s]));
    const jobs = await this.engine.managers.jobs.all(ctx);
    const jobsTotal: Record<string, number> = {};
    const resourcesTotal: Record<string, number> = {};
    let durationCount = 0;
    let durationSum = 0;
    for (const j of jobs) {
      const s = bySource.get(j.sourceId);
      const key = `${j.outcome === 'success' ? 'success' : 'failed'}|${s?.platformType || 'unknown'}|${s?.environment || 'unknown'}`;
      jobsTotal[key] = (jobsTotal[key] ?? 0) + 1;
      resourcesTotal[key] = (resourcesTotal[key] ?? 0) + j.received;
      durationCount++;
      durationSum += Math.max(0, j.finishedAt - j.startedAt);
    }
    const iso = (seconds: number): string => new Date(seconds * 1000).toISOString();
    return {
      scrape_enabled: false,
      scrape_path: '/metrics',
      scrape_note: 'This stack exposes no Prometheus scrape endpoint; the counters below come from the sync job history.',
      process: { jobs_total: jobsTotal, resources_total: resourcesTotal, duration_count: durationCount, duration_sum_seconds: durationSum },
      recent_jobs: jobs.slice(0, 10).map((j) => ({
        id: String(j.id),
        job_status: j.outcome === 'success' ? 'STATUS_DONE' : 'STATUS_FAILED',
        created_at: iso(j.startedAt),
        done_time: iso(j.finishedAt),
        source_id: `source-${j.sourceId}`,
        summary: { outcome: j.outcome === 'success' ? 'success' : 'failed', duration_ms: Math.max(0, j.finishedAt - j.startedAt) * 1000, total_resources: j.received, ...(j.error ? { error_message: j.error } : {}) },
      })),
    };
  }

  // --- migration (yourphr#584) -----------------------------------------------------------------

  /**
   * One-way import by the migration tool: an existing (user, base, patient) source is skipped and
   * reported, never overwritten. tokenUrl lands '' — discovered on first need, so the import stays
   * offline. Tokens land verbatim; expiry carries so a still-valid access token keeps working.
   */
  async importLegacy(ctx: ApiContext, sources: (NewSource & { legacyId: string })[]): Promise<SourceImportReport> {
    if (ctx.system === '') throw new ApiError(403, 'legacy import is the migration tool\'s alone');
    const report: SourceImportReport = { imported: [], skippedExisting: [], needsReconnect: [], idMap: {} };
    const existing = new Map((await this.provider.list()).map((s) => [`${s.userId}|${s.fhirBaseUrl}|${s.patient}`, s.id]));
    for (const { legacyId, ...source } of sources) {
      const key = `${source.userId}|${source.fhirBaseUrl}|${source.patient}`;
      const label = `${source.userId}:${source.display}`;
      const held = existing.get(key);
      if (held !== undefined) {
        report.skippedExisting.push(label);
        report.idMap[legacyId] = held;
        continue;
      }
      const added = await this.provider.add({ ...source, tokenUrl: '' });
      existing.set(key, added.id);
      report.idMap[legacyId] = added.id;
      report.imported.push(label);
      if (source.refreshToken === '') report.needsReconnect.push(label);
    }
    return report;
  }

  /** Sources live in the app database, which the backup coordinator copies whole. */
  async backup(): Promise<BackupData> {
    return { manager: this.name, takenAt: new Date().toISOString() };
  }

  async restore(): Promise<void> { /* restored with the app database */ }
}

/**
 * Where a debug probe may go: a path under the source's FHIR base, or an absolute URL under it,
 * returned normalized (undefined when refused), so the source's token is only ever sent where the
 * source's own reads already go.
 *
 * The check is made on the URL as it will be sent, not on the string: WHATWG URL parsing (what
 * guardedFetch does) turns `\` into `/` and resolves `..`, so `Binary/..\..\token` would otherwise
 * pass a string check and land outside the base. So the target is parsed against the base and its
 * origin and path compared; and in the path (before `?`) a backslash, a dot segment, or a
 * percent-encoded dot, slash or backslash is refused outright, since a proxy or server may decode
 * those after the check. The query is left alone: values legitimately carry `%2F`
 * (`ah-practice=Organization%2Fa-1.Practice-1`) and cannot move the request to another path.
 */
export function probeUrl(fhirBaseUrl: string, target: string): string | undefined {
  const t = target.trim();
  if (t === '') return undefined;
  let base: URL;
  try {
    base = new URL(`${fhirBaseUrl.trim().replace(/\/+$/, '')}/`);
  } catch {
    return undefined;
  }
  const absolute = /^https?:\/\//i.test(t);
  if (!absolute && (t.startsWith('/') || t.startsWith('\\'))) return undefined;
  const rawPath = (absolute ? t.replace(/^https?:\/\/[^/?#\\]*/i, '') : t).split(/[?#]/, 1)[0] ?? '';
  if (/\\|%2e|%2f|%5c/i.test(rawPath)) return undefined;
  if (rawPath.split('/').some((seg) => seg === '..' || seg === '.')) return undefined;
  let url: URL;
  try {
    url = new URL(t, base);
  } catch {
    return undefined;
  }
  if (url.protocol !== base.protocol || url.origin !== base.origin || url.username !== '' || url.password !== '') return undefined;
  const basePath = base.pathname.replace(/\/+$/, '');
  if (!(url.pathname === basePath || url.pathname.startsWith(`${basePath}/`))) return undefined;
  url.hash = '';
  return url.href;
}

/**
 * What a debug probe asked for, as the log may name it (yourphr#909: the route, never the ids): the
 * resource type or operation, `/:id` for each further path segment, and `?…` for a query.
 * `DocumentReference?patient=p-1` -> `DocumentReference?…`; `Binary/b-1` -> `Binary/:id`.
 */
export function probeShape(fhirBaseUrl: string, url: string): string {
  let basePath = '';
  let parsed: URL;
  try {
    basePath = new URL(fhirBaseUrl).pathname.replace(/\/+$/, '');
    parsed = new URL(url);
  } catch {
    return '(unparseable)';
  }
  const [first = '', ...rest] = parsed.pathname.slice(basePath.length).split('/').filter((seg) => seg !== '');
  return `${first}${rest.map(() => '/:id').join('')}${parsed.search !== '' ? '?…' : ''}`;
}
