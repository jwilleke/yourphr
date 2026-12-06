import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3-multiple-ciphers';
import { SqliteUsersProvider } from '../SqliteUsersProvider.js';

describe('SqliteUsersProvider — the accounts table', () => {
  it('creates, reads, lists, counts, sets hashes with or without a generation bump, deletes', async () => {
    const p = new SqliteUsersProvider(new Database(':memory:'));
    await p.initialize();
    await p.create({ username: 'alice', passwordHash: 'h1', tokenGeneration: 0, role: 'user' });
    await p.create({ username: 'ops', passwordHash: 'h2', tokenGeneration: 2, role: 'admin', createdAt: '2026-01-01T00:00:00Z' });
    expect(await p.count()).toBe(2);
    expect((await p.get('alice'))?.role).toBe('user');
    expect((await p.list()).map((u) => u.username).sort()).toEqual(['alice', 'ops']);
    expect(await p.setPasswordHash('alice', 'h3', false)).toBe(true);
    expect((await p.get('alice'))?.tokenGeneration).toBe(0);
    expect(await p.setPasswordHash('alice', 'h4', true)).toBe(true);
    expect((await p.get('alice'))?.tokenGeneration).toBe(1);
    await p.bumpGeneration('alice');
    expect((await p.get('alice'))?.tokenGeneration).toBe(2);
    expect(await p.setPasswordHash('nobody', 'x', true)).toBe(false);
    expect(await p.delete('alice')).toBe(true);
    expect(await p.delete('alice')).toBe(false);
    await expect(p.create({ username: 'ops', passwordHash: 'x', tokenGeneration: 0, role: 'user' })).rejects.toThrow(/UNIQUE/);
  });

  it('returns the STORED role name, leaving interpretation to the manager (yourphr#648)', async () => {
    const db = new Database(':memory:');
    const p = new SqliteUsersProvider(db);
    db.prepare("INSERT INTO auth_users (username, password_hash, token_generation, created_at, role) VALUES ('x', 'h', 0, 'now', 'ADMIN')").run();
    // Not 'user': the provider cannot see which roles this instance defines, and resolving without
    // them would demote every admin on read. UsersManager.roleOf resolves against the policy — the
    // "an unknown name is never a privilege" invariant lives there now, and is tested there.
    expect((await p.get('x'))?.role).toBe('ADMIN');
  });

  it("keeps the Date Format preference: '' until set, set and cleared per account", async () => {
    const p = new SqliteUsersProvider(new Database(':memory:'));
    await p.create({ username: 'alice', passwordHash: 'h', tokenGeneration: 0, role: 'user' });
    expect((await p.get('alice'))?.dateFormat).toBe('');
    expect(await p.setDateFormat('alice', 'dd/MM/yyyy')).toBe(true);
    expect((await p.get('alice'))?.dateFormat).toBe('dd/MM/yyyy');
    expect(await p.setDateFormat('alice', '')).toBe(true);
    expect((await p.get('alice'))?.dateFormat).toBe('');
    expect(await p.setDateFormat('nobody', 'auto')).toBe(false);
  });

  it('recordSignIn sets last_login and increments login_count; unknown accounts are untouched (yourphr#1110)', async () => {
    const p = new SqliteUsersProvider(new Database(':memory:'));
    await p.create({ username: 'alice', passwordHash: 'h', tokenGeneration: 0, role: 'user' });
    expect((await p.get('alice'))).toMatchObject({ lastLogin: '', loginCount: 0 });
    expect(await p.recordSignIn('alice', '2026-12-06T07:47:00.000Z')).toBe(true);
    expect((await p.get('alice'))).toMatchObject({ lastLogin: '2026-12-06T07:47:00.000Z', loginCount: 1 });
    expect(await p.recordSignIn('alice', '2026-12-06T08:00:00.000Z')).toBe(true);
    expect((await p.get('alice'))).toMatchObject({ lastLogin: '2026-12-06T08:00:00.000Z', loginCount: 2 });
    expect(await p.recordSignIn('nobody', '2026-12-06T09:00:00.000Z')).toBe(false);
    expect((await p.get('alice'))?.loginCount).toBe(2);
  });
});

describe('SqliteUsersProvider — the display name (yourphr#1109)', () => {
  it("keeps the full name: '' until set, set and cleared per account, false for a stranger", async () => {
    const p = new SqliteUsersProvider(new Database(':memory:'));
    await p.create({ username: 'alice', passwordHash: 'h', tokenGeneration: 0, role: 'user' });
    await p.create({ username: 'bob', passwordHash: 'h', tokenGeneration: 0, role: 'user', fullName: 'Bob B' });
    expect((await p.get('alice'))?.fullName).toBe('');
    expect((await p.get('bob'))?.fullName).toBe('Bob B');
    expect(await p.setFullName('alice', 'Alice A')).toBe(true);
    expect((await p.get('alice'))?.fullName).toBe('Alice A');
    expect((await p.get('bob'))?.fullName).toBe('Bob B'); // one account only
    expect(await p.setFullName('alice', '')).toBe(true);
    expect((await p.get('alice'))?.fullName).toBe('');
    expect(await p.setFullName('nobody', 'x')).toBe(false);
  });
});
