/**
 * A restored backup brings phr's records back (jwilleke/yourphr#1129, epic #958).
 *
 * phr writes no backup code: ngdpbase's BackupManager backs up every declared
 * add-on database (ngdpbase#1723, #1860), and DatabaseManager stages the
 * restore for the next start. This test runs that real core path over phr's
 * real store and manager, shaped like ngdpbase's
 * `BackupManager.siteRestore.test.ts` and `DatabaseManager.backup.test.ts`:
 * real managers, real files, a real encrypted SQLite file, each test in its
 * own temp directory. Synthetic records only.
 *
 * Core's managers are loaded from the compiled copy inside
 * @jwilleke/ngdpbase-types, by file path: the package exports only its types
 * and `/testing`, and phr never imports core's code in its own sources.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { buildAddonHost } from '@jwilleke/ngdpbase-types/testing';
import type { Decision, PermissionSubject } from '@jwilleke/ngdpbase-types';
import { openPhrStore } from '../managers/PhrRecordStore.js';
import { PhrManager, type PhrCaller } from '../managers/PhrManager.js';

const defaults = JSON.parse(fs.readFileSync(new URL('../config/default-config.json', import.meta.url), 'utf8')) as Record<string, unknown>;

// Core's managers. By default the compiled copy inside the types package. That copy ships without core's
// backup worker files (sqliteBackupWorker.js, backupVerifyWorker.js), so a backup cannot run from it
// (jwilleke/ngdpbase#2725). NGDPBASE_DIST=<a core build's dist/src folder> runs the same test over a full build.
const typesRoot = path.dirname(createRequire(import.meta.url).resolve('@jwilleke/ngdpbase-types/package.json'));
const coreSource = process.env.NGDPBASE_DIST;
const coreRoot = coreSource ?? path.join(typesRoot, 'lib', 'src');
// Node's own loader (require of an ES module), not vitest's: core resolves its providers by relative path at run time.
const nodeRequire = createRequire(import.meta.url);
const core = async <T>(file: string): Promise<T> => nodeRequire(path.join(coreRoot, file)) as T;
const workersShipped = Boolean(coreSource) || fs.existsSync(path.join(coreRoot, 'providers', 'sqliteBackupWorker.js'));

interface StoppableManager { initialize(): Promise<void>; shutdown(): Promise<void> }
interface DatabaseManagerLike extends StoppableManager { openAddonDatabase<T>(owner: string, options: { migrations: unknown[]; ledgerTable: string }): T; isEnabled(): boolean }
interface BackupManagerLike extends StoppableManager {
  createBackup(ctx: unknown, options?: { filename?: string }): Promise<string>;
  restoreFromFile(ctx: unknown, file: string): Promise<{ success: string[]; failed: unknown[] }>;
  reportRestoreAtBoot(): Promise<void>;
}
type Ctor<T> = new (engine: unknown) => T;

const ADMIN = { username: 'admin', roles: ['admin'], isAuthenticated: true, ipAddress: '203.0.113.7' };
const DATABASE_KEY_ENV = 'NGDPBASE_DATABASE_KEY';
const BACKUP_KEY_ENV = 'NGDPBASE_BACKUP_KEY';

const allowAll = async (): Promise<Decision> => ({ permit: true, applicable: true, reason: 'test-allow', policyIds: [] });
const caller = (username: string): PhrCaller => ({
  subject: { username, roles: ['reader'], isAuthenticated: true } as unknown as PermissionSubject,
  ipAddress: '127.0.0.1',
  enforceDeny: async (p: string) => { throw new Error(`refused ${p}`); }
});
const observation = (id: string, text: string) => ({ resourceType: 'Observation', id, code: { text }, effectiveDateTime: '2024-01-15' });

// Skipped, and said so, until core's package ships the workers (jwilleke/ngdpbase#2725).
describe.skipIf(!workersShipped)('a restored backup brings phr back (yourphr#1129)', { timeout: 60_000 }, () => {
  let dir: string;
  let notifications: Array<{ level: string; title: string; message: string }>;
  const saved = { db: process.env[DATABASE_KEY_ENV], backup: process.env[BACKUP_KEY_ENV] };

  interface Site { database: DatabaseManagerLike; backup: BackupManagerLike; phr: PhrManager; audit: Array<Record<string, unknown>> }

  /** One start of the site: core's database and backup managers, then phr's store and manager over them. */
  async function start(): Promise<Site> {
    const { default: DatabaseManager } = await core<{ default: Ctor<DatabaseManagerLike> }>('managers/DatabaseManager.js');
    const { default: BackupManager } = await core<{ default: Ctor<BackupManagerLike> }>('managers/BackupManager.js');
    const props: Record<string, unknown> = { 'ngdpbase.database.provider': 'sqlite', 'ngdpbase.database.file': path.join(dir, 'ngdpbase.db'), 'ngdpbase.backup.max-backups': 10 };
    // The declaration is phr's own, read from its shipped defaults: a change there fails this test.
    const declaration = defaults['ngdpbase.addons.phr.database'] as { owner: string; ledgerTable: string; encrypt: string };
    const resolved: Record<string, string> = {
      'ngdpbase.backup.directory': path.join(dir, 'backups'),
      'ngdpbase.backup.restore-manifest': path.join(dir, 'site-restore.json'),
      'ngdpbase.backup.health-file': path.join(dir, 'backup-health.json'),
      'ngdpbase.database.file': path.join(dir, 'ngdpbase.db')
    };
    const configManager = {
      getProperty: (key: string, def: unknown) => (key in props ? props[key] : def),
      getResolvedDataPath: (key: string, def: string) => resolved[key] ?? path.join(dir, path.basename(def)),
      getAddonDatabaseDeclarations: () => [{ ...declaration, declaredBy: 'phr', enabled: true }],
      getInstanceDataFolder: () => dir,
      setProperty: async () => undefined
    };
    const audit: Array<Record<string, unknown>> = [];
    const managers: Record<string, unknown> = {
      ConfigurationManager: configManager,
      NotificationManager: { notifyAdmins: async (n: { level: string; title: string; message: string }) => { notifications.push(n); return 'id'; } },
      AuditManager: { logAuditEvent: async (e: Record<string, unknown>) => { audit.push(e); return 'id'; }, flushAuditQueue: async () => undefined }
    };
    const engine = {
      getManager: (n: string) => managers[n] ?? null,
      // Core's maintenance door (#1892): this test fails when a database does not open, so it only records.
      maintenance: { enter: (reason: string) => { throw new Error(`site entered maintenance mode: ${reason}`); } },
      blockConfiguration: () => undefined,
      getRegisteredManagers: () => Object.keys(managers).filter((n) => !['ConfigurationManager', 'NotificationManager', 'AuditManager'].includes(n))
    };
    const database = new DatabaseManager(engine);
    managers.DatabaseManager = database;
    await database.initialize();
    const backup = new BackupManager(engine);
    managers.BackupManager = backup;
    await backup.initialize();
    await backup.reportRestoreAtBoot();

    // phr's own path to its database, as register() takes it.
    const store = openPhrStore(database as never);
    const host = buildAddonHost('phr', defaults);
    const sink = { logAuditEvent: async (e: Record<string, unknown>) => { audit.push(e); return 'id'; }, flushAuditQueue: async () => {} };
    const phr = new PhrManager({
      store, decide: allowAll, recordAudit: (e) => host.recordAuditEvent(sink, e), host, optedIn: async () => null,
      identityOf: async (c) => `urn:test:${c.username}`, usernameOf: async (id) => id.replace('urn:test:', '')
    });
    return { database, backup, phr, audit };
  }

  const stop = async (site: Site): Promise<void> => { await site.backup.shutdown(); await site.database.shutdown(); };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phr-1129-'));
    notifications = [];
    process.env[DATABASE_KEY_ENV] = 'database-key-not-a-secret';
    process.env[BACKUP_KEY_ENV] = 'backup-key-not-a-secret';
  });
  afterEach(() => {
    for (const [env, value] of [[DATABASE_KEY_ENV, saved.db], [BACKUP_KEY_ENV, saved.backup]] as const) {
      if (value === undefined) delete process.env[env]; else process.env[env] = value;
    }
    // Only this test's own temp directory.
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** What the site holds when it is backed up: records for two users, a note, an edit, a search hit. */
  async function seed(site: Site): Promise<void> {
    const alice = caller('alice');
    await site.phr.write(alice, observation('o1', 'Hemoglobin A1c'), 'folder');
    await site.phr.write(alice, observation('o2', 'Glucose'), 'folder');
    await site.phr.write(alice, observation('o2', 'Glucose fasting'), 'folder');
    await site.phr.write(alice, { resourceType: 'Condition', id: 'c1', code: { text: 'Prediabetes' } }, 'folder');
    await site.phr.addNote(alice, { resourceType: 'Condition', id: 'c1' }, 'ask about diet at the next visit');
    await site.phr.write(caller('bob'), observation('o9', 'Cholesterol'), 'folder');
  }

  /** What happens after the backup: a restore has something to undo. */
  async function change(site: Site): Promise<void> {
    const alice = caller('alice');
    await site.phr.write(alice, observation('o3', 'Hemoglobin later'), 'folder');
    await site.phr.remove(alice, 'Observation', 'o1');
    await site.phr.addNote(alice, { resourceType: 'Condition', id: 'c1' }, 'a note written after the backup');
  }

  const texts = (notes: Map<string, unknown[]>): string[] =>
    [...notes.values()].flat().map((r) => JSON.stringify(r)).sort();

  it('brings back records, notes, history and search, and drops what came after the backup', async () => {
    const site = await start();
    await seed(site);
    const alice = caller('alice');
    const bob = caller('bob');
    const before = {
      alice: (await site.phr.list(alice, 'Observation')).map((r) => [r.id, r.versionId]).sort(),
      history: (await site.phr.history(alice, 'Observation', 'o2')).length,
      hits: (await site.phr.findText(alice, 'hemoglobin')).map((r) => r.id)
    };
    expect(before.alice).toEqual([['o1', '1'], ['o2', '2']]);
    expect(before.history).toBe(2);
    expect(before.hits).toEqual(['o1']);
    const noteCount = [...(await site.phr.notes(alice)).values()].flat().length;
    expect(noteCount).toBe(1);

    const file = await site.backup.createBackup(ADMIN, { filename: '2026-12-09T00-00-00-000Z-ngdpbase-backup.json.gz' });
    await change(site);
    // The changes are live before the restore.
    expect((await site.phr.findText(alice, 'hemoglobin')).map((r) => r.id).sort()).toEqual(['o3']);

    const results = await site.backup.restoreFromFile(ADMIN, file);
    expect(results.failed).toEqual([]);
    expect(results.success).toContain('DatabaseManager');
    expect(notifications.map((n) => n.title)).toContain('A database restore is staged');
    await stop(site);

    // The next start applies it, before phr opens its database.
    const restarted = await start();
    // Core says what it brought back: the databases, and (honestly) not pages, users or settings.
    expect(notifications.at(-1)?.title).toBe('Critical: a restore did not bring everything back');
    expect(notifications.at(-1)?.message).toContain('applied: the databases');
    expect((await restarted.phr.list(alice, 'Observation')).map((r) => [r.id, r.versionId]).sort()).toEqual(before.alice);
    expect((await restarted.phr.read(alice, 'Observation', 'o1'))?.resource.code).toEqual({ text: 'Hemoglobin A1c' });
    expect(await restarted.phr.read(alice, 'Observation', 'o3')).toBeUndefined();
    // History and the edit.
    expect((await restarted.phr.history(alice, 'Observation', 'o2')).length).toBe(before.history);
    expect((await restarted.phr.read(alice, 'Observation', 'o2'))?.resource.code).toEqual({ text: 'Glucose fasting' });
    // Search: the full-text index and the parameter index both answer from the restored file.
    expect((await restarted.phr.findText(alice, 'hemoglobin')).map((r) => r.id)).toEqual(before.hits);
    expect((await restarted.phr.findText(alice, 'prediabetes')).map((r) => r.id)).toEqual(['c1']);
    expect((await restarted.phr.search(alice, 'Observation', [{ code: 'date', operator: 'eq', value: '2024-01-15' }])).total).toBe(2);
    // The note written before the backup is back, the later one is gone.
    const notes = texts(await restarted.phr.notes(alice));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('ask about diet at the next visit');
    expect(notes[0]).not.toContain('after the backup');
    // Each user still sees only their own records.
    expect((await restarted.phr.list(bob, 'Observation')).map((r) => r.id)).toEqual(['o9']);
    expect(await restarted.phr.read(bob, 'Observation', 'o1')).toBeUndefined();
    expect((await restarted.phr.findText(bob, 'hemoglobin'))).toEqual([]);
    await stop(restarted);
  });

  it('keeps phr.db encrypted in the backup, and the restored file under the site key', async () => {
    const site = await start();
    await seed(site);
    const file = await site.backup.createBackup(ADMIN, { filename: '2026-12-09T00-00-00-000Z-ngdpbase-backup.json.gz' });
    await stop(site);
    const beside = fs.readdirSync(path.dirname(file)).filter((f) => f.includes('phr'));
    expect(beside.length).toBeGreaterThan(0);
    for (const f of beside) {
      // No health text in the clear anywhere beside the document.
      expect(fs.readFileSync(path.join(path.dirname(file), f)).includes('Prediabetes')).toBe(false);
    }
    expect(fs.readFileSync(path.join(dir, 'phr.db')).includes('Prediabetes')).toBe(false);
  });
});
