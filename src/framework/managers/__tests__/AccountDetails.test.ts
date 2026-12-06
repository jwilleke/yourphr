/**
 * An account's name and email, edited by the person and by an admin (yourphr#1109): self only for
 * a member, `user-edit` for another account, one address per account, a bad value changes nothing,
 * a change is recorded in the person's own access log without its values, and sign-in is untouched.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3-multiple-ciphers';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStores, type Stores } from '../../../app.js';
import { ApiContext } from '../../ApiContext.js';
import { ACCOUNT_EVENT_CATEGORIES } from '../../../account/index.js';
import { MAX_FULL_NAME_LENGTH } from '../UsersManager.js';

const PW = 'a-long-enough-password';
const req = { remoteAddr: '127.0.0.1' };
let dir: string;
let s: Stores;
let sys: ApiContext;

const as = (username: string, role = 'user') => ApiContext.from({ username, role }, s.engine);
const logOf = async (username: string) => (await s.engine.managers.audit.list(as(username))).map((e) => `${e.category} by ${e.actor_username}`);

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'account-details-'));
  s = await openStores(dir, {});
  sys = ApiContext.system('test', 'test', s.engine);
  await s.users.createUser(sys, 'alice', PW);
  await s.users.createUser(sys, 'bob', PW);
  await s.users.createUser(sys, 'root', PW, 'admin');
});
afterEach(async () => { await s.close(); rmSync(dir, { recursive: true, force: true }); });

describe('a person edits their own details', () => {
  it('starts empty; sets, changes and clears the name and the email, each alone or together', async () => {
    const alice = as('alice');
    expect(await s.users.fullName(alice)).toBe('');
    expect(await s.users.updateOwnDetails(alice, { fullName: '  Alice   Example ', email: ' alice@example.org ' })).toEqual({ full_name: 'Alice Example', email: 'alice@example.org' });
    expect(await s.users.updateOwnDetails(alice, { fullName: 'Alice E.' })).toEqual({ full_name: 'Alice E.', email: 'alice@example.org' }); // the email was left alone
    expect(await s.users.updateOwnDetails(alice, { email: '' })).toEqual({ full_name: 'Alice E.', email: '' });
    expect(await s.users.updateOwnDetails(alice, { fullName: '' })).toEqual({ full_name: '', email: '' });
  });

  it('refuses a bad name or address, and a refusal changes NOTHING — not even the field that was fine', async () => {
    const alice = as('alice');
    await s.users.updateOwnDetails(alice, { fullName: 'Alice', email: 'alice@example.org' });
    for (const bad of [
      { fullName: 'New Name', email: 'not an address' },
      { fullName: 'x'.repeat(MAX_FULL_NAME_LENGTH + 1) },
      { fullName: 'Bell\u0007Char' },
      { fullName: 'Flip\u202Eed' },
      { fullName: 'Sneaky <evil@example.org>' },
    ]) {
      await expect(s.users.updateOwnDetails(alice, bad)).rejects.toMatchObject({ status: 400 });
    }
    expect(await s.users.fullName(alice)).toBe('Alice');
    expect(await s.users.email(alice)).toBe('alice@example.org');
    expect(await s.users.updateOwnDetails(alice, { fullName: 'Line\nBreak\u200Czwnj' })).toMatchObject({ full_name: 'Line Break\u200Czwnj' }); // flattened, and a ZWNJ is a real name character
    expect(await s.users.updateOwnDetails(alice, { fullName: 'Alice', email: 'alice@example.org' })).toBeTruthy();
    expect(await s.users.updateOwnDetails(alice, { fullName: 'x'.repeat(MAX_FULL_NAME_LENGTH) })).toMatchObject({ full_name: 'x'.repeat(MAX_FULL_NAME_LENGTH) });
  });

  it('an address belongs to one account: case-insensitively, a 409, and an account may keep its own', async () => {
    await s.users.updateOwnDetails(as('alice'), { email: 'Shared@Example.org' });
    await expect(s.users.updateOwnDetails(as('bob'), { email: 'shared@example.org' })).rejects.toMatchObject({ status: 409 });
    await expect(s.users.setEmail(as('bob'), 'SHARED@example.org')).rejects.toMatchObject({ status: 409 }); // the older /account/email door too
    expect(await s.users.email(as('bob'))).toBe('');
    expect(await s.users.updateOwnDetails(as('alice'), { email: 'shared@example.org', fullName: 'Alice' })).toEqual({ full_name: 'Alice', email: 'shared@example.org' });
    expect(await s.users.updateOwnDetails(as('alice'), { email: '' })).toMatchObject({ email: '' });
    expect(await s.users.updateOwnDetails(as('bob'), { email: 'shared@example.org' })).toMatchObject({ email: 'shared@example.org' }); // freed
  });

  it('has no way to name another account, an anonymous caller is refused, and an agent token cannot edit', async () => {
    await s.users.updateOwnDetails(as('alice'), { fullName: 'Alice' });
    await s.users.updateOwnDetails(as('bob'), { fullName: 'Bob' });
    expect(await s.users.fullName(as('alice'))).toBe('Alice'); // bob's edit landed on bob
    await expect(s.users.updateOwnDetails(ApiContext.anonymous(s.engine), { fullName: 'Nobody' })).rejects.toMatchObject({ status: 401 });
    const agent = ApiContext.agent('alice', { id: 't1', name: 'Claude', scopes: [] }, s.engine);
    await expect(s.users.updateOwnDetails(agent, { fullName: 'Hijacked' })).rejects.toMatchObject({ status: 403 });
    expect(await s.users.fullName(as('alice'))).toBe('Alice');
  });
});

describe('an admin edits another account', () => {
  it('reads and changes any account\'s name and email; a member may do neither', async () => {
    const root = as('root', 'admin');
    expect(await s.users.adminUpdateDetails(root, 'bob', { fullName: 'Bob Builder', email: 'bob@example.org' })).toEqual({ full_name: 'Bob Builder', email: 'bob@example.org' });
    expect(await s.users.adminDetails(root, 'bob')).toEqual({ full_name: 'Bob Builder', email: 'bob@example.org' });
    expect((await s.users.listUsers(root)).find((u) => u.username === 'bob')).toMatchObject({ full_name: 'Bob Builder', has_email: true });
    await expect(s.users.adminUpdateDetails(as('alice'), 'bob', { fullName: 'Mallory' })).rejects.toMatchObject({ status: 403 });
    await expect(s.users.adminDetails(as('alice'), 'bob')).rejects.toMatchObject({ status: 403 });
    await expect(s.users.adminUpdateDetails(root, 'nobody', { fullName: 'X' })).rejects.toMatchObject({ status: 404 });
    expect(await s.users.fullName(as('bob'))).toBe('Bob Builder');
  });

  it('applies the same validation and uniqueness as a person editing themselves', async () => {
    const root = as('root', 'admin');
    await s.users.updateOwnDetails(as('alice'), { email: 'alice@example.org' });
    await expect(s.users.adminUpdateDetails(root, 'bob', { email: 'ALICE@example.org' })).rejects.toMatchObject({ status: 409 });
    await expect(s.users.adminUpdateDetails(root, 'bob', { email: 'nope' })).rejects.toMatchObject({ status: 400 });
    expect(await s.users.adminDetails(root, 'bob')).toEqual({ full_name: '', email: '' });
  });

  it('create keeps the name and email it was given, and refuses a taken or bad address before making the account', async () => {
    await s.users.updateOwnDetails(as('alice'), { email: 'alice@example.org' });
    await s.users.createUser(as('root', 'admin'), 'carol', PW, 'user', { fullName: ' Carol  C ', email: 'carol@example.org' });
    expect(await s.users.adminDetails(as('root', 'admin'), 'carol')).toEqual({ full_name: 'Carol C', email: 'carol@example.org' });
    await expect(s.users.createUser(as('root', 'admin'), 'dave', PW, 'user', { email: 'alice@example.org' })).rejects.toMatchObject({ status: 409 });
    await expect(s.users.createUser(as('root', 'admin'), 'erin', PW, 'user', { email: 'bad' })).rejects.toMatchObject({ status: 400 });
    expect(await s.users.roleOf('dave')).toBeUndefined();
    expect(await s.users.roleOf('erin')).toBeUndefined();
  });
});

describe('the record of a change', () => {
  it('appears in the person\'s own access log — as them for their own edit, as the admin for an admin\'s — once per change, never for a no-op', async () => {
    await s.users.updateOwnDetails(as('alice'), { fullName: 'Alice' });
    await s.users.updateOwnDetails(as('alice'), { fullName: 'Alice' }); // nothing changed
    await s.users.adminUpdateDetails(as('root', 'admin'), 'alice', { email: 'alice@example.org' });
    expect((await logOf('alice')).sort()).toEqual([`${ACCOUNT_EVENT_CATEGORIES.detailsChanged} by alice`, `${ACCOUNT_EVENT_CATEGORIES.detailsChanged} by root`].sort());
    expect(await logOf('bob')).toEqual([]);
  });

  it('carries no value: neither the old nor the new name or address reaches the log', async () => {
    await s.users.updateOwnDetails(as('alice'), { fullName: 'Secret Name', email: 'secret@example.org' });
    const stored = JSON.stringify(await s.engine.managers.audit.list(as('alice')));
    expect(stored).not.toContain('Secret');
    expect(stored).not.toContain('secret@example.org');
  });
});

describe('sign-in is not touched by an edit (the email is not a login key)', () => {
  it('the username and password still sign in after the email changes; no session is ended; the email is not a username', async () => {
    const first = await s.sessions.signIn('alice', { password: PW }, req);
    expect(first.ok).toBe(true);
    await s.users.updateOwnDetails(as('alice'), { fullName: 'Alice', email: 'alice@example.org' });
    await s.users.adminUpdateDetails(as('root', 'admin'), 'alice', { email: 'other@example.org' });
    expect((await s.sessions.signIn('alice', { password: PW }, req)).ok).toBe(true);
    expect((await s.sessions.signIn('other@example.org', { password: PW }, req)).ok).toBe(false);
    expect((await s.users.record('alice'))?.tokenGeneration).toBe(0); // no generation bump: nobody was signed out
  });
});

describe('an existing database upgrades (migration 20261206130000)', () => {
  it('gains full_name, empty for every account already there, and keeps the accounts', async () => {
    await s.close();
    const file = join(dir, 'spike.db');
    const raw = new Database(file);
    raw.exec('ALTER TABLE auth_users DROP COLUMN full_name');
    raw.prepare("DELETE FROM schema_migrations WHERE id = '20261206130000'").run();
    raw.close();
    s = await openStores(dir, {});
    expect(await s.users.roleOf('alice')).toBe('user');
    expect(await s.users.fullName(as('alice'))).toBe('');
    expect(await s.users.updateOwnDetails(as('alice'), { fullName: 'Alice' })).toMatchObject({ full_name: 'Alice' });
  });
});
