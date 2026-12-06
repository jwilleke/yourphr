/**
 * Encrypted-backup harness (yourphr#461 lifted, TypeScript-first). Loopback only, synthetic
 * records, no PHI.
 *
 * The check that matters most: the backup of an ENCRYPTED database is CIPHERTEXT — no clinical
 * string from the records is findable in the backup file's bytes. That single property is what the
 * Go stack's #367 refusal existed to protect, and what lifts it here.
 *
 *   npm run backup
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteFhirRepository } from '../src/SqliteFhirRepository.js';
import { backupDatabase, listBackups, stageRestore, stageInstanceRestore, backupFileName, readBackupPayloads, BACKUP_PAYLOAD_TABLE } from '../src/app/providers/sqlite-backup.js';
import Database from 'better-sqlite3-multiple-ciphers';
import { Engine } from '../src/framework/Engine.js';
import { ConfigurationManager } from '../src/framework/ConfigurationManager.js';
import { FileConfigProvider } from '../src/framework/providers/FileConfigProvider.js';
import { applyStagedConfig, STAGED_CONFIG } from '../src/framework/managers/BackupManager.js';
import { isRawDatabaseKey, redactSecrets, requireRawDatabaseKey } from './lib/raw-database-key.js';
import { stageRestoreUnderRawKey } from './stage-restore-under-raw-key.js';

const results: { name: string; ok: boolean; detail: string }[] = [];
function check(name: string, ok: boolean, detail = ''): void {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

const MARKER = 'Completely-Synthetic-Hypertension-Marker';
const DB_KEY = 'database-at-rest-key';
const BACKUP_KEY = 'separate-backup-key';
// A test-only raw 256-bit key (yourphr#1040). Never a real key; never printed by the checks below.
const RAW_TARGET_KEY = `x'${'c3'.repeat(32)}'`;

async function seededRepo(file: string, key?: string): Promise<SqliteFhirRepository> {
  const repo = new SqliteFhirRepository({ file, userId: 'backup-user', key });
  for (let i = 1; i <= 25; i++) {
    await repo.updateResource({
      resourceType: 'Condition',
      id: `bk-cond-${i}`,
      code: { text: `${MARKER}-${i}` },
    } as never);
  }
  return repo;
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'spike-backup-'));
  const dest = join(dir, 'backups');
  mkdirSync(dest, { recursive: true });

  // --- encrypted source -> encrypted backup, live db ---
  const repo = await seededRepo(join(dir, 'live.db'), DB_KEY);

  let refused = false;
  try { backupDatabase(repo, { destination: dest, backupKey: '' }); } catch { refused = true; }
  check('an empty backup key is refused — backups are always encrypted', refused);

  const b1 = backupDatabase(repo, { destination: dest, backupKey: BACKUP_KEY });
  check('a backup of a live encrypted database is written', b1.sizeBytes > 0, `${b1.sizeBytes} bytes`);

  const bytes = readFileSync(b1.file);
  check('THE BACKUP IS CIPHERTEXT — no clinical string is findable in its bytes',
    !bytes.includes(MARKER) && !bytes.includes('resourceType'));
  check('and it does not carry the SQLite plaintext header', !bytes.subarray(0, 16).includes('SQLite format 3'));

  // --- restore roundtrip under a DIFFERENT target key ---
  const staged = stageRestore(b1.file, BACKUP_KEY, join(dir, 'staged.db'), 'a-third-key-entirely');
  check('restore stages after an integrity check', staged.tables > 0, `${staged.tables} tables`);

  const restored = new SqliteFhirRepository({ file: join(dir, 'staged.db'), userId: 'backup-user', key: 'a-third-key-entirely' });
  const back = await restored.search({ resourceType: 'Condition', count: 100, total: 'accurate' });
  check('every record survives the roundtrip', back.total === 25, `${back.total}/25`);
  const one = (back.entry?.[0]?.resource as { code?: { text?: string } })?.code?.text ?? '';
  check('and comes back byte-identical in meaning', one.startsWith(MARKER));
  restored.db.close();

  // --- passphrase-keyed backup restores under a raw key (yourphr#1040) ---
  check('the test target key is in the raw form', isRawDatabaseKey(RAW_TARGET_KEY));
  const rawFile = join(dir, 'staged-raw.db');
  const rawStaged = stageRestore(b1.file, BACKUP_KEY, rawFile, RAW_TARGET_KEY);
  check('a passphrase-keyed backup restores under a raw key', rawStaged.tables > 0, `${rawStaged.tables} tables`);

  const rawOpened = new SqliteFhirRepository({ file: rawFile, userId: 'backup-user', key: RAW_TARGET_KEY });
  const rawBack = await rawOpened.search({ resourceType: 'Condition', count: 100, total: 'accurate' });
  check('every record survives a restore under a raw key', rawBack.total === 25, `${rawBack.total}/25`);
  const rawOne = (rawBack.entry?.[0]?.resource as { code?: { text?: string } })?.code?.text ?? '';
  check('and comes back with the same meaning', rawOne.startsWith(MARKER));
  rawOpened.db.close();

  let oldPassphraseOpens = false;
  const oldProbe = new Database(rawFile);
  try {
    oldProbe.pragma("cipher='sqlcipher'");
    oldProbe.pragma(`key='${DB_KEY.replace(/'/g, "''")}'`);
    oldProbe.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
    oldPassphraseOpens = true;
  } catch {
    oldPassphraseOpens = false;
  } finally {
    oldProbe.close();
  }
  check('the restored file does not open with the original passphrase', !oldPassphraseOpens);

  let wrongRawOpens = false;
  const wrongRaw = `x'${'00'.repeat(32)}'`;
  const wrongProbe = new Database(rawFile);
  try {
    wrongProbe.pragma("cipher='sqlcipher'");
    wrongProbe.pragma(`key='${wrongRaw.replace(/'/g, "''")}'`);
    wrongProbe.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
    wrongRawOpens = true;
  } catch {
    wrongRawOpens = false;
  } finally {
    wrongProbe.close();
  }
  check('and a different raw key is refused', !wrongRawOpens);

  // The operator script: stages into a data dir, verifies, and prints no secrets.
  const rawDir = join(dir, 'raw-stage');
  const backupKeyFile = join(dir, 'backup-key.txt');
  const targetKeyFile = join(dir, 'target-key.txt');
  writeFileSync(backupKeyFile, BACKUP_KEY);
  writeFileSync(targetKeyFile, RAW_TARGET_KEY);
  const scripted = stageRestoreUnderRawKey({
    backup: b1.file,
    dataDir: rawDir,
    backupKey: BACKUP_KEY,
    targetKey: RAW_TARGET_KEY,
    verify: true,
  });
  check('the staging helper writes records and app staged files and verifies them',
    scripted.staged.includes('records.db.staged') && scripted.staged.includes('spike.db.staged')
    && (scripted.verified ?? []).every((v) => v.ok));

  const scriptedRepo = new SqliteFhirRepository({
    file: join(rawDir, 'records.db.staged'),
    userId: 'backup-user',
    key: RAW_TARGET_KEY,
  });
  const scriptedBack = await scriptedRepo.search({ resourceType: 'Condition', count: 100, total: 'accurate' });
  check('records staged by the helper open under the raw key', scriptedBack.total === 25, `${scriptedBack.total}/25`);
  scriptedRepo.db.close();

  let notRawRejected = false;
  try {
    requireRawDatabaseKey(DB_KEY);
  } catch {
    notRawRejected = true;
  }
  check('a passphrase is rejected as a raw target key, without needing to print it', notRawRejected);
  check('redaction strips a known secret and a raw-key-shaped span',
    redactSecrets(`open with ${BACKUP_KEY} or ${RAW_TARGET_KEY}`, [BACKUP_KEY]) === 'open with [redacted] or [redacted]');

  const scriptPath = new URL('./stage-restore-under-raw-key.ts', import.meta.url);
  const cliDir = join(dir, 'raw-cli');
  const childEnv = { ...process.env };
  delete childEnv.YOURPHR_BACKUP_ENCRYPTION_KEY;
  delete childEnv.YOURPHR_DATABASE_ENCRYPTION_KEY;
  delete childEnv.YOURPHR_DATABASE_ENCRYPTION_KEY_NEW;
  const cli = spawnSync(process.execPath, [
    '--import', 'tsx',
    scriptPath.pathname,
    '--backup', b1.file,
    '--data-dir', cliDir,
    '--backup-key-file', backupKeyFile,
    '--target-key-file', targetKeyFile,
    '--verify',
  ], { encoding: 'utf8', env: childEnv });
  const cliOut = `${cli.stdout ?? ''}\n${cli.stderr ?? ''}`;
  const printedSecret = [BACKUP_KEY, RAW_TARGET_KEY, DB_KEY].some((secret) => cliOut.includes(secret));
  const cliDetail = printedSecret
    ? 'output contained a secret (not printed here)'
    : (cli.status === 0 ? '' : redactSecrets(cliOut.trim().slice(0, 500), [BACKUP_KEY, RAW_TARGET_KEY, DB_KEY]));
  check('the staging script exits 0 and verifies the staged files', cli.status === 0 && cliOut.includes('verify records.db.staged: ok'), cliDetail);
  check('and prints no key values', !printedSecret);

  const refusedFlag = spawnSync(process.execPath, [
    '--import', 'tsx',
    scriptPath.pathname,
    '--backup-key', 'should-not-be-accepted',
  ], { encoding: 'utf8', env: childEnv });
  const flagOut = `${refusedFlag.stdout ?? ''}\n${refusedFlag.stderr ?? ''}`;
  check('a key value on the command line is refused',
    refusedFlag.status !== 0 && flagOut.includes('not accepted') && !flagOut.includes('should-not-be-accepted'));

  // --- wrong key is refused, not garbage ---
  let wrongKey = false;
  try { stageRestore(b1.file, 'not-the-backup-key', join(dir, 'nope.db'), ''); } catch { wrongKey = true; }
  check('a wrong backup key refuses the restore with an error, not silent garbage', wrongKey);

  // --- writes DURING the window: the copy is consistent, the live db keeps working ---
  await repo.updateResource({ resourceType: 'Condition', id: 'bk-cond-after', code: { text: `${MARKER}-after` } } as never);
  const b2 = backupDatabase(repo, { destination: dest, backupKey: BACKUP_KEY, now: new Date(Date.now() + 1000) });
  const staged2 = stageRestore(b2.file, BACKUP_KEY, join(dir, 'staged2.db'), '');
  const restored2 = new SqliteFhirRepository({ file: join(dir, 'staged2.db'), userId: 'backup-user' });
  const after = await restored2.search({ resourceType: 'Condition', count: 100, total: 'accurate' });
  check('a later backup carries later writes (the copy tracks the live db)', after.total === 26, `${after.total}/26; staged tables ${staged2.tables}`);
  restored2.db.close();

  // --- plaintext source still gets an ENCRYPTED backup that restores under SQLCipher ---
  // (regression: without cipher='sqlcipher' before ATTACH, the archive used sqleet and restore failed)
  const plainRepo = await seededRepo(join(dir, 'plain.db'));
  const b3 = backupDatabase(plainRepo, { destination: join(dir, 'plain-backups'), backupKey: BACKUP_KEY });
  const plainBytes = readFileSync(b3.file);
  check('a PLAINTEXT database still produces a ciphertext backup — the travelling copy is the risk',
    !plainBytes.includes(MARKER) && !plainBytes.subarray(0, 16).includes('SQLite format 3'));
  const plainTargetKey = 'encrypt-after-cleartext-backup';
  const stagedPlain = stageRestore(b3.file, BACKUP_KEY, join(dir, 'staged-from-plain.db'), plainTargetKey);
  check('a backup of a plaintext database restores under SQLCipher (cleartext → set DB key path)',
    stagedPlain.tables > 0, `${stagedPlain.tables} tables`);
  const fromPlain = new SqliteFhirRepository({ file: join(dir, 'staged-from-plain.db'), userId: 'backup-user', key: plainTargetKey });
  const plainBack = await fromPlain.search({ resourceType: 'Condition', count: 100, total: 'accurate' });
  check('and every record from the plaintext source survives that restore', plainBack.total === 25, `${plainBack.total}/25`);
  fromPlain.db.close();
  plainRepo.db.close();

  // --- retention ---
  for (let i = 2; i <= 5; i++) {
    backupDatabase(repo, { destination: dest, backupKey: BACKUP_KEY, now: new Date(Date.now() + i * 1000) });
  }
  const result = backupDatabase(repo, { destination: dest, backupKey: BACKUP_KEY, maxBackups: 3, now: new Date(Date.now() + 9000) });
  check('pruning keeps the newest maxBackups and names what it removed',
    listBackups(dest).length === 3 && result.pruned.length > 0, `pruned ${result.pruned.length}`);
  check('names sort chronologically (date-first convention)',
    backupFileName(new Date('2026-01-02T03:04:05Z')) < backupFileName(new Date('2026-01-02T03:04:06Z')));

  // --- the settings travel in the same encrypted file and come back at start (yourphr#631) ---
  const withSettings = backupDatabase(repo, {
    destination: dest,
    backupKey: BACKUP_KEY,
    now: new Date(Date.now() + 20_000),
    payloads: [{ manager: 'configuration', takenAt: '2026-09-29T02:00:00Z', payload: { 'yourphr.operator.name': 'Synthetic Household', 'yourphr.backup.max-backups': 5 } }],
  });
  const carried = readBackupPayloads(withSettings.file, BACKUP_KEY);
  check('a backup carries the operator\'s settings, readable only with the backup key',
    (carried['configuration']?.payload as Record<string, unknown>)?.['yourphr.operator.name'] === 'Synthetic Household' && !readFileSync(withSettings.file).includes('Synthetic Household'));
  let payloadWrongKey = false;
  try { readBackupPayloads(withSettings.file, 'not-the-backup-key'); } catch { payloadWrongKey = true; }
  check('and a wrong key refuses to read them', payloadWrongKey);
  const noSettings = backupDatabase(repo, { destination: join(dir, 'older'), backupKey: BACKUP_KEY });
  check('a backup that carries no settings reads as none, not as an error', Object.keys(readBackupPayloads(noSettings.file, BACKUP_KEY)).length === 0);

  const instance = join(dir, 'instance');
  mkdirSync(join(instance, 'config'), { recursive: true });
  stageInstanceRestore(withSettings.file, BACKUP_KEY, instance, 'fresh-instance-key');
  const leaked = ['records.db.staged', 'spike.db.staged'].some((f) => {
    const db = new Database(join(instance, f));
    db.pragma("cipher='sqlcipher'");
    db.pragma("key='fresh-instance-key'");
    const has = !!db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(BACKUP_PAYLOAD_TABLE);
    db.close();
    return has;
  });
  check('the settings are staged into neither database', !leaked);

  writeFileSync(join(instance, 'config', 'app-custom-config.json'), JSON.stringify({ 'yourphr.operator.name': 'Blank new instance', 'yourphr.operator.contact-email': 'new@example.org' }));
  writeFileSync(join(instance, STAGED_CONFIG), JSON.stringify(carried['configuration']));
  const config = new ConfigurationManager(new Engine(), new FileConfigProvider(instance), { env: {} });
  await applyStagedConfig(instance, config, () => undefined);
  const reread = new ConfigurationManager(new Engine(), new FileConfigProvider(instance), { env: {} });
  check('at the next start the backup\'s settings REPLACE the new instance\'s, on disk',
    reread.getString('yourphr.operator.name') === 'Synthetic Household' && reread.getInt('yourphr.backup.max-backups') === 5 && reread.getString('yourphr.operator.contact-email') === '');
  check('and the settings they replaced are kept aside', existsSync(join(instance, 'config', 'app-custom-config.json.pre-restore')) && !existsSync(join(instance, STAGED_CONFIG)));

  repo.db.close();
  rmSync(dir, { recursive: true, force: true });

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) process.exit(1);
}

main().catch((err) => {
  console.error(`backup harness failed: ${(err as Error).message}`);
  process.exit(1);
});
