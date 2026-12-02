/**
 * Helpers for the raw SQLCipher key form (yourphr#1040): a ready-made 256-bit
 * key written as x'…' (64 hex characters). A passphrase key pays a slow stretch
 * on every connection open; this form skips it. The file stays encrypted either
 * way. Never print a key value.
 */
import { readFileSync } from 'node:fs';

/** Environment variable holding the *new* raw database key for a staged restore. */
export const NEW_DATABASE_KEY_ENV = 'YOURPHR_DATABASE_ENCRYPTION_KEY_NEW';

/** Environment variable holding the backup key (same name the server uses). */
export const BACKUP_KEY_ENV = 'YOURPHR_BACKUP_ENCRYPTION_KEY';

/** A 256-bit raw key in SQLite3 Multiple Ciphers' x'…' form. */
export const RAW_DATABASE_KEY = /^x'[0-9a-fA-F]{64}'$/;

export function isRawDatabaseKey(value: string): boolean {
  return RAW_DATABASE_KEY.test(value);
}

/**
 * Throws if `value` is not a raw key. The error never includes the value.
 */
export function requireRawDatabaseKey(value: string): string {
  const trimmed = value.trim();
  if (!isRawDatabaseKey(trimmed)) {
    throw new Error(
      "the new database key is not in the raw x'…' form (x' then 64 hex characters then '). The value is not printed.",
    );
  }
  return trimmed;
}

/** Read a secret from a file. Trims surrounding whitespace only. Throws if empty. */
export function readSecretFile(path: string, what: string): string {
  const value = readFileSync(path, 'utf8').trim();
  if (value === '') throw new Error(`${what} file is empty`);
  return value;
}

/**
 * Replace every known secret in `text` with a placeholder, longest first, so a
 * printed error cannot leak a key. Also hides a raw-key-shaped span it does not
 * already know, in case a library error quoted the unlock statement.
 */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  const known = [...secrets].filter((s) => s !== '').sort((a, b) => b.length - a.length);
  for (const secret of known) out = out.split(secret).join('[redacted]');
  out = out.replace(/x'[0-9a-fA-F]{64}'/g, '[redacted]');
  return out;
}
