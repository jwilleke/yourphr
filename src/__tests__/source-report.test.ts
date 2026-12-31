import { NEEDS_REVIEW, RECORD_ORIGIN } from '../patient-entry/index.js';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStores, type Stores } from '../app.js';
import { createYourPhrServer } from '../server.js';
import { ApiContext } from '../framework/ApiContext.js';



// Drives the real server handler in memory, with signed-in synthetic accounts.
describe('readable report for one source', () => {
  let dir: string;
  let stores: Stores;
  let server: ReturnType<typeof createYourPhrServer>;
  const tokens: Record<string, string> = {};

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'patient-edit-'));
    stores = await openStores(dir, {});
    server = createYourPhrServer({ engine: stores.engine, auth: {} });
    for (const user of ['alice', 'bob']) {
      await stores.users.createUser(ApiContext.system('test', user, stores.engine), user, 'Synthetic-test-password-123!');
      const signed = await stores.sessions.signIn(user, { password: 'Synthetic-test-password-123!' }, { remoteAddr: '127.0.0.1' });
      if (!signed.ok) throw new Error('synthetic sign-in failed');
      tokens[user] = signed.token;
    }
  });

  afterEach(async () => {
    await stores.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function call(method: string, path: string, body?: unknown, user = 'alice'): Promise<{ status: number; body: any; headers: Record<string, string> }> {
    return new Promise((resolve, reject) => {
      const req = Object.assign(new EventEmitter(), {
        method, url: path,
        headers: { ...(user ? { authorization: 'Bearer ' + tokens[user] } : {}), 'content-type': 'application/json', host: 'localhost' },
        socket: Object.assign(new EventEmitter(), { remoteAddress: '127.0.0.1' }),
      });
      let status = 0;
      let headers: Record<string, string> = {};
      const timer = setTimeout(() => reject(new Error('no response to ' + method + ' ' + path)), 3000);
      const res = Object.assign(new EventEmitter(), {
        headersSent: false, writableFinished: false, statusCode: 200,
        setHeader() { return this; },
        getHeader() { return undefined; },
        removeHeader() {},
        writeHead(code: number, h?: Record<string, string>) { status = code; headers = h ?? {}; this.statusCode = code; this.headersSent = true; return this; },
        end(data?: string) {
          clearTimeout(timer);
          this.writableFinished = true;
          EventEmitter.prototype.emit.call(this, 'finish');
          let parsed: any = data;
          try { parsed = data ? JSON.parse(data) : undefined; } catch { /* HTML report */ }
          resolve({ status, body: parsed, headers });
          return this;
        },
      });
      server.emit('request', req, res);
      setImmediate(() => {
        if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body)));
        req.emit('end');
      });
    });
  }
  async function source(user: string, display: string, id: string, text: string) {
    const ctx = ApiContext.system('test', user, stores.engine);
    const added = await stores.sources.add(ctx, { userId: user, display, fhirBaseUrl: 'https://clinic.example.test/fhir', tokenUrl: '', clientId: '', patient: '', resourceTypes: [], accessToken: '', refreshToken: '', expiresAt: 0, platformType: 'fasten', environment: '' });
    const key = 'source-' + added.id;
    await stores.records.writer(ctx, key).upsert({ resourceType: 'Condition', id, code: { text } } as never);
    return key;
  }

  it('downloads a readable report containing only the chosen source', async () => {
    const first = await source('alice', 'Synthetic <Clinic>', 'c1', 'Condition from first clinic <script>');
    const second = await source('alice', 'Other clinic', 'c2', 'Condition from second clinic');
    await stores.records.writer(ApiContext.system('test', 'alice', stores.engine), first).upsert({
      resourceType: 'Condition', id: 'c3', code: { text: 'Unconfirmed condition' },
      meta: { tag: [{ system: RECORD_ORIGIN, code: NEEDS_REVIEW }] },
    } as never);

    const report = await call('GET', '/api/secure/source/' + first + '/export?format=html');
    expect(report.status).toBe(200);
    expect(report.headers['Content-Type']).toContain('text/html');
    expect(report.headers['Content-Disposition']).toMatch(/attachment; filename=yourphr-synthetic-clinic-\d{8}\.html/);
    expect(report.body).toContain('<h1>Report — Synthetic &lt;Clinic&gt;</h1>');
    expect(report.body).toContain('Condition from first clinic &lt;script&gt;');
    expect(report.body).not.toContain('<script>');
    expect(report.body).not.toContain('Condition from second clinic');
    expect(report.body).not.toContain('Unconfirmed condition');

    const raw = await call('GET', '/api/secure/source/' + second + '/export');
    expect(raw.status).toBe(200);
    expect(raw.body.resourceType).toBe('Bundle');
    expect(JSON.stringify(raw.body)).toContain('Condition from second clinic');
  });

  it('does not give the report to another account, an anonymous caller, or for a missing source', async () => {
    const first = await source('alice', 'Private clinic', 'c1', 'Private synthetic condition');
    for (const [id, user, status] of [[first, 'bob', 404], [first, '', 401], ['source-999', 'alice', 404]] as const) {
      const report = await call('GET', '/api/secure/source/' + id + '/export?format=html', undefined, user);
      expect(report.status).toBe(status);
      expect(JSON.stringify(report.body ?? '')).not.toContain('Private synthetic condition');
    }
  });
});
