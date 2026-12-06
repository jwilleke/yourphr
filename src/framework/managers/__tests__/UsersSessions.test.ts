import { beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine } from '../../Engine.js';
import { ApiContext, ApiError } from '../../ApiContext.js';
import { ConfigurationManager } from '../../ConfigurationManager.js';
import { PolicyManager } from '../PolicyManager.js';
import { FakeConfigProvider } from '../../providers/__tests__/FakeConfigProvider.js';
import { DATE_FORMATS, UsersManager } from '../UsersManager.js';
import { SessionsManager, GENERIC_SIGNIN_ERROR } from '../SessionsManager.js';
import { PasswordAuthProvider } from '../../providers/PasswordAuthProvider.js';
import { BaseAuthProvider, type AuthResult } from '../../providers/BaseAuthProvider.js';
import type { UserRecord } from '../../providers/BaseUsersProvider.js';
import { FakeUsersProvider } from '../../providers/__tests__/FakeUsersProvider.js';

/** A second factor for the bypass test: passes only with the one right code. */
class Totp extends BaseAuthProvider {
  readonly name = 'totp';
  hash(c: string): string { return c; }
  async authenticate(username: string, credential: string, stored: UserRecord | undefined, nowSeconds: number): Promise<AuthResult> {
    if (!stored || credential !== '123456') return { ok: false, reason: 'bad code' };
    return { ok: true, subject: username, provider: 'totp', factors: ['totp'], issuedAt: nowSeconds, tokenGeneration: stored.tokenGeneration };
  }
}

const REQ = { remoteAddr: '198.51.100.7' };
const PW = 'a-long-enough-password';
let dir: string;
let engine: Engine;
let users: UsersManager;
let sessions: SessionsManager;
let provider: FakeUsersProvider;
let sys: ApiContext;
let lines: string[];

async function boot(factors: string[] = ['password'], providers: BaseAuthProvider[] = [new PasswordAuthProvider()]): Promise<void> {
  dir = mkdtempSync(join(tmpdir(), 'spike-us-'));
  engine = new Engine();
  provider = new FakeUsersProvider();
  lines = [];
  users = new UsersManager(engine, provider, new PasswordAuthProvider(), { log: (l) => lines.push(l) });
  sessions = new SessionsManager(engine, providers, { factors, session: { slidingSeconds: 100, absoluteSeconds: 250 }, throttle: { maxFailures: 2, windowSeconds: 60 } });
  engine.register('configuration', new ConfigurationManager(engine, new FakeConfigProvider())).register('policy', new PolicyManager(engine)).register('users', users).register('sessions', sessions);
  await engine.initialize();
  sys = ApiContext.system('test', 'admin', engine);
}
beforeEach(async () => { await boot(); });

describe('UsersManager — roles are configured NAMES, not two literals (yourphr#648)', () => {
  it('refuses a role this instance does not define, and names the ones it does', async () => {
    await expect(users.createUser(sys, 'nina', PW, 'wizard')).rejects.toMatchObject({ status: 400 });
    await expect(users.createUser(sys, 'nina', PW, 'wizard')).rejects.toThrow(/admin/); // the message lists what IS defined
    expect(await users.roleOf('nina')).toBeUndefined(); // and nothing was created
  });

  it('assigns any role the configuration defines, and it survives a round trip', async () => {
    // demo-admin is a shipped role (yourphr#644) and assignable like any other — which is the point
    // of yourphr#648: it is a configuration entry, not a new branch in the code.
    await users.createUser(sys, 'tour', PW, 'demo-admin');
    expect(await users.roleOf('tour')).toBe('demo-admin');
    await users.createUser(sys, 'ops', PW, 'admin');
    await users.createUser(sys, 'mem', PW, 'user');
    expect(await users.roleOf('ops')).toBe('admin');
    expect(await users.roleOf('mem')).toBe('user');
    expect(await users.isAdmin('ops')).toBe(true);
  });

  // The invariant the old 'admin' | 'user' union was really carrying, kept: a name that is not
  // defined — a typo, or a role deleted from the configuration after the account was created —
  // resolves DOWN. Written by the provider directly, because the manager refuses to store one.
  it('a stored role this instance does not define resolves to the least-privileged role, never up', async () => {
    await users.createUser(sys, 'stale', PW, 'user');
    await provider.setRoleForTest('stale', 'ADMIN'); // wrong case: not the shipped name
    expect(await users.roleOf('stale')).toBe('user');
    expect(await users.isAdmin('stale')).toBe(false);
    expect(lines.join('\n')).toContain('which this instance does not define');
  });

  it('a session built from a stale role carries the least-privileged permissions, not none', async () => {
    await users.createUser(sys, 'drifted', PW, 'user');
    const token = await sessions.issueFor('drifted');
    await provider.setRoleForTest('drifted', 'gone-from-the-config');
    const verified = await sessions.verify(token!);
    expect(verified.ok && verified.principal.role).toBe('user');
  });
});

describe('UsersManager — accounts, roles, policy, consent, bootstrap and recovery', () => {
  it('initialises its provider and reads the policy from configuration', async () => {
    expect(provider.initialized).toBe(true);
    await expect(users.createUser(sys, 'bob', 'short')).rejects.toMatchObject({ status: 400 });
    await expect(users.createUser(sys, 'Bad!', PW)).rejects.toMatchObject({ status: 400 });
  });

  it('an admin or a system principal creates; a member may not; duplicates are 400 "User already exists"', async () => {
    await users.createUser(sys, 'alice', PW);
    const alice = ApiContext.from({ username: 'alice', role: 'user' }, engine);
    const ops = ApiContext.from({ username: 'ops', role: 'admin' }, engine);
    await expect(users.createUser(alice, 'x', PW)).rejects.toMatchObject({ status: 403 });
    await users.createUser(ops, 'dave', PW, 'admin');
    expect(await users.roleOf('dave')).toBe('admin');
    await expect(users.createUser(sys, 'alice', PW)).rejects.toThrow('User already exists');
    expect((await users.listUsers(ops)).map((u) => u.username).sort()).toEqual(['alice', 'dave']);
    await expect(users.listUsers(alice)).rejects.toMatchObject({ status: 403 });
  });

  it('changes a password only with the current one and the policy; the generation moves', async () => {
    await users.createUser(sys, 'alice', PW);
    const alice = ApiContext.from({ username: 'alice', role: 'user' }, engine);
    await expect(users.changePassword(alice, 'wrong-long-enough', 'another-long-password')).rejects.toMatchObject({ status: 401 });
    await expect(users.changePassword(alice, PW, 'short')).rejects.toMatchObject({ status: 400 });
    await users.changePassword(alice, PW, 'another-long-password');
    expect((await users.record('alice'))?.tokenGeneration).toBe(1);
  });

  it('admin reset hands back a generated password once and bumps the generation; unknown is 404', async () => {
    await users.createUser(sys, 'alice', PW);
    const ops = ApiContext.from({ username: 'ops', role: 'admin' }, engine);
    const pw = await users.adminResetPassword(ops, 'alice');
    expect(pw.length).toBeGreaterThanOrEqual(12);
    expect((await users.record('alice'))?.tokenGeneration).toBe(1);
    await expect(users.adminResetPassword(ops, 'nobody')).rejects.toMatchObject({ status: 404 });
    await expect(users.adminResetPassword(ApiContext.from({ username: 'alice', role: 'user' }, engine), 'alice')).rejects.toMatchObject({ status: 403 });
    // The reset is recorded by WHO did it (yourphr#619) — the route used to log a nameless "admin".
    expect(lines).toEqual(['ops reset the password for alice; every session of that account ended']);
  });

  it('consent folds into Users and goes with the account', async () => {
    await users.createUser(sys, 'alice', PW);
    const alice = ApiContext.from({ username: 'alice', role: 'user' }, engine);
    expect(await users.consentAcceptedAt(alice)).toBe('');
    await users.setConsent(alice, '2026-03-01T10:00:00Z');
    expect(await users.consentAcceptedAt(alice)).toBe('2026-03-01T10:00:00Z');
    expect(await users.deleteSelf(alice)).toBe(true);
    expect(await users.record('alice')).toBeUndefined();
  });

  it('bootstrap recreates `admin` when other accounts exist but none is named admin (ngdpbase\'s rule, yourphr#886)', async () => {
    await users.createUser(ApiContext.system('test', 'admin', engine), 'demo', 'a-long-enough-password');
    const made = await users.bootstrapAdmin(dir);
    expect(made).toMatchObject({ created: true, others: 1 });
    expect(await users.isAdmin('admin')).toBe(true);
    expect((await users.bootstrapAdmin(dir)).created).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });

  it('bootstrap creates the first admin once with a 0600 file, the file goes at first sign-in; recovery ends sessions', async () => {
    const first = await users.bootstrapAdmin(dir);
    expect(first.created).toBe(true);
    expect((await users.bootstrapAdmin(dir)).created).toBe(false);
    expect(await users.isAdmin('admin')).toBe(true);
    const rec = await users.recoverAccess(dir, 'admin');
    expect(rec.passwordFile.endsWith('.recovery_password')).toBe(true);
    expect((await users.record('admin'))?.tokenGeneration).toBe(1);
    await expect(users.recoverAccess(dir, 'nobody')).rejects.toThrow('no such account');
    rmSync(dir, { recursive: true, force: true });
  });

  it('imports legacy accounts one-way as a system principal, refusing non-bcrypt hashes and people', async () => {
    await users.createUser(sys, 'mary', PW);
    const tool = ApiContext.system('migration', '', engine);
    const report = await users.importLegacy(tool, [
      { username: 'jim', passwordHash: '$2a$04$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ012345', tokenGeneration: 3, role: 'admin' },
      { username: 'mary', passwordHash: '$2a$04$x', tokenGeneration: 0, role: 'user' },
    ]);
    expect(report).toEqual({ imported: ['jim'], skippedExisting: ['mary'], admins: ['jim'] });
    expect(await users.roleOf('jim')).toBe('admin');
    await expect(users.importLegacy(tool, [{ username: 'z', passwordHash: 'scrypt$x', tokenGeneration: 0, role: 'user' }])).rejects.toThrow('not a Go bcrypt hash');
    await expect(users.importLegacy(ApiContext.from({ username: 'mary', role: 'user' }, engine), [])).rejects.toMatchObject({ status: 403 });
  });
});

describe('UsersManager — the Date Format display preference', () => {
  it("starts unset (''), which the app shows as ISO; the person sets and clears their own; anything else is a 400", async () => {
    await users.createUser(sys, 'alice', PW);
    const alice = ApiContext.from({ username: 'alice', role: 'user' }, engine);
    expect(await users.preferences(alice)).toEqual({ date_format: '' });
    for (const fmt of DATE_FORMATS) {
      expect(await users.setDateFormat(alice, fmt)).toBe(fmt);
      expect(await users.preferences(alice)).toEqual({ date_format: fmt });
    }
    expect(await users.setDateFormat(alice, ' MM/dd/yyyy ')).toBe('MM/dd/yyyy');
    await expect(users.setDateFormat(alice, 'dd-MMM-yy')).rejects.toMatchObject({ status: 400 });
    await expect(users.setDateFormat(alice, '<script>')).rejects.toMatchObject({ status: 400 });
    expect(await users.preferences(alice)).toEqual({ date_format: 'MM/dd/yyyy' }); // a refusal changed nothing
    expect(await users.setDateFormat(alice, '')).toBe('');
    expect(await users.preferences(alice)).toEqual({ date_format: '' });
  });

  it("is the caller's own: setting it never touches another account", async () => {
    await users.createUser(sys, 'alice', PW);
    await users.createUser(sys, 'bob', PW);
    await users.setDateFormat(ApiContext.from({ username: 'alice', role: 'user' }, engine), 'dd.MM.yyyy');
    expect(await users.preferences(ApiContext.from({ username: 'bob', role: 'user' }, engine))).toEqual({ date_format: '' });
  });

  it('offers exactly the ngdpbase choices', () => {
    expect([...DATE_FORMATS]).toEqual(['auto', 'MM/dd/yyyy', 'dd/MM/yyyy', 'dd.MM.yyyy', 'yyyy/MM/dd', 'yyyy-MM-dd', 'yyyy-MM-dd HH:mm']);
  });
});

describe('UsersManager — last sign-in and sign-in count (yourphr#1110)', () => {
  const statsOf = async (username: string) => {
    const r = await users.record(username);
    return { lastLogin: r?.lastLogin, loginCount: r?.loginCount };
  };

  it('starts at never / 0; a successful password sign-in sets last_login and increments the count', async () => {
    await users.createUser(sys, 'alice', PW);
    await users.createUser(sys, 'ops', PW, 'admin');
    const ops = ApiContext.from({ username: 'ops', role: 'admin' }, engine);
    expect(await statsOf('alice')).toEqual({ lastLogin: '', loginCount: 0 });
    expect((await users.listUsers(ops)).find((u) => u.username === 'alice')).toMatchObject({ last_login: null, login_count: 0 });
    expect((await sessions.signIn('alice', { password: PW }, REQ, 1_000)).ok).toBe(true);
    expect(await statsOf('alice')).toEqual({ lastLogin: '1970-01-01T00:16:40.000Z', loginCount: 1 });
    expect((await users.listUsers(ops)).find((u) => u.username === 'alice')).toMatchObject({
      last_login: '1970-01-01T00:16:40.000Z',
      login_count: 1,
    });
    expect((await sessions.signIn('alice', { password: PW }, REQ, 2_000)).ok).toBe(true);
    expect(await statsOf('alice')).toEqual({ lastLogin: '1970-01-01T00:33:20.000Z', loginCount: 2 });
  });

  it('a failed attempt leaves the fields untouched', async () => {
    await users.createUser(sys, 'alice', PW);
    await sessions.signIn('alice', { password: PW }, REQ, 1_000);
    const before = await statsOf('alice');
    expect((await sessions.signIn('alice', { password: 'wrong-but-long-enough' }, REQ, 1_100)).ok).toBe(false);
    expect(await statsOf('alice')).toEqual(before);
  });

  it('session refresh and issueFor (a re-issued token) do not count', async () => {
    await users.createUser(sys, 'alice', PW);
    const token = ((await sessions.signIn('alice', { password: PW }, REQ, 1_000)) as { token: string }).token;
    const afterSignIn = await statsOf('alice');
    expect(afterSignIn.loginCount).toBe(1);
    // slidingSeconds is 100 in boot(); half-window renewal is at 1060.
    const late = await sessions.verify(token, 1_060);
    expect(late.ok && !!late.renewed).toBe(true);
    expect(await statsOf('alice')).toEqual(afterSignIn);
    expect((await sessions.issueFor('alice', 1_200))).toEqual(expect.any(String));
    expect(await statsOf('alice')).toEqual(afterSignIn);
  });
});

describe('UsersManager — an account\'s own email address (yourphr#792)', () => {
  it('starts empty; the person sets, changes and clears their own; a non-address is a 400', async () => {
    await users.createUser(sys, 'alice', PW);
    const alice = ApiContext.from({ username: 'alice', role: 'user' }, engine);
    expect(await users.email(alice)).toBe('');
    expect(await users.setEmail(alice, '  alice@example.org ')).toBe('alice@example.org');
    expect(await users.email(alice)).toBe('alice@example.org');
    await expect(users.setEmail(alice, 'not an address')).rejects.toMatchObject({ status: 400 });
    await expect(users.setEmail(alice, 'a@b.org, c@d.org')).rejects.toMatchObject({ status: 400 });
    expect(await users.email(alice)).toBe('alice@example.org'); // a refusal changed nothing
    expect(await users.setEmail(alice, '')).toBe('');
    expect(await users.email(alice)).toBe('');
  });

  it('the Users list says whether an account has an address, never the address', async () => {
    await users.createUser(sys, 'alice', PW);
    await users.createUser(sys, 'bob', PW);
    await users.setEmail(ApiContext.from({ username: 'alice', role: 'user' }, engine), 'alice@example.org');
    const admin = ApiContext.from({ username: 'root', role: 'admin' }, engine);
    const listed = await users.listUsers(admin);
    expect(listed.map((u) => [u.username, u.has_email])).toEqual([['alice', true], ['bob', false]]);
    expect(JSON.stringify(listed)).not.toContain('alice@example.org');
  });

  it('recipients: exactly the accounts holding the role that gave an address; a member may not ask', async () => {
    await users.createUser(sys, 'root', PW, 'admin');
    await users.createUser(sys, 'ops', PW, 'admin');
    await users.createUser(sys, 'alice', PW);
    const as = (u: string, role: string) => ApiContext.from({ username: u, role }, engine);
    await users.setEmail(as('root', 'admin'), 'root@example.org');
    await users.setEmail(as('alice', 'user'), 'alice@example.org');
    expect(await users.recipients(sys, 'admin')).toEqual([{ username: 'root', email: 'root@example.org' }]);
    await expect(users.recipients(as('alice', 'user'), 'admin')).rejects.toMatchObject({ status: 403 });
    // A stored role the instance no longer defines is not that role here either (yourphr#648).
    await provider.setRoleForTest('root', 'wizard');
    expect(await users.recipients(sys, 'admin')).toEqual([]);
  });
});

describe('UsersManager — the test-account flag (yourphr#919, ngdpbase#1805)', () => {
  it('is false for an ordinary account and set at create by an admin; the Users list shows it', async () => {
    await users.createUser(sys, 'alice', PW);
    await users.createUser(sys, 'sandbox-epic', PW, 'user', { isTest: true });
    expect(await users.isTest('alice')).toBe(false);
    expect(await users.isTest('sandbox-epic')).toBe(true);
    expect(await users.isTest('ghost')).toBe(false);
    const admin = ApiContext.from({ username: 'root', role: 'admin' }, engine);
    expect((await users.listUsers(admin)).map((u) => [u.username, u.is_test])).toEqual([['alice', false], ['sandbox-epic', true]]);
    expect(lines).toContain('test created sandbox-epic as a test account');
  });

  it('an admin marks and unmarks it, logged once per real change; a member may not; unknown is 404', async () => {
    await users.createUser(sys, 'alice', PW);
    const admin = ApiContext.from({ username: 'root', role: 'admin' }, engine);
    await users.setTest(admin, 'alice', true);
    await users.setTest(admin, 'alice', true); // no change, no line
    expect(await users.isTest('alice')).toBe(true);
    expect(lines.filter((l) => l.includes('test account'))).toEqual(['root changed alice: test account false -> true']);
    await expect(users.setTest(ApiContext.from({ username: 'alice', role: 'user' }, engine), 'alice', false)).rejects.toMatchObject({ status: 403 });
    await expect(users.setTest(admin, 'ghost', true)).rejects.toMatchObject({ status: 404 });
    await users.setTest(admin, 'alice', false);
    expect(await users.isTest('alice')).toBe(false);
    // A system principal (demo provisioning) may set it, as it may create an account; logged the same way.
    await users.setTest(ApiContext.system('demo-provisioning', 'alice', engine), 'alice', true);
    expect(await users.isTest('alice')).toBe(true);
    expect(lines).toContain('demo-provisioning changed alice: test account false -> true');
  });

  it('a session carries it into the request context, read live: unmarking takes effect on the next request', async () => {
    await users.createUser(sys, 'tess', PW, 'user', { isTest: true });
    const token = (await sessions.issueFor('tess'))!;
    const first = await sessions.verify(token);
    expect(first.ok && ApiContext.from(first.principal, engine).isTest).toBe(true);
    await users.setTest(ApiContext.from({ username: 'root', role: 'admin' }, engine), 'tess', false);
    const second = await sessions.verify(token);
    expect(second.ok && ApiContext.from(second.principal, engine).isTest).toBe(false);
    expect(ApiContext.system('worker', 'tess', engine).isTest).toBe(false);
  });
});

describe('SessionsManager — server-side sessions: signing out ends the session (yourphr#814)', () => {
  const tokenOf = async (at: number): Promise<string> => ((await sessions.signIn('alice', { password: PW }, REQ, at)) as { token: string }).token;
  const ctxOf = async (token: string, at: number): Promise<ApiContext> => {
    const v = await sessions.verify(token, at);
    if (!v.ok) throw new Error('not signed in');
    return ApiContext.from(v.principal, engine);
  };

  it('a token is rejected after sign-out, even though its signature and expiry are still good', async () => {
    await users.createUser(sys, 'alice', PW);
    const t = await tokenOf(1000);
    expect((await sessions.verify(t, 1010)).ok).toBe(true);
    expect(await sessions.signOut(t)).toBe(true);
    expect((await sessions.verify(t, 1011)).ok).toBe(false);
    expect(await sessions.signOut(t)).toBe(false); // already ended: quiet
  });

  it('a renewed token names the same session, so signing out with either ends both', async () => {
    await users.createUser(sys, 'alice', PW);
    const t = await tokenOf(1000);
    const renewed = (await sessions.verify(t, 1060)) as { ok: true; renewed: string };
    expect(renewed.renewed).toBeTruthy();
    await sessions.signOut(t);
    expect((await sessions.verify(renewed.renewed, 1070)).ok).toBe(false);
  });

  it('one device signing out leaves the others; a forged or garbage token ends nothing', async () => {
    await users.createUser(sys, 'alice', PW);
    const a = await tokenOf(1000);
    const b = await tokenOf(1001);
    expect(await sessions.signOut('garbage')).toBe(false);
    const [payload] = b.split('.');
    expect(await sessions.signOut(`${payload}.${Buffer.alloc(32).toString('base64url')}`)).toBe(false);
    await sessions.signOut(a);
    expect((await sessions.verify(a, 1010)).ok).toBe(false);
    expect((await sessions.verify(b, 1010)).ok).toBe(true);
  });

  it('lists the caller\'s own live sessions, marks the current one, and ends one by id — never someone else\'s', async () => {
    await users.createUser(sys, 'alice', PW);
    await users.createUser(sys, 'bob', PW);
    const a1 = await tokenOf(1000);
    const a2 = await tokenOf(1001);
    const bob = ((await sessions.signIn('bob', { password: PW }, REQ, 1002)) as { token: string }).token;
    const alice = await ctxOf(a1, 1010);
    const list = await sessions.listSessions(alice, 1010);
    expect(list).toHaveLength(2);
    expect(list.filter((x) => x.current)).toHaveLength(1);
    expect(list.find((x) => x.current)!.id).toBe(alice.sessionId);
    const other = list.find((x) => !x.current)!;
    const bobCtx = await ctxOf(bob, 1010);
    await expect(sessions.revokeSession(bobCtx, other.id)).rejects.toMatchObject({ status: 404 });
    await expect(sessions.revokeSession(alice, 'no-such-session')).rejects.toMatchObject({ status: 404 });
    await sessions.revokeSession(alice, other.id);
    expect((await sessions.verify(a2, 1011)).ok).toBe(false);
    expect((await sessions.verify(a1, 1011)).ok).toBe(true);
    // past their expiry, sessions drop out of the list
    expect(await sessions.listSessions(alice, 1000 + 100)).toHaveLength(0);
  });

  it('sign-out-everywhere and deleting the account remove every record; an agent context may not list them', async () => {
    await users.createUser(sys, 'alice', PW);
    const t = await tokenOf(1000);
    const alice = await ctxOf(t, 1010);
    await sessions.revokeAll(alice);
    expect(await sessions.listSessions(ApiContext.from({ username: 'alice', role: 'user' }, engine), 1010)).toHaveLength(0);
    const agent = ApiContext.agent('alice', { id: 'x', name: 'bot', scopes: [] }, engine);
    await expect(sessions.listSessions(agent, 1010)).rejects.toMatchObject({ status: 403 });
    await expect(sessions.revokeSession(agent, 'x')).rejects.toMatchObject({ status: 403 });
  });
});

describe('SessionsManager — sign-in, tokens, revocation, throttling, cardinality', () => {
  it('signs in with a token carrying the generation; wrong password and unknown account get the one generic error', async () => {
    await users.createUser(sys, 'alice', PW);
    const ok = await sessions.signIn('alice', { password: PW }, REQ, 1000);
    expect(ok.ok).toBe(true);
    const v = await sessions.verify((ok as { token: string }).token, 1010);
    expect(v).toMatchObject({ ok: true, principal: { username: 'alice', role: 'user', tokenGeneration: 0 } });
    expect(await sessions.signIn('alice', { password: 'wrong-but-long-enough' }, REQ, 1000)).toEqual({ ok: false, error: GENERIC_SIGNIN_ERROR });
    expect(await sessions.signIn('ghost', { password: PW }, REQ, 1000)).toEqual({ ok: false, error: GENERIC_SIGNIN_ERROR });
  });

  it('revocation: a password change, a sign-out-everywhere, and a generation bump all end the session', async () => {
    await users.createUser(sys, 'alice', PW);
    const alice = ApiContext.from({ username: 'alice', role: 'user' }, engine);
    const t1 = (await sessions.signIn('alice', { password: PW }, REQ, 1)) as { token: string };
    await users.changePassword(alice, PW, 'another-long-password');
    expect((await sessions.verify(t1.token, 2)).ok).toBe(false);
    const t2 = (await sessions.signIn('alice', { password: 'another-long-password' }, REQ, 3)) as { token: string };
    await sessions.revokeAll(alice);
    expect((await sessions.verify(t2.token, 4)).ok).toBe(false);
    expect(await sessions.issueFor('nobody')).toBeUndefined();
    expect((await sessions.verify((await sessions.issueFor('alice'))!, 5)).ok).toBe(true);
    await expect(sessions.revokeAll(ApiContext.anonymous(engine))).rejects.toBeInstanceOf(ApiError);
  });

  it('sliding TTL renews inside the half-window and never past the absolute cap', async () => {
    await users.createUser(sys, 'alice', PW);
    const t = ((await sessions.signIn('alice', { password: PW }, REQ, 1000)) as { token: string }).token;
    expect((await sessions.verify(t, 1040)) as object).not.toHaveProperty('renewed');
    const late = await sessions.verify(t, 1060);
    expect(late.ok && !!late.renewed).toBe(true);
    expect((await sessions.verify(t, 1100)).ok).toBe(false);
    const renewed = (late as { renewed: string }).renewed;
    expect((await sessions.verify(renewed, 1120)).ok).toBe(true);
    expect((await sessions.verify(renewed, 1250)).ok).toBe(false);
  });

  it('throttles per account AND per IP, and the window slides', async () => {
    await users.createUser(sys, 'alice', PW);
    await users.createUser(sys, 'bob', PW);
    for (let i = 0; i < 2; i++) await sessions.signIn('alice', { password: 'wrong-but-long-enough' }, { remoteAddr: '203.0.113.5' }, 100 + i);
    expect((await sessions.signIn('alice', { password: PW }, { remoteAddr: '203.0.113.9' }, 110)).ok).toBe(false);
    expect((await sessions.signIn('bob', { password: PW }, { remoteAddr: '203.0.113.5' }, 111)).ok).toBe(false);
    expect((await sessions.signIn('bob', { password: PW }, { remoteAddr: '203.0.113.77' }, 112)).ok).toBe(true);
    expect((await sessions.signIn('alice', { password: PW }, { remoteAddr: '203.0.113.9' }, 200)).ok).toBe(true);
  });

  it('TOOTH: a mistyped throttle setting does not silently switch the throttle OFF (yourphr#698)', async () => {
    // `Number('5 tries')` is NaN and `recent.length >= NaN` is FALSE — so the brute-force limit
    // used to fail OPEN on a typo, with nothing logged and nothing refused. It falls back now.
    const failOpen = new SessionsManager(engine, [new PasswordAuthProvider()], {
      throttle: { maxFailures: '5 tries' as unknown as number, windowSeconds: 60 },
    });
    for (let i = 0; i < 5; i++) failOpen.throttle.recordFailure('acct:alice', 100 + i);
    expect(failOpen.throttle.isLimited('acct:alice', 110)).toBe(true);
  });

  it('a mistyped session TTL falls back rather than refusing every token (yourphr#698)', async () => {
    // NaN exp survives JSON.stringify as null, which decodeToken rejects: nobody signs in, and
    // the reason appears nowhere.
    await users.createUser(sys, 'carol', PW);
    const bad = new SessionsManager(engine, [new PasswordAuthProvider()], {
      session: { slidingSeconds: '60m' as unknown as number, absoluteSeconds: 250 },
    });
    const signedIn = await bad.signIn('carol', { password: PW }, { remoteAddr: '203.0.113.5' }, 100);
    expect(signedIn.ok).toBe(true);
    expect((await bad.verify((signedIn as { token: string }).token, 200)).ok).toBe(true);
  });

  it('persists an upgraded hash after a legacy sign-in without bumping the generation', async () => {
    const { default: bcryptjs } = await import('bcryptjs');
    await users.importLegacy(ApiContext.system('migration', '', engine), [{ username: 'jim', passwordHash: bcryptjs.hashSync('go-era-password-long', 4), tokenGeneration: 3, role: 'user' }]);
    const r = await sessions.signIn('jim', { password: 'go-era-password-long' }, REQ, 1);
    expect(r.ok).toBe(true);
    const rec = await users.record('jim');
    expect(rec?.passwordHash.startsWith('scrypt$')).toBe(true);
    expect(rec?.tokenGeneration).toBe(3);
  });

  it('ALL-OF factors: password alone does not sign in when totp is also required; a missing factor provider refuses to boot', async () => {
    await boot(['password', 'totp'], [new PasswordAuthProvider(), new Totp()]);
    await users.createUser(sys, 'alice', PW);
    // Each refusal counts against the throttle (2 per window here), so the attempts sit in separate windows.
    expect((await sessions.signIn('alice', { password: PW }, REQ, 1)).ok).toBe(false);
    expect((await sessions.signIn('alice', { password: PW, totp: '000000' }, REQ, 100)).ok).toBe(false);
    expect((await sessions.signIn('alice', { totp: '123456' }, REQ, 200)).ok).toBe(false);
    expect((await sessions.signIn('alice', { password: PW, totp: '123456' }, REQ, 300)).ok).toBe(true);
    await expect(boot(['password', 'totp'], [new PasswordAuthProvider()])).rejects.toThrow('no such auth provider');
  });
});
