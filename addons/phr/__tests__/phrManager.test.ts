import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { buildAddonHost, openAddonTestDatabase } from '@jwilleke/ngdpbase-types/testing';
import type { Decision, PermissionSubject } from '@jwilleke/ngdpbase-types';
import { PHR_MIGRATIONS, PHR_LEDGER_TABLE } from '../managers/migrations.js';
import { PhrRecordStore, type Db } from '../managers/PhrRecordStore.js';
import { PhrManager, type PhrCaller } from '../managers/PhrManager.js';

const defaults = JSON.parse(readFileSync(new URL('../config/default-config.json', import.meta.url), 'utf8')) as Record<string, unknown>;

class Refused extends Error {
  constructor(public readonly permission: string, public readonly reason: string | undefined) { super(`refused ${permission}`); }
}

/** A signed-in caller. `actingFor` makes it a proxy: core sets the subject to the user represented. */
function caller(username: string | null, opts: { actingFor?: string } = {}): PhrCaller {
  const subject = username === null ? null : ({
    username: opts.actingFor ?? username,
    roles: ['reader'],
    isAuthenticated: true,
    ...(opts.actingFor ? { viaProxy: { actor: username, grantId: 'g1' } } : {})
  } as unknown as PermissionSubject);
  return {
    subject,
    ipAddress: '127.0.0.1',
    enforceDeny: async (permission: string, decision: Decision) => { throw new Refused(permission, decision.reason); }
  };
}

const allowAll = async (): Promise<Decision> => ({ permit: true, applicable: true, reason: 'test-allow', policyIds: [] });
const denyAll = async (): Promise<Decision> => ({ permit: false, applicable: true, reason: 'test-deny', policyIds: [] });

const observation = (id: string, text: string) => ({ resourceType: 'Observation', id, code: { text } });

describe('PhrManager', () => {
  let db: Db & { close(): void };
  let audit: Record<string, unknown>[];
  let make: (decide?: typeof allowAll, optedIn?: (c: PhrCaller) => Promise<string | null>) => PhrManager;

  beforeEach(() => {
    // declaredBy: the test database must match phr's own declaration, as a site would require.
    db = openAddonTestDatabase<Db & { close(): void }>('phr', { migrations: PHR_MIGRATIONS, ledgerTable: PHR_LEDGER_TABLE }, { slug: 'phr', defaults });
    audit = [];
    const host = buildAddonHost('phr', defaults);
    // A durable sink, as core's AuditManager is: phr's events are on-failure "refuse", so core
    // refuses the action outright when the sink can't promise the record is written.
    const sink = { logAuditEvent: async (e: Record<string, unknown>) => { audit.push(e); return 'id'; }, flushAuditQueue: async () => {} };
    make = (decide = allowAll, optedIn: (c: PhrCaller) => Promise<string | null> = async () => null) => new PhrManager({
      store: new PhrRecordStore(db),
      decide,
      recordAudit: (event) => host.recordAuditEvent(sink, event),
      host,
      optedIn,
      identityOf: async (c) => `urn:test:${c.username}`,
      // An @id that names no account has no username.
      usernameOf: async (id) => (id.startsWith('urn:test:') ? id.slice('urn:test:'.length) : null)
    });
  });
  afterEach(() => db.close());

  it('lets a user write and read their own records', async () => {
    const phr = make();
    await phr.write(caller('alice'), observation('o1', 'Glucose'), 'folder');
    const got = await phr.read(caller('alice'), 'Observation', 'o1');
    expect(got?.resource.code).toEqual({ text: 'Glucose' });
    expect(got?.versionId).toBe('1');
  });

  it('never lets one user read another user\'s records, by any method', async () => {
    const phr = make();
    await phr.write(caller('alice'), observation('o1', 'Glucose'), 'folder');
    await expect(phr.read(caller('bob'), 'Observation', 'o1', 'alice')).rejects.toBeInstanceOf(Refused);
    await expect(phr.list(caller('bob'), 'Observation', 'alice')).rejects.toBeInstanceOf(Refused);
    await expect(phr.history(caller('bob'), 'Observation', 'o1', 'alice')).rejects.toBeInstanceOf(Refused);
    await expect(phr.write(caller('bob'), observation('o1', 'Changed'), 'folder', 'urn:test:alice')).rejects.toBeInstanceOf(Refused);
    await expect(phr.remove(caller('bob'), 'Observation', 'o1', 'alice')).rejects.toBeInstanceOf(Refused);
    // And bob's own space doesn't see alice's record either.
    expect(await phr.read(caller('bob'), 'Observation', 'o1')).toBeUndefined();
    expect(await phr.list(caller('bob'), 'Observation')).toEqual([]);
    expect((await phr.read(caller('alice'), 'Observation', 'o1'))?.resource.code).toEqual({ text: 'Glucose' });
  });

  it('keeps two users\'s records with the same id apart', async () => {
    const phr = make();
    await phr.write(caller('alice'), observation('same', 'Alice'), 'epic');
    await phr.write(caller('bob'), observation('same', 'Bob'), 'epic');
    expect((await phr.read(caller('alice'), 'Observation', 'same'))?.resource.code).toEqual({ text: 'Alice' });
    expect((await phr.read(caller('bob'), 'Observation', 'same'))?.resource.code).toEqual({ text: 'Bob' });
  });

  it('refuses a signed-out caller', async () => {
    await expect(make().list(caller(null), 'Observation')).rejects.toBeInstanceOf(Refused);
  });

  it('refuses when core\'s decision point says no, and a refused list is a refusal, not an empty list', async () => {
    const phr = make(denyAll);
    await expect(phr.list(caller('alice'), 'Observation')).rejects.toMatchObject({ permission: 'phr-read', reason: 'test-deny' });
  });

  it('lets a proxy act for the user represented, and names the proxy in the audit', async () => {
    const phr = make();
    await phr.write(caller('mom'), observation('o1', 'Blood pressure'), 'folder');
    const got = await phr.read(caller('jim', { actingFor: 'mom' }), 'Observation', 'o1');
    expect(got?.resource.code).toEqual({ text: 'Blood pressure' });
    const last = audit.at(-1)!;
    expect(last.user).toBe('mom');
    expect(last.actor).toBe('jim');
    // The audit names the owner by username (core's per-user view matches it until ngdpbase#2041).
    expect((last.metadata as Record<string, unknown>).owner).toBe('mom');
  });

  it('a proxy for one user can\'t reach a third user', async () => {
    const phr = make();
    await phr.write(caller('carol'), observation('o1', 'Private'), 'folder');
    await expect(phr.read(caller('jim', { actingFor: 'mom' }), 'Observation', 'o1', 'urn:test:carol')).rejects.toBeInstanceOf(Refused);
  });

  it('audits every call, allowed and refused, with the owner and never the content', async () => {
    const phr = make();
    await phr.write(caller('alice'), observation('o1', 'Glucose 112 mg/dL'), 'folder');
    await phr.read(caller('alice'), 'Observation', 'o1');
    await phr.read(caller('bob'), 'Observation', 'o1', 'urn:test:alice').catch(() => undefined);
    expect(audit.map(e => [e.action, e.result, (e.metadata as Record<string, unknown>).owner])).toEqual([
      // Stored owners are identity @ids; the audit names the owner by username,
      // read from the stored owner, until core moves audit to @id (ngdpbase#2041).
      ['phr-write', 'allow', 'alice'],
      ['phr-read', 'allow', 'alice'],
      ['phr-read', 'deny', 'alice']
    ]);
    expect(audit.every(e => String(e.eventType).includes('phr-'))).toBe(true);
    expect(JSON.stringify(audit)).not.toContain('Glucose');
  });

  it('keeps history and versions, and refuses a second source writing the same record', async () => {
    const phr = make();
    await phr.write(caller('alice'), observation('o1', 'v1'), 'folder');
    await phr.write(caller('alice'), observation('o1', 'v2'), 'folder');
    expect((await phr.history(caller('alice'), 'Observation', 'o1')).map(r => r.versionId)).toEqual(['2', '1']);
    await expect(phr.write(caller('alice'), observation('o1', 'other'), 'epic')).rejects.toMatchObject({ status: 409 });
  });

  it('removes a record for its owner only', async () => {
    const phr = make();
    await phr.write(caller('alice'), observation('o1', 'x'), 'folder');
    expect(await phr.remove(caller('alice'), 'Observation', 'o1')).toBe(true);
    expect(await phr.read(caller('alice'), 'Observation', 'o1')).toBeUndefined();
  });

  it('refuses the action when its audit record can\'t be written', async () => {
    const host = buildAddonHost('phr', defaults);
    const broken = { logAuditEvent: async () => { throw new Error('disk full'); }, flushAuditQueue: async () => {} };
    const phr = new PhrManager({ store: new PhrRecordStore(db), decide: allowAll, recordAudit: (e) => host.recordAuditEvent(broken, e), host, optedIn: async () => null, identityOf: async (c) => `urn:test:${c.username}`, usernameOf: async (id) => id.replace('urn:test:', '') });
    await expect(phr.write(caller('alice'), observation('o1', 'x'), 'folder')).rejects.toThrow();
    expect(db.prepare('SELECT COUNT(*) AS n FROM phr_resources').get()).toEqual({ n: 0 });
  });

  it('refuses every read and write until the user has turned health records on and accepted phr\'s terms', async () => {
    let gate: string | null = 'health records are off';
    const phr = make(allowAll, async () => gate);
    await expect(phr.write(caller('alice'), observation('o1', 'Private'), 'folder')).rejects.toBeInstanceOf(Refused);
    gate = "phr's terms are not accepted";
    await expect(phr.list(caller('alice'), 'Observation')).rejects.toBeInstanceOf(Refused);
    expect(audit.filter((e) => e.result === 'deny').map((e) => e.reason)).toEqual(['not-opted-in', 'not-opted-in']);
    gate = null;
    await phr.write(caller('alice'), observation('o1', 'Private'), 'folder');
    expect((await phr.list(caller('alice'), 'Observation')).length).toBe(1);
  });

  it('hands core a decision with policyIds (empty: no policy decided) when the door refuses on its own rule', async () => {
    const seen: Decision[] = [];
    const watching = (username: string): PhrCaller => ({ ...caller(username), enforceDeny: async (_permission: string, decision: Decision) => { seen.push(decision); throw new Refused('x', decision.reason); } });
    // Not the owner: the door's own rule refuses, after core's PDP permitted.
    await expect(make().read(watching('bob'), 'Observation', 'o1', 'alice')).rejects.toBeInstanceOf(Refused);
    // Not opted in: also the door's own rule.
    await expect(make(allowAll, async () => 'health records are off').list(watching('alice'), 'Observation')).rejects.toBeInstanceOf(Refused);
    expect(seen.map((d) => d.reason)).toEqual(['not-the-owner', 'not-opted-in']);
    for (const d of seen) expect(d.policyIds).toEqual([]);
  });

  it('never puts an @id in the audit\'s owner: an owner with no account is left out', async () => {
    const phr = make();
    await phr.read(caller('bob'), 'Observation', 'o1', 'urn:uuid:no-such-account').catch(() => undefined);
    const last = audit[audit.length - 1];
    expect(last.result).toBe('deny');
    expect(last.metadata as Record<string, unknown>).not.toHaveProperty('owner');
    expect(JSON.stringify(audit)).not.toContain('urn:');
  });

  it('the database refuses a row nobody owns', () => {
    expect(() => new PhrRecordStore(db).forOwner('')).toThrow();
    expect(() => db.prepare("INSERT INTO phr_resources (owner, resource_type, id, version_id, last_updated, content) VALUES ('', 'Observation', 'x', '1', 'now', '{}')").run()).toThrow();
  });
});
