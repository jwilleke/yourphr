/**
 * The assembly (yourphr#582; the last Phase-4 item of yourphr#542): every proven module behind one
 * HTTP layer, one process, in the only order that works —
 *
 *   config -> migrations -> auth (+ bootstrap) -> catalog (+ seed) -> sources/worker -> server
 *
 * Config first because everything reads it; migrations before any store opens for business (their
 * ledger is the schema's truth); bootstrap after auth exists so an empty install gets its admin;
 * seeding after the catalog exists and never clobbering operator edits; the worker last, because
 * it must find everything else standing.
 *
 * Roles (yourphr#597): the admin gate reads `auth_users.role`. The bootstrap account is created
 * 'admin', imported Go accounts carry Go's role, and the migration below translates the earlier
 * "the account named admin is the admin" simplification (yourphr#582) into data for installs that
 * predate the column — so the bootstrap admin keeps working and nobody is silently demoted.
 *
 * openStores() is the first half of that order, factored out so the migration tool (yourphr#586)
 * opens EXACTLY the stores the server opens — same files, same key, same per-user repository seam.
 * A tool with its own idea of where the data lives is how a migration lands in the wrong place and
 * reports success.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { FileConfigProvider } from './framework/providers/FileConfigProvider.js';
import { addColumnWithDefault, type Migration } from './framework/providers/sqlite-migrations.js';
import { AgentTokensManager } from './framework/managers/AgentTokensManager.js';
import { SqliteAgentTokensProvider } from './framework/providers/SqliteAgentTokensProvider.js';
import { HealthManager } from './app/managers/HealthManager.js';
import { healthKeyRefusal } from './app/health/key-required.js';
import { SqlitePhdSamplesProvider } from './app/providers/SqlitePhdSamplesProvider.js';
import { DatabaseManager } from './framework/managers/DatabaseManager.js';
import { SqliteDatabaseProvider } from './framework/providers/SqliteDatabaseProvider.js';
import { UsersManager, BOOTSTRAP_ADMIN_USERNAME } from './framework/managers/UsersManager.js';
import { SessionsManager } from './framework/managers/SessionsManager.js';
import { SqliteCredentialsProvider } from './framework/providers/SqliteCredentialsProvider.js';
import { SqliteUsersProvider } from './framework/providers/SqliteUsersProvider.js';
import { SqliteSessionsProvider } from './framework/providers/SqliteSessionsProvider.js';
import { PasswordAuthProvider } from './framework/providers/PasswordAuthProvider.js';
import { CatalogManager, type CatalogWrite } from './app/managers/CatalogManager.js';
import { SqliteCatalogProvider } from './app/providers/SqliteCatalogProvider.js';
import { Engine } from './framework/Engine.js';
import { ConfigurationManager } from './framework/ConfigurationManager.js';
import { ALLOWED_RANGES_KEY, DENIED_RANGES_KEY, resolveEgressPolicy } from './http/egressPolicy.js';
import type { Transport } from './http/guarded-fetch.js';
import type { EgressPolicy } from './http/ssrf.js';
import { MAINTENANCE_ENABLED_KEY, SettingsManager, coerceToShippedType } from './framework/managers/SettingsManager.js';
import { BackgroundJobManager } from './framework/managers/BackgroundJobManager.js';
import { PolicyManager } from './framework/managers/PolicyManager.js';
export { coerceToShippedType };
import { ApiContext } from './framework/ApiContext.js';
import { RecordsManager } from './app/managers/RecordsManager.js';
import { HISTORY_PER_PERSON_MIGRATION, PGHD_TAG_MIGRATION, RESOURCE_READ_INDEXES_MIGRATION, SEARCH_REFERENCE_INDEX_MIGRATION, SqliteRecordsProvider, TEXT_ROWIDS_MIGRATION, TYPED_LIST_INDEX_MIGRATION } from './app/providers/SqliteRecordsProvider.js';
import { SourcesManager, sourceShape } from './app/managers/SourcesManager.js';
import { JobsManager, backgroundJobShape } from './framework/managers/JobsManager.js';
import { SqliteSourcesProvider } from './app/providers/SqliteSourcesProvider.js';
import { SqliteJobsProvider } from './framework/providers/SqliteJobsProvider.js';
import { NullSourceClientProvider, type BaseSourceClientProvider } from './app/providers/BaseSourceClientProvider.js';
import { NullGlossaryProvider, type BaseGlossaryProvider } from './app/providers/BaseGlossaryProvider.js';
import { GlossaryManager } from './app/managers/GlossaryManager.js';
import { LookupsManager } from './app/managers/LookupsManager.js';
import { NullNpiLookupProvider, type BaseNpiLookupProvider } from './app/providers/BaseNpiLookupProvider.js';
import { DemoManager } from './app/managers/DemoManager.js';
import { SqliteGlossaryCache } from './app/providers/SqliteGlossaryCache.js';
export { sourceShape, backgroundJobShape };
import { EventBus } from './events/index.js';
import { SqliteFavoritesProvider } from './app/providers/SqliteFavoritesProvider.js';
import { AuditManager } from './framework/managers/AuditManager.js';
import { SqliteAuditProvider } from './framework/providers/SqliteAuditProvider.js';
import { EmailManager } from './framework/managers/EmailManager.js';
import { FilterManager } from './framework/managers/FilterManager.js';
import { NotificationManager } from './framework/managers/NotificationManager.js';
import { refuseNetworkFilesystem } from './framework/providers/sqlite-location.js';
import { applyStagedConfig, BackupManager, applyStagedRestore } from './framework/managers/BackupManager.js';
import { applyDemoReset } from './app/providers/demo-reset.js';
import { FilesystemBackupProvider } from './framework/providers/FilesystemBackupProvider.js';
import { NullBackupProvider, type BaseBackupProvider } from './framework/providers/BaseBackupProvider.js';
import { BACKUP_SUFFIXES, STAGED_APP, STAGED_PHD_SAMPLES, STAGED_RECORDS } from './app/providers/sqlite-backup.js';
import { appLog, VALID_LEVELS } from './log/index.js';
import { envNameFor } from './config/index.js';
import { refreshRedactedSecrets } from './log/redact.js';
import { createYourPhrServer, toResourceFhir } from './server.js';
import { JWKS_NONPROD_PATH, JWKS_PATH, loadClientKey, samePublicKey, type ClientKey } from './sources/client-key.js';
import { SqliteFhirRepository } from './SqliteFhirRepository.js';
import { randomBytes } from 'node:crypto';

/**
 * The app-level registry. Module constructors keep their CREATE IF NOT EXISTS as idempotent
 * double-safety; the ledger is still written here so the downgrade refusal has something to stand
 * on from the first boot.
 */
const APP_MIGRATIONS: Migration[] = [
  {
    id: '20260820200000',
    description: 'assembly baseline — module schemas owned by their constructors, ledger established',
    up: () => undefined,
  },
  {
    id: '20260822090000',
    description: 'auth_users.role (yourphr#597) — the admin gate reads a column; the account named admin, which WAS the admin until now, is recorded as one',
    up: (db) => {
      // Frozen pre-role shape: on a fresh database the table does not exist yet (the constructor
      // would create it, with the column, a step later) — create it here so ADD COLUMN has a table.
      db.exec(`CREATE TABLE IF NOT EXISTS auth_users (
        username TEXT PRIMARY KEY,
        password_hash TEXT NOT NULL,
        token_generation INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      )`);
      const columns = (db.pragma('table_info(auth_users)') as { name: string }[]).map((c) => c.name);
      if (!columns.includes('role')) {
        addColumnWithDefault(db, 'auth_users', 'role', 'TEXT', 'user');
      }
      db.exec(`UPDATE auth_users SET role = 'admin' WHERE username = 'admin'`);
    },
  },
  {
    id: '20260822120000',
    description: 'connected_sources.platform_type + environment (yourphr#594) — what the Sources page names and groups by; unknown for rows that predate the columns',
    up: (db) => {
      // Frozen pre-column shape, so ADD COLUMN has a table on a fresh database (the constructor
      // creates it, with the columns, a step later).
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
        last_sync_at INTEGER NOT NULL DEFAULT 0
      )`);
      const columns = (db.pragma('table_info(connected_sources)') as { name: string }[]).map((c) => c.name);
      if (!columns.includes('platform_type')) addColumnWithDefault(db, 'connected_sources', 'platform_type', 'TEXT', '');
      if (!columns.includes('environment')) addColumnWithDefault(db, 'connected_sources', 'environment', 'TEXT', '');
    },
  },
  {
    id: '20260822150000',
    description: 'provider_catalog.platform_type + brand_logo_url + consent_policy + pre_connect_profile (yourphr#603) — what the admin page writes and the connection policy reads',
    up: (db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS provider_catalog (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        display TEXT NOT NULL UNIQUE,
        environment TEXT NOT NULL,
        fhir_base_url TEXT NOT NULL,
        scopes TEXT NOT NULL,
        client_id TEXT NOT NULL DEFAULT '',
        client_secret TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 0,
        authorize_url_override TEXT NOT NULL DEFAULT ''
      )`);
      const columns = (db.pragma('table_info(provider_catalog)') as { name: string }[]).map((c) => c.name);
      for (const column of ['platform_type', 'brand_logo_url', 'consent_policy', 'pre_connect_profile']) {
        if (!columns.includes(column)) addColumnWithDefault(db, 'provider_catalog', column, 'TEXT', '');
      }
    },
  },
  {
    id: '20260828140000',
    description: 'agent_tokens (yourphr#695) — the credentials a patient mints for an agent to read their records with',
    up: (db) => {
      // Frozen shape, as the convention requires: the provider's constructor creates the current
      // table a step later, and this copy must keep describing what it did the day it ran.
      db.exec(`CREATE TABLE IF NOT EXISTS agent_tokens (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        name TEXT NOT NULL,
        hash TEXT NOT NULL UNIQUE,
        prefix TEXT NOT NULL,
        scopes TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        last_used_at TEXT NOT NULL DEFAULT '',
        revoked_at TEXT NOT NULL DEFAULT '',
        revoked_by TEXT NOT NULL DEFAULT '',
        renewals INTEGER NOT NULL DEFAULT 0,
        renewed_from TEXT NOT NULL DEFAULT ''
      )`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_agent_tokens_hash ON agent_tokens(hash)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_agent_tokens_owner ON agent_tokens(owner, created_at DESC)`);
    },
  },
  {
    id: '20260922200000',
    description: 'connected_sources.capability (yourphr#756) — the distilled CapabilityStatement a server published, so a sync asks only for what that server serves',
    up: (db) => {
      // Frozen pre-column shape, so ADD COLUMN has a table on a fresh database (the provider's
      // constructor creates it, with the column, a step later).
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
        last_sync_at INTEGER NOT NULL DEFAULT 0
      )`);
      const columns = (db.pragma('table_info(connected_sources)') as { name: string }[]).map((c) => c.name);
      // '' means never read: an existing source reads its server's statement on its next sync
      // rather than at some migration-time fetch nobody asked for.
      if (!columns.includes('capability')) addColumnWithDefault(db, 'connected_sources', 'capability', 'TEXT', '');
    },
  },
  {
    id: '20260922210000',
    description: 'connected_sources.granted_scopes (yourphr#757) — what the server said it GRANTED, which can be narrower than what the catalog entry requested',
    up: (db) => {
      const columns = (db.pragma('table_info(connected_sources)') as { name: string }[]).map((c) => c.name);
      // '' means the server never stated one; the catalog entry's request then stands, as before.
      if (!columns.includes('granted_scopes')) addColumnWithDefault(db, 'connected_sources', 'granted_scopes', 'TEXT', '');
    },
  },
  {
    id: '20260924120000',
    description: 'sync_jobs.user_id (yourphr#685) — a failure with no connected source still belongs to somebody',
    up: (db) => {
      // sync_jobs is created by its provider, which is constructed AFTER migrations run — so on a
      // fresh database there is nothing to alter, and the CREATE already has the column.
      const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sync_jobs'").get();
      if (!exists) return;
      const columns = (db.pragma('table_info(sync_jobs)') as { name: string }[]).map((c) => c.name);
      // Every existing row HAS a source, and its owner is read through that join as before. The
      // column exists for the rows that cannot: a connection that failed before a source existed.
      if (!columns.includes('user_id')) addColumnWithDefault(db, 'sync_jobs', 'user_id', 'TEXT', '');
    },
  },
  {
    id: '20260928180000',
    description: 'auth_users.email (yourphr#792) — an optional address, so an alert can reach an admin; empty for every existing account',
    up: (db) => {
      const columns = (db.pragma('table_info(auth_users)') as { name: string }[]).map((c) => c.name);
      // '' is "not given": nobody's address is guessed from anything, and escalation skips them.
      if (!columns.includes('email')) addColumnWithDefault(db, 'auth_users', 'email', 'TEXT', '');
    },
  },
  {
    id: '20260930180000',
    description: 'connected-device grants (yourphr#808) — device_grants, device_refresh_spent, and agent_tokens.grant_id tying a key to its grant',
    up: (db) => {
      // Frozen shapes, as the convention requires; the provider's constructor creates the current ones.
      db.exec(`CREATE TABLE IF NOT EXISTS device_grants (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        label TEXT NOT NULL,
        scopes TEXT NOT NULL,
        source_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        ends_at TEXT NOT NULL,
        owner_generation INTEGER NOT NULL,
        last_upload_at TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        status_at TEXT NOT NULL DEFAULT '',
        status_by TEXT NOT NULL DEFAULT '',
        setup_hash TEXT NOT NULL DEFAULT '',
        setup_expires_at TEXT NOT NULL DEFAULT '',
        refresh_hash TEXT NOT NULL DEFAULT '',
        noticed_days TEXT NOT NULL DEFAULT ''
      )`);
      db.exec(`CREATE TABLE IF NOT EXISTS device_refresh_spent (
        hash TEXT PRIMARY KEY,
        grant_id TEXT NOT NULL,
        spent_at TEXT NOT NULL
      )`);
      // agent_tokens exists from 20260828140000. '' = an ordinary agent token, which every existing row is.
      const columns = (db.pragma('table_info(agent_tokens)') as { name: string }[]).map((c) => c.name);
      if (!columns.includes('grant_id')) addColumnWithDefault(db, 'agent_tokens', 'grant_id', 'TEXT', '');
    },
  },
  {
    id: '20261008090000',
    description: 'auth_credentials (yourphr#876) — passkeys and other sign-in credentials, rows signed with YOURPHR_CREDENTIALS_KEY',
    up: (db) => {
      // Frozen copy of the shape at this date; SqliteCredentialsProvider keeps the current one.
      db.exec(`CREATE TABLE IF NOT EXISTS auth_credentials (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        kind TEXT NOT NULL,
        subject TEXT NOT NULL,
        secret TEXT NOT NULL,
        label TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_used_at TEXT,
        sig TEXT NOT NULL DEFAULT '',
        UNIQUE (kind, subject)
      )`);
    },
  },
  {
    id: '20261014120000',
    description: 'auth_users.is_test (yourphr#919, ngdpbase#1805) — a test account holds test data only; 0 for every existing account',
    up: (db) => {
      const columns = (db.pragma('table_info(auth_users)') as { name: string }[]).map((c) => c.name);
      // Every account that exists today is real: nobody is made a test account by an upgrade.
      if (!columns.includes('is_test')) addColumnWithDefault(db, 'auth_users', 'is_test', 'INTEGER', 0);
    },
  },
  {
    id: '20261126120000',
    description: 'auth_sessions (yourphr#814) — a server-side record per signed-in session, so signing out ends it',
    up: (db) => {
      // Frozen copy of the shape at this date; SqliteSessionsProvider keeps the current one. Starts
      // empty: tokens minted before this carry no session id and are refused, so everyone signs in once.
      db.exec(`CREATE TABLE IF NOT EXISTS auth_sessions (
        sid TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        generation INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        cap_at INTEGER NOT NULL
      )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_auth_sessions_username ON auth_sessions(username)');
    },
  },
  {
    id: '20261129120000',
    description: 'provider_catalog.token_auth_method (yourphr#1050) — private_key_jwt or the client-secret rule; \'\' for every existing entry',
    up: (db) => {
      // Every entry that exists today keeps authenticating exactly as it did: '' is the secret rule.
      const columns = (db.pragma('table_info(provider_catalog)') as { name: string }[]).map((c) => c.name);
      if (columns.length > 0 && !columns.includes('token_auth_method')) addColumnWithDefault(db, 'provider_catalog', 'token_auth_method', 'TEXT', '');
    },
  },
  {
    id: '20261201120000',
    description: "auth_users.date_format — the person's Date Format display preference; '' (never chosen, shown as ISO) for every existing account",
    up: (db) => {
      const columns = (db.pragma('table_info(auth_users)') as { name: string }[]).map((c) => c.name);
      if (!columns.includes('date_format')) addColumnWithDefault(db, 'auth_users', 'date_format', 'TEXT', '');
    },
  },
  {
    id: '20261206120000',
    description: "auth_users.last_login and login_count (yourphr#1110) — last successful interactive sign-in and how many; '' and 0 for every existing account",
    up: (db) => {
      const columns = (db.pragma('table_info(auth_users)') as { name: string }[]).map((c) => c.name);
      if (!columns.includes('last_login')) addColumnWithDefault(db, 'auth_users', 'last_login', 'TEXT', '');
      if (!columns.includes('login_count')) addColumnWithDefault(db, 'auth_users', 'login_count', 'INTEGER', 0);
    },
  },
  {
    id: '20261206130000',
    description: "auth_users.full_name (yourphr#1109) — the person's display name; '' (none given, the UI falls back to the username) for every existing account",
    up: (db) => {
      const columns = (db.pragma('table_info(auth_users)') as { name: string }[]).map((c) => c.name);
      if (!columns.includes('full_name')) addColumnWithDefault(db, 'auth_users', 'full_name', 'TEXT', '');
    },
  },
];

/**
 * The records.db registry (yourphr#784) — the PHI store's own ledger, separate from the app
 * database's because it is a separate file under its own schema. Same rules as APP_MIGRATIONS:
 * a migration is a frozen snapshot of intent, never live code. SqliteFhirRepository's constructor
 * keeps its CREATE IF NOT EXISTS; the baseline records that schema so the newer-build refusal has
 * something to stand on from here on, and the re-keying by person and source is the next entry.
 */
const RECORDS_MIGRATIONS: Migration[] = [
  {
    id: '20260927120000',
    description: 'records baseline — resources, resource_history, search_index, search_text as SqliteFhirRepository creates them (v3.8.1); ledger established',
    up: () => undefined,
  },
  HISTORY_PER_PERSON_MIGRATION,
  PGHD_TAG_MIGRATION,
  TEXT_ROWIDS_MIGRATION,
  RESOURCE_READ_INDEXES_MIGRATION,
  SEARCH_REFERENCE_INDEX_MIGRATION,
  TYPED_LIST_INDEX_MIGRATION,
];

/** Everything that owns data, opened the one way the server opens it. */
export interface Stores {
  config: ConfigurationManager;
  /** The app database's handle — the composition root's and the harnesses'; never a route's. */
  db: InstanceType<typeof Database>;
  /** '' when the database is unencrypted. */
  dbKey: string;
  users: UsersManager;
  sessions: SessionsManager;
  /** The one door to the provider catalog (yourphr#613). */
  catalog: CatalogManager;
  /** The one door to connected sources and their sync (yourphr#612). */
  sources: SourcesManager;
  /** The one door to the job history (yourphr#612). */
  jobs: JobsManager;
  /** The per-member event stream the Sources page follows. */
  events: EventBus;
  /** The access log (yourphr#614) — required; refuses to boot unhealthy. */
  audit: AuditManager;
  /** Backups (yourphr#615): schedule, health, staged restore over optional storage. */
  backups: BackupManager;
  /** The composition root (yourphr#608): managers, in validated boot order. */
  engine: Engine;
  /** The one door to records (yourphr#609). */
  records: RecordsManager;
  /** The PHI-storage provider — for the migration tool's verification gate, which reads below the manager on purpose. */
  recordsProvider: SqliteRecordsProvider;
  close: () => Promise<void>;
}

/** The backup-storage provider configuration names: 'filesystem' or 'null' (inert, said so); anything else refuses to boot. */
function backupProviderFor(name: string): BaseBackupProvider {
  if (name === 'filesystem') return new FilesystemBackupProvider(BACKUP_SUFFIXES);
  if (name === 'null') { appLog.warn('backup.storage.provider = null: no backup storage — every backup action will refuse'); return new NullBackupProvider(); }
  throw new Error(`backup.storage.provider: unknown provider '${name}' (filesystem or null)`);
}

/** The audit provider configuration names: only 'sqlite' exists; anything else is a refusal, never a silent Null. */
function auditProviderFor(name: string, db: InstanceType<typeof Database>): SqliteAuditProvider {
  if (name === 'sqlite') return new SqliteAuditProvider(db);
  throw new Error(`audit.provider: unknown provider '${name}' (sqlite) — refusing to boot with auditing off`);
}

/**
 * The glossary lookup (yourphr#640): 'medlineplus' loads the MedlinePlus client; 'null' loads
 * nothing and serves only what is already cached. Optional capability with an inert default —
 * a dynamic import, so an instance bound to 'null' never loads the URL-fetching path at all.
 */
async function glossaryProviderFor(name: string, env: Record<string, string | undefined>, policy: EgressPolicy, transport?: Transport): Promise<BaseGlossaryProvider> {
  if (name === 'null') return new NullGlossaryProvider();
  if (name === 'medlineplus') {
    const { MedlinePlusGlossaryProvider } = await import('./app/providers/MedlinePlusGlossaryProvider.js');
    return new MedlinePlusGlossaryProvider({ policy, transport });
  }
  throw new Error(`glossary.provider: unknown provider '${name}' (medlineplus or null)`);
}

/**
 * The NPI registry lookup (yourphr#774): 'nlm' loads the NLM Clinical Table Search client; 'null'
 * (the shipped default) loads nothing and the practitioner form is plain text. A dynamic import,
 * as for the glossary, so an instance bound to 'null' never loads the fetching path.
 */
async function npiLookupFor(name: string, env: Record<string, string | undefined>, policy: EgressPolicy, transport?: Transport): Promise<BaseNpiLookupProvider> {
  if (name === 'null') return new NullNpiLookupProvider();
  if (name === 'nlm') {
    const { NlmNpiLookupProvider } = await import('./app/providers/NlmNpiLookupProvider.js');
    return new NlmNpiLookupProvider({ policy, transport });
  }
  throw new Error(`lookups.npi.provider: unknown provider '${name}' (nlm or null)`);
}

/**
 * The instance's SMART client key (yourphr#1050), from instance configuration only: the PEM in
 * YOURPHR_SMART_PRIVATE_KEY, or a file named by YOURPHR_SMART_PRIVATE_KEY_FILE (a Docker secret, a
 * mounted Kubernetes Secret, a file on a bare-metal host — the app does not care which). Unset is
 * normal: client-secret and public entries need no key. A key that is set but unusable is logged
 * with its reason — never its content — and left out, so private_key_jwt entries fail clearly at
 * connect while every other provider keeps working.
 */
export function smartClientKeyFrom(config: Pick<ConfigurationManager, 'getString'>, log: (line: string) => void, slot: 'production' | 'nonprod' = 'production'): ClientKey | undefined {
  // The second slot (yourphr#1050) is the non-production key: its own variables, same rules.
  const prefix = slot === 'nonprod' ? 'yourphr.smart.client-key.nonprod' : 'yourphr.smart.client-key';
  const what = slot === 'nonprod' ? 'SMART non-production client key' : 'SMART client key';
  // The variable names an operator actually sets (envNameFor would derive YOURPHR_SMART_CLIENT_KEY_…, which is not one).
  const names = slot === 'nonprod'
    ? { inline: 'YOURPHR_SMART_NONPROD_PRIVATE_KEY', file: 'YOURPHR_SMART_NONPROD_PRIVATE_KEY_FILE' }
    : { inline: 'YOURPHR_SMART_PRIVATE_KEY', file: 'YOURPHR_SMART_PRIVATE_KEY_FILE' };
  const inline = config.getString(`${prefix}.private-key`);
  const file = config.getString(`${prefix}.private-key-file`).trim();
  if (inline === '' && file === '') return undefined;
  if (inline !== '' && file !== '') {
    log(`${what}: both ${names.inline} and ${names.file} are set — set one, not both. No key loaded; private_key_jwt providers will not connect.`);
    return undefined;
  }
  let pem = inline;
  if (file !== '') {
    try {
      pem = readFileSync(file, 'utf8');
    } catch (err) {
      log(`${what}: cannot read ${names.file} (${file}): ${(err as NodeJS.ErrnoException).code ?? 'unreadable'}. No key loaded; private_key_jwt providers will not connect.`);
      return undefined;
    }
  }
  try {
    return loadClientKey(pem, { alg: config.getString(`${prefix}.alg`), kid: config.getString(`${prefix}.kid`) });
  } catch (err) {
    log(`${what}: ${(err as Error).message}. No key loaded; private_key_jwt providers will not connect.`);
    return undefined;
  }
}

/** The source-client provider configuration names: 'smart' loads the SMART client; 'null' loads nothing; anything else refuses to boot. */
/**
 * Both SMART client keys (yourphr#1050): the production key and the optional non-production one. Epic
 * wants a different JWK Set URL for each and different keys behind them, so a non-production key
 * that is the SAME key as the production one is refused (logged, not published); sandbox entries
 * then sign with the production key, as they do when no second key is set.
 */
export function smartClientKeysFrom(config: Pick<ConfigurationManager, 'getString'>, error: (line: string) => void, info: (line: string) => void): { clientKey?: ClientKey; nonProdClientKey?: ClientKey } {
  const clientKey = smartClientKeyFrom(config, error);
  if (clientKey) info(`SMART client key: ${clientKey.alg}, kid ${clientKey.kid} — public JWK Set served at ${JWKS_PATH}`);
  let nonProdClientKey = smartClientKeyFrom(config, error, 'nonprod');
  if (nonProdClientKey && clientKey && samePublicKey(nonProdClientKey, clientKey)) {
    error('SMART non-production client key: it is the same key as the production one. Epic wants separate keys, so it is not used and not published; generate a second key. Non-production entries sign with the production key meanwhile.');
    nonProdClientKey = undefined;
  }
  if (nonProdClientKey) info(`SMART non-production client key: ${nonProdClientKey.alg}, kid ${nonProdClientKey.kid} — public JWK Set served at ${JWKS_NONPROD_PATH}`);
  else if (clientKey) info('SMART client key: no separate non-production key; sandbox private_key_jwt entries sign with the production key. Epic wants a separate non-production key and URL: see docs/deployment/smart-client-key.md');
  return { clientKey, nonProdClientKey };
}

async function sourceClientFor(name: string, env: Record<string, string | undefined>, policy: EgressPolicy, transport?: Transport, clientKey?: ClientKey, nonProdClientKey?: ClientKey): Promise<BaseSourceClientProvider> {
  if (name === 'null') return new NullSourceClientProvider();
  if (name === 'smart') {
    const { SmartSourceClientProvider } = await import('./app/providers/SmartSourceClientProvider.js');
    return new SmartSourceClientProvider({ policy, transport, clientKey, nonProdClientKey });
  }
  throw new Error(`sources.client.provider: unknown provider '${name}' (smart or null)`);
}

/**
 * `startup` (yourphr#887): only the SERVER starting may apply the steps that replace database files —
 * a staged restore, its staged settings, and the demo reset. Every CLI tool (reset-password, migrate,
 * compact, reindex) opens the same stores, often beside a running server; replacing files under it
 * leaves the server on deleted inodes and its view diverged from the disk. Off unless asked for.
 */
/**
 * Whether health may turn on (yourphr#991): only with the database key set, so raw readings and
 * their daily Observations are never stored unlocked. A wanted-but-refused switch is logged once,
 * at boot, without the key's value.
 */
export function healthAllowed(wanted: boolean, databaseKey: string, log: (line: string) => void): boolean {
  if (!wanted) return false;
  if (databaseKey !== '') return true;
  log(healthKeyRefusal());
  return false;
}

/**
 * `options.transport` (yourphr#899) is a TEST SEAM: how outbound requests are carried, so a harness can
 * reach its fake servers by name without any switch on the guard. It is a parameter only a caller in code
 * can pass — nothing in configuration or the environment selects it, and the shipped entry points
 * (`src/server`, the CLI tools) never do.
 */
export async function openStores(dataDir: string, env: Record<string, string | undefined> = process.env, options: { startup?: boolean; transport?: Transport } = {}): Promise<Stores> {
  // 1. Config — everything below reads it, so the engine and its first manager come first.
  // The configuration capability is the BOOTSTRAP LAYER (yourphr#621): the one capability NOT
  // selected by configuration, because it is what reads configuration. The composition root picks
  // its provider here, alongside the data directory and the database key.
  const engine = new Engine();
  const config = new ConfigurationManager(engine, new FileConfigProvider(dataDir), { env, log: (line) => appLog.info(line) });
  engine.register('configuration', config);
  // yourphr#473 — reported, not dropped; yourphr#625 — and with a did-you-mean where one fits.
  const unknown = config.unknownKeyReport();
  if (unknown.length > 0) {
    appLog.warn(`config: keys with no effect: ${unknown.join(', ')}`);
  }
  // The start-up level (yourphr.log.level); Admin -> Logs changes it until the next restart.
  try {
    const level = appLog.setLevel(config.getString('yourphr.log.level') || 'info');
    if (level !== 'info') appLog.info(`log level: ${level}`);
  } catch (err) {
    appLog.warn(`log level: ${(err as Error).message}; staying at info`);
  }

  // Now that configuration resolves, teach the logger which values must never appear in a line
  // (yourphr#638). This has to happen HERE and not in src/log: that module imports nothing, which
  // is what keeps it importable by ConfigurationManager itself. Skips are reported rather than
  // silent — a secret key that contributes no redaction is a key whose secret is still loggable,
  // and 'too-short' additionally means the value is weak enough to corrupt unrelated output.
  {
    const { active, skipped } = refreshRedactedSecrets(config);
    appLog.info(`log redaction: ${active} secret value(s) will be struck from log lines`);
    for (const s of skipped) {
      if (s.reason === 'unset' || s.reason === 'empty') continue; // not set on this instance; nothing to leak
      appLog.warn(`log redaction: ${s.key} is not redacted (${s.reason}) — a value that reaches a log line will be readable`);
    }
  }

  // 2. The app database + migrations before anything opens for business.
  const dbKey = config.getString('yourphr.database.encryption.key');
  const engineRef = (): Engine => engine;
  // Where the two databases live is decided in the configuration files, composed from a storage
  // root, not computed here (yourphr#626). Both belong on the FAST root: these run in WAL mode,
  // which needs shared memory and is unsupported on a network filesystem. That is NOT enforced
  // here — checking the declared root would catch a mistake nobody makes while staying silent on
  // a data directory pointed straight at a NAS, which is the likely one. The real check stats the
  // resolved path's filesystem and is yourphr#628.
  const appDbPath = config.getString('yourphr.database.location');
  const recordsDbPath = config.getString('yourphr.records.location');
  // Raw connected-device samples (yourphr#805, #314). Placed and backed up always; opened only when health is on.
  const phdSamplesDbPath = config.getString('yourphr.phd-samples.location');
  // yourphr#628: neither database may resolve onto NFS/SMB — checked where they will ACTUALLY live,
  // before the staged-restore swap or any open. The backup destination is not a database and is
  // never checked: it is meant to be on the NAS.
  for (const file of [appDbPath, recordsDbPath, phdSamplesDbPath]) refuseNetworkFilesystem(file);
  if (options.startup) {
    // yourphr#602: a staged restore lands before anything opens. Staging writes beside the records
    // database (SqliteRecordsProvider.stageRestore), so that is where the staged files are read from,
    // and each lands on its database's REAL path (yourphr#866). Records and accounts are applied
    // together or not at all; the device samples are staged only when the backup carries them.
    applyStagedRestore(dirname(recordsDbPath), [[STAGED_RECORDS, recordsDbPath], [STAGED_APP, appDbPath], [STAGED_PHD_SAMPLES, phdSamplesDbPath]], (line) => appLog.info(line), [STAGED_RECORDS, STAGED_APP]);
    await applyStagedConfig(dataDir, config, (line) => appLog.info(line)); // yourphr#631: and its settings with it
    // The demo reset (yourphr#645), after an operator's explicit restore and before anything opens:
    // an operator asking for a specific database must beat the demo's automatic one. Refuses unless
    // armed AND proven — see src/app/providers/demo-reset.ts for what it proves and why it refuses.
    applyDemoReset({
      appDbPath,
      recordsDbPath,
      baselineDir: config.getString('yourphr.demo.baseline.dir'),
      demoEnabled: config.getBool('yourphr.demo.enabled'),
      resetOnRestart: config.getBool('yourphr.demo.reset-on-restart'),
      databaseKey: dbKey,
      // Every account a demo is allowed to hold: the shared patient account, the read-only admin tour
      // (yourphr#644 — omitted at first, which refused the reset on every demo that enables it), and
      // the bootstrap admin. Anything else and the reset refuses, which is the point.
      allowedAccounts: [
        config.getString('yourphr.demo.username'),
        config.getString('yourphr.demo.admin.username'),
        BOOTSTRAP_ADMIN_USERNAME,
      ],
      // The operator's account survives every reset (yourphr#886): password, role and passkeys.
      keepAccounts: [BOOTSTRAP_ADMIN_USERNAME],
      log: (line) => appLog.warn(line),
    });
  }
  // The app database's one connection is the engine's (yourphr#617): opened and migrated by its
  // provider before any sibling provider is built over it; closed last at shutdown.
  const database = new DatabaseManager(engine, new SqliteDatabaseProvider(appDbPath, dbKey, APP_MIGRATIONS));
  const db = database.handle;

  // 4. Catalog and 5. sources + per-user repositories — the same seam the HTTP layer and worker share.
  // 3. Accounts and sessions as managers over providers (yourphr#611): user storage in the app
  // database, passwords by the scrypt provider, the factor list from configuration.
  const users = new UsersManager(engineRef(), new SqliteUsersProvider(db), new PasswordAuthProvider(), { log: (line) => appLog.info(line) });
  const sessions = new SessionsManager(engineRef(), [new PasswordAuthProvider()], {
    // yourphr#814: a record per session in the encrypted app database, so signing out ends it.
    store: new SqliteSessionsProvider(db),
    // yourphr#815: the persisted key bootstrap-env guarantees, so a restart keeps everyone signed in.
    // Empty only where nothing ran the bootstrap (the harnesses, which pass their own env).
    sessionKey: config.getString('yourphr.auth.session.secret') !== '' ? Buffer.from(config.getString('yourphr.auth.session.secret'), 'utf8') : randomBytes(32),
    session: { slidingSeconds: config.getInt('yourphr.auth.session.sliding-seconds'), absoluteSeconds: config.getInt('yourphr.auth.session.absolute-seconds') },
    throttle: { maxFailures: config.getInt('yourphr.auth.throttle.max-failures'), windowSeconds: config.getInt('yourphr.auth.throttle.window-seconds') },
    trustedProxies: config.getStringList('yourphr.auth.trusted-proxies'),
    factors: config.getStringList('yourphr.auth.factors'),
    log: (line) => appLog.warn(line),
    // yourphr#876: the credentials store, open only with its signing key (generated into .env by
    // start, as ngdpbase does NGDPBASE_CREDENTIALS_KEY); without it there are no passkeys.
    ...(config.getString('yourphr.auth.credentials.key') !== '' ? { credentials: new SqliteCredentialsProvider(db, config.getString('yourphr.auth.credentials.key')) } : {}),
    // Read on every use (yourphr#883): saving these in Admin → Configuration takes effect without a restart.
    passkey: () => ({ enabled: config.getBool('yourphr.auth.passkey.enabled'), baseUrl: config.getString('yourphr.application.base-url'), rpName: config.getString('yourphr.web.environment-name') }),
  });
  // 6. The engine: managers in validated dependency order (yourphr#608). Configuration first,
  // then Records over the PHI-storage provider. The other stores join as their own children land.
  const recordsProvider = new SqliteRecordsProvider(recordsDbPath, dbKey === '' ? undefined : dbKey, RECORDS_MIGRATIONS);
  engine.register('policy', new PolicyManager(engine, (line) => appLog.info(line))); // yourphr#623: roles and permissions from the merged configuration
  engine.register('filters', new FilterManager(engine, (line) => appLog.info(line))); // yourphr#775: one markdown pipeline, save and render
  engine.register('settings', new SettingsManager(engine, { log: (line) => appLog.info(line), dataDir })); // yourphr#618, #619
  engine.register('email', new EmailManager(engine, (line) => appLog.info(line))); // yourphr#536: outbound mail, off until an admin turns it on
  engine.register('notifications', new NotificationManager(engine, (line) => appLog.info(line))); // yourphr#793: banners, and email escalation through the mail manager
  // yourphr#856: ngdpbase's job runner — the search index rebuild and the integrity check run on it.
  engine.register('backgroundJobs', new BackgroundJobManager(engine, (line) => appLog.info(line)));
  engine.register('database', database);
  // Audit (yourphr#614) is REQUIRED: a provider this stack does not have, or one that is not healthy, refuses the boot.
  engine.register('audit', new AuditManager(engine, auditProviderFor(config.getString('yourphr.audit.provider'), db)));
  engine.register('users', users);
  engine.register('sessions', sessions);
  // yourphr#695: after sessions, because an agent token is an alternative to one rather than a
  // replacement for it — the bearer path tries a session first and falls through to here.
  engine.register('agentTokens', new AgentTokensManager(engine, new SqliteAgentTokensProvider(db)));
  const recordsManager = new RecordsManager(engine, recordsProvider, new SqliteFavoritesProvider(db));
  engine.register('records', recordsManager);
  // yourphr#314: the sample file is created when health is turned on, and not before. With health
  // off, a file left from when it was on still belongs to its accounts: the manager is registered
  // (every health route stays absent) so deleting an account deletes its samples, and the file is
  // opened only for that. Device uploads are a second switch, off by default.
  // yourphr#991: no unlocked fallback. Wearable readings are written while the patient is signed
  // out, under the database key; with that key empty they would land in the clear, so health stays
  // off (every route absent, no samples file created) and the operator is told why.
  const healthEnabled = healthAllowed(config.getBool('yourphr.health.enabled'), dbKey, (line) => appLog.error(line));
  if (healthEnabled || existsSync(phdSamplesDbPath)) {
    const openSamples = (): SqlitePhdSamplesProvider => new SqlitePhdSamplesProvider(phdSamplesDbPath, dbKey);
    engine.register('health', new HealthManager(engine, healthEnabled ? openSamples() : openSamples, {
      enabled: healthEnabled,
      deviceIntake: config.getBool('yourphr.health.device-intake.enabled'),
    }));
  }
  // Backups (yourphr#615): the coordinator over OPTIONAL storage; the records door is the exporter.
  engine.register('backups', new BackupManager(engine, backupProviderFor(config.getString('yourphr.backup.storage.provider')), { dataDir, exporter: recordsManager, alsoExport: [{ file: appDbPath, key: dbKey }, { file: phdSamplesDbPath, key: dbKey, optional: true }] }));
  // 7. Jobs and Sources (yourphr#612): the source client is an OPTIONAL capability — bound by
  // configuration, loaded only when configured, inert (and said so) when not.
  const events = new EventBus();
  engine.register('jobs', new JobsManager(engine, new SqliteJobsProvider(db)));
  // The SMART client key (yourphr#1050): optional, instance configuration only; its public half is /.well-known/jwks.json.
  const { clientKey, nonProdClientKey } = smartClientKeysFrom(config, (line) => appLog.error(line), (line) => appLog.info(line));
  // The outbound guard's operator policy (yourphr#897), resolved ONCE here and handed to everything that
  // fetches. A contradiction is a log line and never stops the boot; a malformed range is said loudly,
  // because a dropped DENY fails open.
  const egress = resolveEgressPolicy((key) => config.getStringList(key));
  for (const conflict of egress.conflicts) appLog.warn(`egress policy: ${conflict}`);
  if (egress.malformed.length > 0) appLog.error(`egress policy: ${egress.malformed.length} range(s) are not valid CIDR and were ignored: ${egress.malformed.map((r) => `'${r}'`).join(', ')} — fix ${ALLOWED_RANGES_KEY} / ${DENIED_RANGES_KEY} on Admin -> Configuration`);
  const egressPolicy = egress.policy;
  const sourceClient = await sourceClientFor(config.getString('yourphr.sources.client.provider'), env, egressPolicy, options.transport, clientKey, nonProdClientKey);
  // Upload converters (yourphr#735): C-CDA through the fhir-converter sidecar. Its settings are
  // read per call, so an operator setting the address on Admin -> Configuration needs no restart.
  const { CdaSidecarConverterProvider, CDA_SETTING_KEYS } = await import('./app/providers/CdaSidecarConverterProvider.js');
  const cdaConverter = new CdaSidecarConverterProvider(() => ({
    enabled: config.getBool(CDA_SETTING_KEYS.enabled),
    url: config.getString(CDA_SETTING_KEYS.url),
    timeoutSeconds: config.getInt(CDA_SETTING_KEYS.timeoutSeconds),
  }));
  // PDF, DICOM and images kept as documents (yourphr#737): no service needed, only a size cap.
  const { DocumentFileConverterProvider, DOCUMENT_MAX_BYTES_KEY } = await import('./app/providers/DocumentFileConverterProvider.js');
  const documentConverter = new DocumentFileConverterProvider(() => config.getInt(DOCUMENT_MAX_BYTES_KEY));
  engine.register('sources', new SourcesManager(engine, new SqliteSourcesProvider(db), sourceClient, {
    maxPages: config.getInt('yourphr.sync.max-pages'),
    maxPagesPerSync: config.getInt('yourphr.sync.max-pages-per-sync'),
    maxDocumentsPerSync: config.getInt('yourphr.sync.max-documents-per-sync'),
    maxDocumentBytes: config.getInt('yourphr.sync.max-document-bytes'),
    maxDocumentSeconds: config.getInt('yourphr.sync.max-document-seconds'),
    events,
    log: (line) => appLog.info(line),
    debug: (line) => appLog.debug(line),
    debugProbes: () => config.getBool('yourphr.debug.source-probe.enabled'),
    converters: [cdaConverter, documentConverter],
  }));
  // 8. Catalog (yourphr#613): what the instance can connect to; connects through Sources and the same client.
  // The SMART OAuth relay (yourphr#700): derives redirect_uri and polls the authorization code
  // home, so provider connect completes without this instance being publicly reachable.
  const { RelayProvider } = await import('./app/providers/RelayProvider.js');
  const { OutboundHttp } = await import('./http/index.js');
  const relay = new RelayProvider(engine, new OutboundHttp({ policy: egressPolicy, transport: options.transport }));
  engine.register('catalog', new CatalogManager(engine, new SqliteCatalogProvider(db), sourceClient, { policy: egressPolicy, log: (line) => appLog.warn(line), relay, clientKey, nonProdClientKey }));
  // The glossary (yourphr#640): plain-language explanations of coded values, cached locally.
  engine.register('glossary', new GlossaryManager(engine, await glossaryProviderFor(config.getString('yourphr.glossary.provider'), env, egressPolicy, options.transport), new SqliteGlossaryCache(db), (line) => appLog.info(line)));
  // Reference lookups for the patient's forms (yourphr#774), asked by the server, never the browser.
  engine.register('lookups', new LookupsManager(engine, await npiLookupFor(config.getString('yourphr.lookups.npi.provider'), env, egressPolicy, options.transport), (line) => appLog.info(line)));
  // Demo mode (yourphr#643): inert unless this instance opted in. Registered always, so the
  // connect guard is a manager call rather than an `if` at every door that could forget one.
  engine.register('demo', new DemoManager(engine, (line) => appLog.info(line)));
  await engine.initialize();
  appLog.info(`engine: ${engine.registered.join(' -> ')}`);
  // yourphr#1018: daily HRV Observations for samples synced before #1016. Once, recorded in phd-samples.db.
  if (engine.has('health')) await engine.managers.health.backfillHrvDailyRollups();
  const { records, sources, jobs, catalog, audit, backups } = engine.managers;
  // The Records manager names a source for the records that carry its id — asked of the Sources door.
  records.sourceDisplay = (sourceId) => sources.displayOf(sourceId);
  records.log = (line) => appLog.info(line);
  // yourphr#713: detected at boot, never rebuilt at boot — a rebuild takes ~48s per 20k records and
  // would hold the health probe hostage. The admin's Database card offers the rebuild.
  const index = records.searchIndexStatus();
  await records.noticeIfSearchIndexStale();
  // yourphr#919: sources whose kind does not match their account's test-account flag.
  if (engine.has('sources')) await engine.managers.sources.noticeTestAccountMismatches();
  // yourphr#870: a catalog of SMART providers with no relay to complete a connect — said at boot,
  // not discovered when a patient presses Connect. The server's boot only; CLI tools stay quiet.
  if (options.startup) await catalog.noticeRelayReadiness();
  if (options.startup) await catalog.noticeClientSecrets(true);
  // yourphr#869: with maintenance off, no stored maintenance notice may stand — they say what was
  // true when written, and an "on" one left behind told every member the system was down.
  if (!config.getBool(MAINTENANCE_ENABLED_KEY) && engine.has('notifications')) await engine.managers.notifications.clearMaintenanceNotices();
  if (index.stale) appLog.warn(`search index: built by derivation ${index.builtWith}, this build uses ${index.current} — records stored before the upgrade are not findable by everything they say. Rebuild it from Admin -> Database, or run \`yourphr reindex\` with the server stopped`);

  return {
    config, db, dbKey, users, sessions, catalog, sources, jobs, events, audit, backups, engine, records, recordsProvider,
    close: async () => {
      await engine.shutdown(); // the database manager closes the connection, last
    },
  };
}

export interface App {
  server: ReturnType<typeof createYourPhrServer>;
  engine: Engine;
  config: ConfigurationManager;
  users: UsersManager;
  sessions: SessionsManager;
  catalog: CatalogManager;
  sources: SourcesManager;
  jobs: JobsManager;
  audit: AuditManager;
  backups: BackupManager;
  bootstrapPasswordFile?: string;
  syncNow: (now?: number) => Promise<unknown>;
  backupNow: () => Promise<unknown>;
  close: () => Promise<void>;
}

export async function assembleApp(dataDir: string, options: { seeds?: CatalogWrite[]; env?: Record<string, string | undefined>; workerIntervalMs?: number; webDir?: string; version?: string; transport?: Transport } = {}): Promise<App> {
  const stores = await openStores(dataDir, options.env ?? process.env, { startup: true, transport: options.transport });
  const { config, users, sessions, catalog, sources, audit, backups, engine, records, events } = stores;
  /** The worker and the migration tool act for an account as a named system principal. */
  const systemCtx = (name: string, username: string): ApiContext => ApiContext.system(name, username, engine);

  // Bootstrap the first admin on an empty install — after the managers exist, before anything serves.
  const bootstrap = await users.bootstrapAdmin(dataDir);
  // ngdpbase's warning: `admin` was missing among existing accounts and has been recreated (yourphr#886).
  if (bootstrap.others) appLog.warn(`no 'admin' account among ${bootstrap.others} existing account(s) — recreated it; its password is in ${bootstrap.passwordFile} (mode 0600)`);

  // The demo credential (yourphr#643): generated here, so a public demo's one-click entrance works
  // on a fresh instance with nobody choosing a password. Idempotent, and does nothing at all when
  // demo mode is off. Never fatal — a demo with no way in is a log line, not a refused startup.
  // yourphr#919: marking the demo account a test account settles the mismatch the boot check just
  // raised for its sandbox source, so the check runs again rather than leaving the notice standing.
  if ((await engine.managers.demo.provision()).markedTest && engine.has('sources')) await sources.noticeTestAccountMismatches();

  // Provision-then-preserve.
  if (options.seeds) {
    await catalog.seed(options.seeds);
  }
  // The first administrator and optional seeds arrive after the initial startup check.
  await catalog.refreshClientSecretNotices();

  // The worker: the Sources manager's pass, on the configured interval.
  const timer = options.workerIntervalMs
    // Not while in maintenance mode (yourphr#714): the operator is working on the records, and a
    // sync pass writing into a store mid-rebuild is exactly what maintenance is there to prevent.
    ? setInterval(() => { if (!config.getBool(MAINTENANCE_ENABLED_KEY)) void sources.pass(); }, options.workerIntervalMs)
    : undefined;
  timer?.unref?.();

  const scheduler = ApiContext.system('scheduler', 'scheduler', engine);
  const backupNow = () => backups.backupNow(scheduler);
  // The scheduler (yourphr#602): once a minute, is a backup due? Outcome recorded by backupNow.
  let lastScheduledMinute: string | undefined;
  const scheduleTimer = options.workerIntervalMs === undefined ? undefined : setInterval(() => {
    const now = new Date();
    if (!backups.due(now, lastScheduledMinute)) return;
    lastScheduledMinute = now.toISOString().slice(0, 16);
    backupNow().then(
      (r) => appLog.info(`scheduled backup written: ${r.file} (${r.sizeBytes} bytes)`),
      (err: Error) => appLog.error(`scheduled backup failed: ${err.message}`)
    );
  }, 60_000);
  scheduleTimer?.unref?.();
  // Stale-backup alerts (yourphr#789): at start, then hourly — admins hear that backups stopped
  // without having to open the Database page. Same gate as the scheduler: a harness that drives
  // the app without a worker gets neither.
  const checkBackupAlerts = () => backups.checkAlerts().then(
    (a) => { if (a?.notificationId) appLog.warn(`backup alert raised (${a.kind}): ${a.title}`); },
    (err: Error) => appLog.error(`backup alert check failed: ${err.message}`)
  );
  // Connected devices (yourphr#808, #809), on the same hourly beat: end-of-term reminders, and
  // pausing any silent past yourphr.devices.inactive-after-days.
  const remindDevices = () => engine.managers.agentTokens.remindEndingDevices().then(
    (sent) => { if (sent) appLog.info(`devices: sent ${sent} end-of-term reminder(s)`); },
    (err: Error) => appLog.error(`device reminder check failed: ${err.message}`)
  );
  const checkInactiveDevices = () => engine.managers.agentTokens.suspendInactiveDevices().then(
    (paused) => { if (paused.length) appLog.info(`devices: paused ${paused.length} inactive device permission(s)`); },
    (err: Error) => appLog.error(`device inactivity check failed: ${err.message}`)
  );
  // The records file's integrity check (yourphr#856): at start, then once a day, on a worker thread
  // so it never stalls a request. A failure notifies the admins; a pass is shown on Admin -> Database.
  const checkIntegrityIfDue = () => {
    const last = records.lastIntegrityCheckAt();
    if (last && Date.now() - last.getTime() < 24 * 3_600_000) return;
    records.startIntegrityCheck(scheduler);
  };
  const hourly = () => { void checkBackupAlerts(); void remindDevices(); void checkInactiveDevices(); checkIntegrityIfDue(); };
  const alertTimer = options.workerIntervalMs === undefined ? undefined : setInterval(hourly, 3_600_000);
  alertTimer?.unref?.();
  if (alertTimer) hourly();

  const server = createYourPhrServer({
    engine,
    auth: { cookieMaxAgeSeconds: config.getInt('yourphr.auth.session.absolute-seconds'), secureCookies: config.getBool('yourphr.web.secure-cookies') },
    webDir: options.webDir,
    version: options.version,
    jwks: catalog.publicJwks(),
    jwksNonProd: catalog.publicJwksNonProd(),
  });

  return {
    server,
    engine,
    config,
    users,
    sessions,
    catalog,
    sources,
    jobs: stores.jobs,
    audit,
    backups,
    bootstrapPasswordFile: bootstrap.passwordFile,
    syncNow: (now?: number) => sources.pass(now),
    backupNow,
    close: async () => {
      if (timer) clearInterval(timer);
      if (scheduleTimer) clearInterval(scheduleTimer);
      if (alertTimer) clearInterval(alertTimer);
      server.close();
      await stores.close();
    },
  };
}
