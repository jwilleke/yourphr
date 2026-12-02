/**
 * Stage a backup's databases under a *new raw* database key (yourphr#1040).
 *
 * The Admin restore button always re-locks the files with the key the server is
 * already using, so it cannot change the key form. This script writes
 * records.db.staged, spike.db.staged, and phd-samples.db.staged (only when the
 * backup carries device samples) into a data directory. It does not swap them
 * in, does not edit .env, and does not print key values.
 *
 * Keys come from the environment or from a file path, never from a flag value
 * (flag values show up in process lists).
 *
 *   npx tsx scripts/stage-restore-under-raw-key.ts \
 *     --backup /path/to/backup.db \
 *     --data-dir /path/to/data \
 *     --backup-key-file /safe/backup-key.txt \
 *     --target-key-file /safe/new-raw-db-key.txt \
 *     --verify
 *
 * Or set YOURPHR_BACKUP_ENCRYPTION_KEY and YOURPHR_DATABASE_ENCRYPTION_KEY_NEW.
 *
 * See docs/recovery/raw-database-key.md for the Saturday runbook. Do not run
 * this against the live data directory until that runbook says so.
 */
import { existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3-multiple-ciphers';
import {
  STAGED_APP,
  STAGED_PHD_SAMPLES,
  STAGED_RECORDS,
  stageInstanceRestore,
} from '../src/app/providers/sqlite-backup.js';
import {
  BACKUP_KEY_ENV,
  NEW_DATABASE_KEY_ENV,
  readSecretFile,
  redactSecrets,
  requireRawDatabaseKey,
} from './lib/raw-database-key.js';

const USAGE = `Stage a YourPHR backup under a new raw database key (yourphr#1040).

Writes records.db.staged, spike.db.staged, and (when the backup has them)
phd-samples.db.staged into --data-dir. Live database files are not touched.
.env is not edited. The next server start in that directory is what swaps the
staged files in.

Usage:
  npx tsx scripts/stage-restore-under-raw-key.ts --backup <file> --data-dir <dir>
      [--backup-key-file <path>] [--target-key-file <path>] [--verify] [--force]

  --backup            Path to a *-yourphr-backup.db file
  --data-dir          Directory that should receive the *.staged files
  --backup-key-file   File holding YOURPHR_BACKUP_ENCRYPTION_KEY (otherwise that env var)
  --target-key-file   File holding the new raw database key (otherwise
                      YOURPHR_DATABASE_ENCRYPTION_KEY_NEW)
  --verify            After staging, open each staged file with the new key and
                      run an integrity check. Prints only ok/fail and table counts.
  --force             Replace *.staged files that already exist in --data-dir
  --help              Show this help

The new key must be the raw form: x' then 64 hex characters then '.
Do not pass key values on the command line. This program never prints them.
`;

interface Args {
  backup: string;
  dataDir: string;
  backupKeyFile?: string;
  targetKeyFile?: string;
  verify: boolean;
  force: boolean;
  help: boolean;
}

function fail(message: string, secrets: readonly string[] = []): never {
  console.error(redactSecrets(message, secrets));
  process.exit(1);
}

function parseArgs(argv: string[]): Args {
  const out: Args = { backup: '', dataDir: '', verify: false, force: false, help: false };
  const take = (i: number, flag: string): string => {
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      fail(`${flag} needs a path`);
    }
    return value;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--backup') {
      out.backup = take(i, a);
      i++;
    } else if (a === '--data-dir') {
      out.dataDir = take(i, a);
      i++;
    } else if (a === '--backup-key-file') {
      out.backupKeyFile = take(i, a);
      i++;
    } else if (a === '--target-key-file') {
      out.targetKeyFile = take(i, a);
      i++;
    } else if (a === '--verify') out.verify = true;
    else if (a === '--force') out.force = true;
    else if (a === '--backup-key' || a === '--target-key' || a === '--key' || a === '-k') {
      fail(`${a} is not accepted: pass a *file* (--backup-key-file / --target-key-file) or set the environment variable. Key values must not appear on the command line.`);
    } else {
      fail(`unknown argument: ${a}\n\n${USAGE}`);
    }
  }
  return out;
}

function readKey(fromFile: string | undefined, envName: string, what: string, env: NodeJS.ProcessEnv): string {
  if (fromFile) return readSecretFile(fromFile, what);
  const value = env[envName] ?? '';
  if (value.trim() === '') {
    throw new Error(`${what} is missing: set ${envName}, or pass the matching --*-key-file`);
  }
  return value.trim();
}

function verifyStaged(file: string, key: string): { ok: boolean; tables: number; detail: string } {
  const db = new Database(file, { fileMustExist: true });
  try {
    db.pragma("cipher='sqlcipher'");
    db.pragma(`key='${key.replace(/'/g, "''")}'`);
    const rows = (db.pragma('quick_check') as { quick_check: string }[]).map((r) => String(r.quick_check));
    const ok = rows.length === 1 && rows[0]!.toLowerCase() === 'ok';
    const tables = (db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'").get() as { n: number }).n;
    return { ok, tables, detail: ok ? 'ok' : rows.slice(0, 5).join('; ') };
  } finally {
    db.close();
  }
}

export function stageRestoreUnderRawKey(
  options: {
    backup: string;
    dataDir: string;
    backupKey: string;
    targetKey: string;
    force?: boolean;
    verify?: boolean;
  },
): { tables: number; phdSamples: boolean; staged: string[]; verified?: { file: string; ok: boolean; tables: number; detail: string }[] } {
  const targetKey = requireRawDatabaseKey(options.targetKey);
  if (options.backupKey.trim() === '') throw new Error('the backup key is missing');
  if (!existsSync(options.backup)) throw new Error(`backup file not found: ${options.backup}`);

  mkdirSync(options.dataDir, { recursive: true });
  const stagedNames = [STAGED_RECORDS, STAGED_APP, STAGED_PHD_SAMPLES];
  const existing = stagedNames.filter((name) => existsSync(resolve(options.dataDir, name)));
  if (existing.length > 0 && !options.force) {
    throw new Error(
      `refusing to overwrite existing staged files (${existing.join(', ')}). Pass --force if you mean to replace them.`,
    );
  }

  const result = stageInstanceRestore(options.backup, options.backupKey, options.dataDir, targetKey);
  const staged = stagedNames.filter((name) => existsSync(resolve(options.dataDir, name)));
  let verified: { file: string; ok: boolean; tables: number; detail: string }[] | undefined;
  if (options.verify) {
    verified = staged.map((name) => {
      const file = resolve(options.dataDir, name);
      const check = verifyStaged(file, targetKey);
      return { file: name, ok: check.ok, tables: check.tables, detail: check.detail };
    });
    if (verified.some((v) => !v.ok)) {
      throw new Error(
        `a staged file failed its integrity check: ${verified.filter((v) => !v.ok).map((v) => v.file).join(', ')}`,
      );
    }
  }
  return { tables: result.tables, phdSamples: result.phdSamples, staged, verified };
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(USAGE);
    return;
  }
  if (args.backup === '' || args.dataDir === '') {
    fail(`--backup and --data-dir are required.\n\n${USAGE}`);
  }

  const secrets: string[] = [];
  try {
    const backupKey = readKey(args.backupKeyFile, BACKUP_KEY_ENV, 'the backup key', process.env);
    const targetKey = requireRawDatabaseKey(
      readKey(args.targetKeyFile, NEW_DATABASE_KEY_ENV, 'the new database key', process.env),
    );
    secrets.push(backupKey, targetKey);

    const result = stageRestoreUnderRawKey({
      backup: args.backup,
      dataDir: args.dataDir,
      backupKey,
      targetKey,
      force: args.force,
      verify: args.verify,
    });

    console.log(`staged ${result.staged.join(', ')} into ${args.dataDir}`);
    console.log(`records tables in the backup: ${result.tables}`);
    console.log(`device samples staged: ${result.phdSamples ? 'yes' : 'no'}`);
    if (result.verified) {
      for (const v of result.verified) {
        console.log(`verify ${v.file}: ${v.ok ? 'ok' : 'FAIL'} (${v.tables} tables)`);
      }
    }
    console.log('Live files and .env were not changed. The next server start in this data directory is what applies the staged files.');
  } catch (err) {
    fail(redactSecrets((err as Error).message, secrets), secrets);
  }
}

// Only run as a program when this file is the entry point — tests import the function.
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
