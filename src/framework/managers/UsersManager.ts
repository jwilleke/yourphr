/**
 * Users — the door to accounts (yourphr#611): who exists, their role, their password and the
 * policy on it, bootstrap of the first admin (yourphr#504), recovery when nobody can sign in
 * (yourphr#510), an admin's reset of a member's password (yourphr#511), deletion, and the legal
 * consent that folds in here (the architecture doc's judgment call). Takes the context on every
 * call that acts for someone; the migration tool and the bootstrap act as named system principals.
 *
 * Passwords are the auth provider's to hash and verify; this manager only ever holds the hash on
 * its way to the users provider.
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { BaseManager, type BackupData } from '../BaseManager.js';
import type { Engine } from '../Engine.js';
import { ApiContext, ApiError } from '../ApiContext.js';
import { ACCOUNT_EVENT_CATEGORIES } from '../../account/index.js';
import { isEmailAddress } from '../email-address.js';
import { type BaseUsersProvider, normaliseRole, type Role, type UserRecord } from '../providers/BaseUsersProvider.js';
import type { BaseAuthProvider } from '../providers/BaseAuthProvider.js';
import { isLegacyBcrypt } from '../providers/PasswordAuthProvider.js';

declare module '../Engine.js' {
  interface ManagerRegistry {
    users: UsersManager;
  }
}

/**
 * The account an empty install provisions itself (yourphr#504). Exported because the demo reset's
 * proof has to name the accounts a demo is allowed to hold (yourphr#645), and a second literal
 * 'admin' somewhere else is how that proof would quietly stop matching reality.
 */
export const BOOTSTRAP_ADMIN_USERNAME = 'admin';

/**
 * The role the bootstrap admin is created with, and the one `isAdmin` asks about. A shipped role
 * name (yourphr#623's `yourphr.auth.roles.definitions`), named once here rather than spelled as a
 * literal wherever it is needed — the same reason the account's name is.
 */
export const ADMIN_ROLE = 'admin';

/**
 * The Date Format choices, as ngdpbase offers them on /profile (LocaleUtils.getDateFormatOptions).
 * Stored as chosen; '' means never chosen, which the app shows as ISO yyyy-MM-dd — FHIR's own form.
 */
export const DATE_FORMATS = ['auto', 'MM/dd/yyyy', 'dd/MM/yyyy', 'dd.MM.yyyy', 'yyyy/MM/dd', 'yyyy-MM-dd', 'yyyy-MM-dd HH:mm'] as const;

/** The longest display name kept (yourphr#1109). */
export const MAX_FULL_NAME_LENGTH = 100;

/** The details of an account the person (or an admin) may edit: a display name and an email address. */
export interface AccountDetails {
  full_name: string;
  email: string;
}

/** A partial change to AccountDetails: an absent field is left alone, '' clears it. */
export interface AccountDetailsPatch {
  fullName?: string;
  email?: string;
}

export interface LegacyUser {
  username: string;
  /** The bcrypt hash exactly as Go stored it. */
  passwordHash: string;
  tokenGeneration: number;
  role: string;
}

export interface ImportReport {
  imported: string[];
  skippedExisting: string[];
  admins: string[];
}

export class UsersManager extends BaseManager {
  readonly name = 'users' as const;
  override readonly dependsOn = ['configuration'] as const;
  private minPasswordLength = 12;
  private bootstrapFile?: string;
  private bootstrapUsername?: string;

  private readonly log: (line: string) => void;

  constructor(engine: Engine, private readonly provider: BaseUsersProvider, private readonly passwords: BaseAuthProvider, options: { log?: (line: string) => void } = {}) {
    super(engine);
    this.log = options.log ?? (() => undefined);
  }

  override async initialize(config: Record<string, unknown> = {}): Promise<void> {
    await this.provider.initialize();
    this.minPasswordLength = this.engine.managers.configuration.getInt('yourphr.auth.password.min-length');
    await super.initialize(config);
  }

  // --- what the Sessions manager needs, manager to manager ---

  /** The stored account, for the auth provider to verify against. */
  async record(username: string): Promise<UserRecord | undefined> {
    return this.provider.get(username);
  }

  /** Persist an upgraded hash after a successful legacy sign-in — no generation bump, the password did not change. */
  async rehash(username: string, hash: string): Promise<void> {
    await this.provider.setPasswordHash(username, hash, false);
  }

  /**
   * The role this account effectively holds — the STORED name resolved against the roles this
   * instance defines (yourphr#648). A name the configuration no longer defines resolves to the
   * least-privileged role rather than to whatever it used to mean, because the alternative is an
   * account whose powers are decided by a role definition somebody deleted.
   */
  async roleOf(username: string): Promise<Role | undefined> {
    const stored = (await this.provider.get(username))?.role;
    if (stored === undefined) return undefined;
    const resolved = normaliseRole(stored, this.knownRoles());
    if (resolved !== stored) this.log(`account ${JSON.stringify(username)} holds role ${JSON.stringify(stored)}, which this instance does not define — treating it as ${resolved}`);
    return resolved;
  }

  /** The roles the merged configuration defines; empty with no policy manager, which fails closed. */
  private knownRoles(): string[] {
    return this.engine.has('policy') ? this.engine.managers.policy.roleNames() : [];
  }

  /**
   * Refuse a role this instance does not define, naming the ones it does (yourphr#648). Assignment
   * is where an unknown name has to be caught: accepting it would store a name that resolves to
   * `user` on the next read, so the operator would see the role they asked for in the request and a
   * different one in the account.
   */
  private checkRole(role: Role): Role {
    const known = this.knownRoles();
    if (!known.includes(role)) {
      throw new ApiError(400, `unknown role ${JSON.stringify(role)} — this instance defines ${known.join(', ') || '(no roles: the policy manager is not wired)'}`);
    }
    return role;
  }

  async isAdmin(username: string): Promise<boolean> {
    return (await this.roleOf(username)) === ADMIN_ROLE;
  }

  /** Every session of the account ends (the Sessions manager's sign-out-everywhere). */
  async bumpGeneration(username: string): Promise<void> {
    await this.provider.bumpGeneration(username);
  }

  /**
   * A successful interactive sign-in (yourphr#466, yourphr#1110): the bootstrap password file goes
   * at the first one (a copy in the data dir rides in every backup), and last_login / login_count
   * are recorded. Call this only from a password, passkey, or one-click demo entrance — not from
   * session refresh, a re-issued token after a password change, or an agent token.
   */
  async onSignedIn(username: string, nowSeconds = Math.floor(Date.now() / 1000)): Promise<void> {
    if (this.bootstrapFile && username === this.bootstrapUsername && existsSync(this.bootstrapFile)) {
      rmSync(this.bootstrapFile, { force: true });
      this.bootstrapFile = undefined;
    }
    await this.provider.recordSignIn(username, new Date(nowSeconds * 1000).toISOString());
  }

  // --- the policy ---

  checkPolicy(password: string): void {
    if (password.length < this.minPasswordLength) throw new ApiError(400, `password must be at least ${this.minPasswordLength} characters`);
  }

  private checkUsername(username: string): void {
    if (!/^[a-z0-9][a-z0-9._-]{1,62}$/.test(username)) throw new ApiError(400, 'username must be 2-63 chars: lowercase letters, digits, . _ - (leading alphanumeric)');
  }

  // --- accounts ---

  /** An admin (or a system principal: bootstrap, tests) creates an account. */
  async createUser(ctx: ApiContext, username: string, password: string, role: Role = 'user', options: { isTest?: boolean; fullName?: string; email?: string } = {}): Promise<void> {
    if (ctx.system === '') ctx.require('user-create');
    this.checkUsername(username);
    this.checkPolicy(password);
    if (await this.provider.get(username)) throw new ApiError(400, 'User already exists');
    const isTest = options.isTest === true;
    // The name and address the creator typed (yourphr#1109), checked as an edit would be — before
    // anything is stored, so a bad address does not leave half an account behind.
    const fullName = options.fullName === undefined ? '' : this.checkFullName(options.fullName);
    const email = options.email === undefined ? '' : await this.checkEmail(options.email, username);
    await this.provider.create({ username, passwordHash: this.passwords.hash(password), tokenGeneration: 0, role: this.checkRole(role), isTest, fullName, email });
    if (isTest) this.log(`${ctx.actor} created ${username} as a test account`);
  }

  /** Whether the account is a test account (yourphr#919); false for an unknown name. */
  async isTest(username: string): Promise<boolean> {
    return (await this.provider.get(username))?.isTest === true;
  }

  /**
   * An admin marks or unmarks a test account (yourphr#919, ngdpbase#1805). An attribute, not a
   * role: it decides which providers the account sees (sandbox, never production), nothing more.
   * Logged only when it changes, with the value, as ngdpbase records it on user-edit. A system
   * principal (demo provisioning, yourphr#919) may set it too, as it may create an account.
   */
  async setTest(ctx: ApiContext, username: string, isTest: boolean): Promise<void> {
    if (ctx.system === '') ctx.require('user-edit');
    const stored = await this.provider.get(username);
    if (!stored) throw new ApiError(404, 'no such user');
    const was = stored.isTest;
    if (was === isTest) return;
    if (!(await this.provider.setTest(username, isTest))) throw new ApiError(500, 'could not change the account');
    this.log(`${ctx.actor} changed ${username}: test account ${was} -> ${isTest}`);
  }

  /**
   * Every account, for the admin's Users page: names, roles, when created, last sign-in and how
   * many (yourphr#1110) — never a hash. Whether an account has an email address, not the address
   * itself (yourphr#792): an admin needs to know an alert can reach someone, not to read everyone's
   * inbox name.
   */
  async listUsers(ctx: ApiContext): Promise<{ username: string; full_name: string; role: Role; created_at: string; has_email: boolean; is_test: boolean; last_login: string | null; login_count: number }[]> {
    ctx.require('user-read');
    return (await this.provider.list()).map((u) => ({
      username: u.username,
      full_name: u.fullName,
      role: u.role,
      created_at: u.createdAt,
      has_email: u.email !== '',
      is_test: u.isTest,
      last_login: u.lastLogin !== '' ? u.lastLogin : null,
      login_count: u.loginCount,
    }));
  }

  /** The caller's own email address (yourphr#792), '' when they have not given one. */
  async email(ctx: ApiContext): Promise<string> {
    return (await this.provider.get(ctx.username))?.email ?? '';
  }

  /**
   * The caller sets or clears ('') their own email address (yourphr#792). One address, checked the
   * way the mail manager checks one; the relay has the last word on whether it exists. Only ever
   * used to reach this person through the mail manager — never exported, never shown to others.
   */
  async setEmail(ctx: ApiContext, email: string): Promise<string> {
    return (await this.updateOwnDetails(ctx, { email })).email;
  }

  /** The caller's own display name (yourphr#1109), '' when they have not given one. */
  async fullName(ctx: ApiContext): Promise<string> {
    return (await this.provider.get(ctx.username))?.fullName ?? '';
  }

  /** A display name as stored: trimmed, single-spaced (line breaks become spaces), at most MAX_FULL_NAME_LENGTH, no control or bidi-override characters or angle brackets. '' clears it. */
  private checkFullName(name: string): string {
    const value = String(name ?? '').replace(/\s+/g, ' ').trim();
    if ([...value].length > MAX_FULL_NAME_LENGTH) throw new ApiError(400, `name must be at most ${MAX_FULL_NAME_LENGTH} characters`);
    // Control characters (a line break is already flattened to a space above) would let a name
    // carry a header into a mail; bidi overrides would let it display as something it is not; angle
    // brackets would let it pass for an address in "Name <address>". Other format characters stay:
    // a zero-width non-joiner is part of ordinary names in Persian and others.
    if (/[\p{Cc}\u2028\u2029\u202A-\u202E\u2066-\u2069<>]/u.test(value)) throw new ApiError(400, 'name must not contain control characters or < >');
    return value;
  }

  /**
   * An email address as stored: trimmed, one plain address, or '' to clear. An address belongs to
   * ONE account (yourphr#1109) — compared case-insensitively, since mail does not tell Jim@ from
   * jim@ — so a notice meant for one person cannot reach another and "who has this address" stays
   * a question with one answer. `owner` is the account being edited, which may keep its own address.
   * Accounts that ALREADY share one (stored before this check) are not touched: only a change TO a
   * taken address is refused.
   */
  private async checkEmail(email: string, owner: string): Promise<string> {
    const address = String(email ?? '').trim();
    if (address === '') return '';
    if (!isEmailAddress(address)) throw new ApiError(400, `'${address}' is not an email address`);
    const lower = address.toLowerCase();
    for (const u of await this.provider.list()) {
      if (u.username !== owner && u.email.toLowerCase() === lower) throw new ApiError(409, 'that email address is already used by another account');
    }
    return address;
  }

  /**
   * Apply a patch to one account's name and email, after validating the WHOLE patch (so a bad
   * email does not leave a changed name behind). Returns the details as stored. Records ONE account
   * event when something actually changed — under the owner's own log, with `actor` as who did it.
   * Sign-in is untouched: the account is identified by its username, not by either field, so no
   * session ends and no credential moves (see docs/admin/account-details.md).
   */
  private async applyDetails(actor: ApiContext, owner: string, patch: AccountDetailsPatch): Promise<AccountDetails> {
    const stored = await this.provider.get(owner);
    if (!stored) throw new ApiError(404, 'no such account');
    const fullName = patch.fullName === undefined ? stored.fullName : this.checkFullName(patch.fullName);
    const email = patch.email === undefined ? stored.email : await this.checkEmail(patch.email, owner);
    const changed: string[] = [];
    if (fullName !== stored.fullName) {
      if (!(await this.provider.setFullName(owner, fullName))) throw new ApiError(404, 'no such account');
      changed.push('name');
    }
    if (email !== stored.email) {
      if (!(await this.provider.setEmail(owner, email))) throw new ApiError(404, 'no such account');
      changed.push('email');
    }
    if (changed.length > 0) {
      // Which fields, never their values: the log is read by the person and a name or address in
      // the operator's log would be a copy of personal data nobody asked to keep there.
      this.log(`${actor.actor} changed ${owner}: ${changed.join(' and ')}`);
      await this.recordDetailsChanged(actor, owner);
    }
    return { full_name: fullName, email };
  }

  /** Best effort, like every account event: a change that cannot be logged still happens, and the operator is told. */
  private async recordDetailsChanged(actor: ApiContext, owner: string): Promise<void> {
    if (!this.engine.has('audit')) return;
    try {
      await this.engine.managers.audit.record(ApiContext.system(actor.actor, owner, this.engine), ACCOUNT_EVENT_CATEGORIES.detailsChanged);
    } catch (err) {
      this.log(`users: could not record "${ACCOUNT_EVENT_CATEGORIES.detailsChanged}" for an account: ${(err as Error).message}`);
    }
  }

  /**
   * The caller edits their OWN name and/or email (yourphr#1109). Self only, by construction: the
   * account is `ctx.username`, there is no way to name another. Never through an agent token.
   */
  async updateOwnDetails(ctx: ApiContext, patch: AccountDetailsPatch): Promise<AccountDetails> {
    ctx.requireAuthenticated();
    if (ctx.viaToken) throw new ApiError(403, 'only you can change your account details — sign in to do this');
    return this.applyDetails(ctx, ctx.username, patch);
  }

  /** An admin reads one account's name and email, to edit them (yourphr#1109). The list shows only whether an address exists; this is the on-demand read. */
  async adminDetails(ctx: ApiContext, username: string): Promise<AccountDetails> {
    ctx.require('user-edit');
    const stored = await this.provider.get(username);
    if (!stored) throw new ApiError(404, 'no such user');
    return { full_name: stored.fullName, email: stored.email };
  }

  /** An admin edits one account's name and/or email (yourphr#1109). Needs `user-edit`; the account's own entry in its access log names the admin as actor. */
  async adminUpdateDetails(ctx: ApiContext, username: string, patch: AccountDetailsPatch): Promise<AccountDetails> {
    ctx.require('user-edit');
    return this.applyDetails(ctx, username, patch);
  }

  /** The caller's own display preferences. date_format '' = never chosen (the app shows ISO). */
  async preferences(ctx: ApiContext): Promise<{ date_format: string }> {
    return { date_format: (await this.provider.get(ctx.username))?.dateFormat ?? '' };
  }

  /**
   * The caller sets or clears ('') their own Date Format preference. Only a DATE_FORMATS value is
   * kept — anything else is a 400, never stored. A display setting: no record is rewritten.
   */
  async setDateFormat(ctx: ApiContext, dateFormat: string): Promise<string> {
    ctx.requireAuthenticated();
    const value = String(dateFormat ?? '').trim();
    if (value !== '' && !(DATE_FORMATS as readonly string[]).includes(value)) {
      throw new ApiError(400, `'${value}' is not a date format (one of ${DATE_FORMATS.join(', ')}, or '' for the default)`);
    }
    if (!(await this.provider.setDateFormat(ctx.username, value))) throw new ApiError(404, 'no such account');
    return value;
  }

  /** The usernames holding a role, resolved — who a notification for that role is addressed to. The system or an admin. */
  async holders(ctx: ApiContext, role: Role): Promise<string[]> {
    if (ctx.system === '') ctx.require('user-read');
    const out: string[] = [];
    for (const u of await this.provider.list()) if ((await this.roleOf(u.username)) === role) out.push(u.username);
    return out;
  }

  /**
   * The accounts holding a role that have an email address — who an escalation can reach
   * (ngdpbase's searchUsers('', { role })). The system or an admin; resolved roles, so an account
   * whose stored role this instance no longer defines is not an admin here either.
   */
  async recipients(ctx: ApiContext, role: Role): Promise<{ username: string; email: string }[]> {
    if (ctx.system === '') ctx.require('user-read');
    const out: { username: string; email: string }[] = [];
    for (const u of await this.provider.list()) {
      if (u.email === '') continue;
      if ((await this.roleOf(u.username)) === role) out.push({ username: u.username, email: u.email });
    }
    return out;
  }

  /** The caller changes their own password: the current one must verify, the policy applies, every session ends. */
  async changePassword(ctx: ApiContext, currentPassword: string, newPassword: string, nowSeconds = Math.floor(Date.now() / 1000)): Promise<void> {
    ctx.requireAuthenticated();
    const stored = await this.provider.get(ctx.username);
    const verified = await this.passwords.authenticate(ctx.username, currentPassword, stored, nowSeconds);
    if (!verified.ok) throw new ApiError(401, 'current password is incorrect');
    this.checkPolicy(newPassword);
    if (!(await this.provider.setPasswordHash(ctx.username, this.passwords.hash(newPassword), true))) throw new ApiError(500, 'password change did not apply');
  }

  /**
   * An admin sets a member's password (yourphr#604; the product's #511 — the family case). A
   * generated, policy-compliant password, and a generation bump so whoever holds the old sessions
   * is signed out everywhere. Returned once — the caller shows it, nobody stores it.
   */
  async adminResetPassword(ctx: ApiContext, username: string): Promise<string> {
    ctx.require('user-edit');
    if (!(await this.provider.get(username))) throw new ApiError(404, 'no such user');
    const password = randomBytes(18).toString('base64url'); // 24 chars, always above the policy minimum
    if (!(await this.provider.setPasswordHash(username, this.passwords.hash(password), true))) throw new ApiError(500, 'could not set the password');
    this.log(`${ctx.actor} reset the password for ${username}; every session of that account ended`);
    return password;
  }

  /** How many accounts the instance holds — the admin's database page. */
  async count(ctx: ApiContext): Promise<number> {
    if (ctx.system === '') ctx.require('user-read');
    return this.provider.count();
  }

  /** The caller deletes their own account (the rest of what they own is the app's to remove first). */
  async deleteSelf(ctx: ApiContext): Promise<boolean> {
    ctx.requireAuthenticated();
    await this.provider.setConsentAcceptedAt(ctx.username, '');
    return this.provider.delete(ctx.username);
  }

  // --- legal consent (folded in: one small table, one owner) ---

  consentAcceptedAt(ctx: ApiContext): Promise<string> {
    ctx.requireAuthenticated();
    return this.provider.consentAcceptedAt(ctx.username);
  }

  setConsent(ctx: ApiContext, acceptedAt: string): Promise<void> {
    ctx.requireAuthenticated();
    return this.provider.setConsentAcceptedAt(ctx.username, acceptedAt);
  }

  // --- bootstrap and recovery: the proof is filesystem access, not a session ---

  /**
   * Provision the bootstrap admin without the first-run wizard (yourphr#504). The generated password
   * is written 0600 to <dataDir>/.admin_bootstrap_password; the caller logs the PATH only; the file
   * is deleted after the admin's first sign-in.
   *
   * Runs whenever no account is NAMED `admin` — ngdpbase's rule (UserManager.initialize), not "only
   * on an empty table". The empty-table rule left a trap: a store holding other accounts but no
   * admin never regains one. On a public demo that is every restart, because the baseline it resets
   * to holds the demo account and no admin (yourphr#886). Keyed on the name, not the role, so the
   * read-only `demoadmin` never counts. Recreating it is safe: the password is random and readable
   * only by whoever can read the data directory, which is the same proof `reset-password` asks for.
   */
  async bootstrapAdmin(dataDir: string, username = BOOTSTRAP_ADMIN_USERNAME): Promise<{ created: boolean; passwordFile?: string; others?: number }> {
    if (await this.provider.get(username)) return { created: false };
    const others = await this.provider.count();
    const password = randomBytes(24).toString('base64url');
    await this.provider.create({ username, passwordHash: this.passwords.hash(password), tokenGeneration: 0, role: ADMIN_ROLE });
    mkdirSync(dataDir, { recursive: true });
    const file = join(dataDir, '.admin_bootstrap_password');
    writeFileSync(file, password + '\n', { mode: 0o600 });
    this.bootstrapFile = file;
    this.bootstrapUsername = username;
    return { created: true, passwordFile: file, ...(others > 0 ? { others } : {}) };
  }

  /**
   * Does this password verify against the stored account? Asked by demo provisioning at boot
   * (yourphr#643), which must know whether the configured credential still matches before it
   * rotates one. Passwords are this manager's resource, so the question is answered here rather
   * than by a caller reaching for the hash — the manager-is-the-only-door rule from yourphr#608.
   *
   * Not a sign-in: no throttle entry, no generation check, no token. A boot-time check that spent
   * throttle budget would let a restart loop lock the account out of its own front door.
   */
  async passwordMatches(username: string, password: string, nowSeconds = Math.floor(Date.now() / 1000)): Promise<boolean> {
    const stored = await this.provider.get(username);
    if (!stored) return false;
    return (await this.passwords.authenticate(username, password, stored, nowSeconds)).ok;
  }

  /**
   * Set a generated password on an existing account at boot, ending every session of it
   * (yourphr#643). No ApiContext for the same reason bootstrapAdmin and recoverAccess have none:
   * this runs before anyone is asking, so there is no actor to check — the proof is that you are
   * the process, not that you hold a session.
   *
   * Deliberately NOT reachable from a route. The only caller is demo provisioning, which chooses
   * the password itself; a route that set a caller-supplied password with no permission check
   * would be an account-takeover primitive.
   */
  async provisionPassword(username: string, password: string): Promise<boolean> {
    return this.provider.setPasswordHash(username, this.passwords.hash(password), true);
  }

  /** Recovery when nobody can sign in (yourphr#510): a fresh password, 0600 in the data dir, every session ended. */
  async recoverAccess(dataDir: string, username: string): Promise<{ passwordFile: string }> {
    if (!(await this.provider.get(username))) throw new Error(`no such account: ${username}`);
    const password = randomBytes(24).toString('base64url');
    if (!(await this.provider.setPasswordHash(username, this.passwords.hash(password), true))) throw new Error('recovery did not apply');
    mkdirSync(dataDir, { recursive: true });
    const file = join(dataDir, '.recovery_password');
    writeFileSync(file, password + '\n', { mode: 0o600 });
    return { passwordFile: file };
  }

  // --- the migration (yourphr#583, #597): one-way, as a system principal ---

  async importLegacy(ctx: ApiContext, users: LegacyUser[]): Promise<ImportReport> {
    if (ctx.system === '') throw new ApiError(403, 'the legacy import is a system operation');
    const report: ImportReport = { imported: [], skippedExisting: [], admins: [] };
    for (const user of users) {
      if (await this.provider.get(user.username)) { report.skippedExisting.push(user.username); continue; }
      if (!isLegacyBcrypt(user.passwordHash)) throw new Error(`refusing to import ${user.username}: password hash is not a Go bcrypt hash`);
      // Go's role name, resolved against what THIS instance defines (yourphr#648). Go had two
      // roles and this stack may have more, so an unmapped name lands on the least-privileged one
      // rather than being invented — an import must never hand out powers the source did not.
      const role = normaliseRole(user.role, this.knownRoles());
      await this.provider.create({ username: user.username, passwordHash: user.passwordHash, tokenGeneration: user.tokenGeneration, role });
      report.imported.push(user.username);
      if (role === ADMIN_ROLE) report.admins.push(user.username);
    }
    return report;
  }

  // --- the base contract ---

  async backup(): Promise<BackupData> {
    // Accounts live in the app database, which the records backup already carries whole (#602).
    return { manager: this.name, takenAt: new Date().toISOString(), payload: { accounts: (await this.provider.list()).map((u) => u.username) } };
  }

  async restore(): Promise<void> {
    throw new ApiError(501, 'accounts are restored with the app database, not live');
  }
}
