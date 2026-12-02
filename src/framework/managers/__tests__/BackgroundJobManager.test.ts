import { beforeEach, describe, expect, it } from 'vitest';
import { Engine } from '../../Engine.js';
import { ApiContext } from '../../ApiContext.js';
import { ConfigurationManager } from '../../ConfigurationManager.js';
import { FakeConfigProvider } from '../../providers/__tests__/FakeConfigProvider.js';
import { NotificationManager } from '../NotificationManager.js';
import { BackgroundJobManager, type JobResult } from '../BackgroundJobManager.js';

let engine: Engine;
let jobs: BackgroundJobManager;
let lines: string[];
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

/** A job that waits until released, so a test can look while it runs. */
function gate(): { run: () => Promise<JobResult>; finish: (r: JobResult) => void; throwWith: (m: string) => void } {
  let resolve: (r: JobResult) => void = () => undefined;
  let reject: (e: Error) => void = () => undefined;
  return {
    run: () => new Promise<JobResult>((res, rej) => { resolve = res; reject = rej; }),
    finish: (r) => resolve(r),
    throwWith: (m) => reject(new Error(m)),
  };
}

beforeEach(async () => {
  engine = new Engine();
  lines = [];
  jobs = new BackgroundJobManager(engine, (l) => lines.push(l));
  engine.register('backgroundJobs', jobs);
  await engine.initialize();
});

describe('BackgroundJobManager — ngdpbase\'s job runner (yourphr#856)', () => {
  it('runs a registered job in the background, reports progress, and keeps the result', async () => {
    const g = gate();
    jobs.registerJob({ id: 'x', displayName: 'X', run: (progress) => { progress('step 1 of 2'); return g.run(); } });
    const admin = ApiContext.from({ username: 'ops', role: 'admin' }, engine);
    const runId = jobs.enqueue('x', admin);
    await settle();
    expect(jobs.getStatus(runId)).toMatchObject({ status: 'running', progress: 'step 1 of 2', requestedBy: 'ops' });
    expect(jobs.getActiveJobs()).toHaveLength(1);
    g.finish({ success: true, summary: 'done it' });
    await settle();
    expect(jobs.getStatus(runId)).toMatchObject({ status: 'completed', result: { success: true, summary: 'done it' } });
    expect(jobs.getStatus(runId)?.progress).toBeUndefined();
    expect(jobs.latestRun('x')?.runId).toBe(runId);
    expect(jobs.getActiveJobs()).toHaveLength(0);
  });

  it('one run per job: a second enqueue while it runs returns the same run', async () => {
    const g = gate();
    jobs.registerJob({ id: 'x', displayName: 'X', run: g.run });
    const ctx = ApiContext.system('scheduler', 'scheduler', engine);
    const first = jobs.enqueue('x', ctx);
    expect(jobs.enqueue('x', ctx)).toBe(first);
    g.finish({ success: true });
    await settle();
    expect(jobs.enqueue('x', ctx)).not.toBe(first); // finished, so a new run
  });

  it('a job that throws is a failed run with the reason, never an unhandled rejection', async () => {
    const g = gate();
    jobs.registerJob({ id: 'x', displayName: 'X', run: g.run });
    const runId = jobs.enqueue('x', ApiContext.system('scheduler', 'scheduler', engine));
    g.throwWith('disk full');
    await settle();
    expect(jobs.getStatus(runId)).toMatchObject({ status: 'failed', result: { success: false, error: 'disk full' } });
    expect(lines.some((l) => l.includes('disk full'))).toBe(true);
  });

  it('refuses a job id nobody registered', () => {
    expect(() => jobs.enqueue('nope', ApiContext.system('scheduler', 'scheduler', engine))).toThrow(/unknown job/);
    expect(jobs.latestRun('nope')).toBeUndefined();
  });

  it('start() runs a one-off job nobody registered, and refuses a second run with the same id (yourphr#916)', async () => {
    const g = gate();
    const ctx = ApiContext.from({ username: 'alice', role: 'user' }, engine);
    const def = { id: 'one.off.1', displayName: 'One off', run: g.run };
    const first = jobs.start(def, ctx);
    expect(first.started).toBe(true);
    expect(jobs.isActive('one.off.1')).toBe(true);
    expect(jobs.getRegisteredJobIds()).not.toContain('one.off.1');
    const second = jobs.start(def, ctx);
    expect(second).toEqual({ runId: first.runId, started: false });
    g.finish({ success: true });
    await settle();
    expect(jobs.isActive('one.off.1')).toBe(false);
    expect(jobs.start(def, ctx).started).toBe(true); // finished, so a new run
  });

  it("audience 'requester' tells only the person who asked, keyed so the next run replaces it (yourphr#916)", async () => {
    const e2 = new Engine();
    const notes = new NotificationManager(e2);
    const jobs = new BackgroundJobManager(e2);
    e2.register('configuration', new ConfigurationManager(e2, new FakeConfigProvider(), { env: {} })).register('notifications', notes).register('backgroundJobs', jobs);
    await e2.initialize();
    const engine = e2;
    const g = gate();
    const alice = ApiContext.from({ username: 'alice', role: 'user' }, engine);
    const def = { id: 'one.off.2', displayName: 'Sync of Clinic', audience: 'requester' as const, link: '/sources', run: g.run };
    jobs.start(def, alice);
    g.finish({ success: false, error: 'it broke' });
    await settle();
    expect(notes.getUserNotifications('alice')).toMatchObject([{ level: 'error', title: 'Sync of Clinic failed', link: '/sources' }]);
    expect(notes.getUserNotifications('bob')).toHaveLength(0);
    const g2 = gate();
    jobs.start({ ...def, run: g2.run }, alice);
    g2.finish({ success: true, summary: 'ok' });
    await settle();
    expect(notes.getUserNotifications('alice')).toMatchObject([{ level: 'success', title: 'Sync of Clinic finished' }]);
  });

  it('keeps the run history bounded without losing a job\'s newest run or an active one', async () => {
    const ctx = ApiContext.from({ username: 'alice', role: 'user' }, engine);
    for (let i = 0; i < 520; i++) jobs.start({ id: `bulk.${i}`, displayName: 'Bulk', run: async () => ({ success: true }) }, ctx);
    await settle();
    expect(jobs.latestRun('bulk.519')?.status).toBe('completed');
    const g = gate();
    const held = jobs.start({ id: 'held', displayName: 'Held', run: g.run }, ctx);
    for (let i = 0; i < 520; i++) jobs.start({ id: `more.${i}`, displayName: 'More', run: async () => ({ success: true }) }, ctx);
    await settle();
    expect(jobs.getStatus(held.runId)?.status).toBe('running');
    g.finish({ success: true });
  });
});
