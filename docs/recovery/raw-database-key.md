# Changing the database key to the raw form

This is the operator runbook for [#1040](https://github.com/jwilleke/yourphr/issues/1040), shipped in [#1060](https://github.com/jwilleke/yourphr/issues/1060). It turns an existing password-style database key into the library's ready-made raw form (`x'` then 64 hex characters then `'`). The databases stay encrypted. What changes is only how expensive each new connection is: a password-style key runs a slow stretching step of about 9–14 milliseconds on every open; a raw key skips that step.

This page does __not__ authorize a live change by itself. The family instance is not touched until all of these are true:

1. A dry run on a __copy__ has succeeded.
2. You are inside a Saturday maintenance window (Saturday 22:00 to Sunday 02:00 ET).
3. Jim has given an explicit OK for that window.

The first window planned for this change was Saturday, December 5, 2026, 10:00 PM ET through Sunday, December 6, 2026, 2:00 AM ET. The same conditions still apply before any later live change, and this runbook is also the rollback if a change has already been applied.

## What already works, and what this adds

The server already accepts a raw key in `YOURPHR_DATABASE_ENCRYPTION_KEY`. Health tests on main use that form. You do __not__ need to deploy this change for an already-raw key to open.

What the running server cannot do is __change__ the key on existing files through Admin → Restore. That button always re-locks the restored files with the key the server is already using. Do not use `PRAGMA rekey` either.

This change adds:

- a test that a backup of a passphrase-keyed database restores under a raw key (`npm run backup`)
- `scripts/stage-restore-under-raw-key.ts`, which writes the staged files under the new key and never prints secrets
- this runbook

A restore never writes `<data>/.env`. The new key has to be put there (or in the process environment) separately, and it must be in place before the restart that applies the staged files.

The public demo is deliberately unencrypted and is not part of this change.

## Make the new key, and keep the old ones

On a machine that is __not__ the family server, create a 256-bit raw key and store it off the instance, next to your copies of the current database key and the backup key:

```bash
python3 - <<'PY' > /safe/place/new-db-key.txt
import secrets
print("x'" + secrets.token_hex(32) + "'")
PY
chmod 600 /safe/place/new-db-key.txt
```

Do not paste the key into chat, tickets, or a pull request. Do not put it on the command line. The script below reads it from a file (or from `YOURPHR_DATABASE_ENCRYPTION_KEY_NEW`). Keep the __current__ database key as well: you will need it if you roll back.

## Dry run, on a copy

Use a backup of the instance, not the live data directory.

1. Copy a recent `*-yourphr-backup.db` to a scratch directory you can afford to throw away.
2. From a checkout that has this script (this branch, or main once it is merged):

   ```bash
   mkdir -p /scratch/raw-key-dry-run
   npx tsx scripts/stage-restore-under-raw-key.ts      --backup /scratch/copy-of.yourphr-backup.db      --data-dir /scratch/raw-key-dry-run      --backup-key-file /safe/place/backup-key.txt      --target-key-file /safe/place/new-db-key.txt      --verify
   ```

   The command should print the staged file names, whether device samples were included, and `verify …: ok` for each file. It must not print a key. If `*.staged` files already exist in that directory, add `--force` only when you mean to replace them.
3. Confirm the staged records file opens under the new key and that a known record is still there. A throwaway YourPHR pointed at that scratch directory, with the new key in __its__ `.env` (not the live one) and a restart so the staged files are applied, is the fullest check. Sign in, check counts, and open a real record.
4. Leave the live instance alone.

## Live window (only with a successful dry run and an explicit OK)

The Admin restore button cannot do this switch. Use the script so the staged files are locked with the __new__ key. Staging can happen while the server is still running: it only writes `*.staged` files beside the live databases.

1. Take a __fresh__ backup of the live instance and copy it off the volume.
2. Run the same script, with `--data-dir` set to the instance data directory (the directory that already holds `records.db` and `spike.db`, usually `/opt/yourphr/data` in a container). You can run it on a machine that can write that directory, or run it elsewhere and copy the `*.staged` files into place. `--verify` again.
3. Copy the live `<data>/.env` aside (off the instance as well as beside the file).
4. Set `YOURPHR_DATABASE_ENCRYPTION_KEY` in `.env` to the __new__ raw key. Do not change the backup key. If the pod spec or container environment also sets that variable, it __outranks__ `.env` — change it there too, or the restart will still use the old key, or a mix of old key and new files.
5. Restart the app or pod. At start, and before any database opens, the staged files are swapped in. The previous files are kept as `*.pre-restore` (and their `-wal`/`-shm` siblings as `*.pre-restore-wal` / `*.pre-restore-shm`).
6. Confirm the server starts, sign in, check record counts, and open a record. If device samples were staged, open a health view as well.

Do not update `.env` and restart __without__ staged files: the old databases will not open under the new key. Do not apply the staged files and leave `.env` on the old key: the new files will not open under the old key.

## If it goes wrong

Stop the server first.

1. Put `.env` back to the __previous__ database key (the copy you kept).
2. If `*.pre-restore` files exist, the new files were already swapped in. Move the current `records.db`, `spike.db`, and (if it was replaced) `phd-samples.db`, plus any `-wal`/`-shm` siblings, aside. Rename each `*.pre-restore` back to the live name, and each `*.pre-restore-wal` / `*.pre-restore-shm` back to `-wal` / `-shm`.
3. If there are no `*.pre-restore` files, the swap did not happen. Remove any `*.staged` files and leave the live databases as they are. The old key in `.env` is enough.
4. Start the server and confirm it opens.

## See also

- [Backup & Recovery](README.md) — ordinary backup and Admin restore (same key)
- [Data recovery](data-recovery.md) — the restore drill
- [Encryption keys](../deployment/README.md#encryption-keys)
