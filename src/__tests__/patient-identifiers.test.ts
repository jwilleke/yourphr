import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStores, type Stores } from '../app.js';
import { createYourPhrServer } from '../server.js';
import { ApiContext } from '../framework/ApiContext.js';



// Drives the real server handler in memory, with signed-in synthetic accounts.
describe('patient identifiers (yourphr#923)', () => {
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

  async function addSource(display: string, patient: Record<string, unknown>, extra: Record<string, unknown>[] = []) {
    const ctx = ApiContext.system('test', 'alice', stores.engine);
    const added = await stores.sources.add(ctx, { userId: 'alice', display, fhirBaseUrl: 'https://' + String(patient['id']) + '.example.test/fhir', tokenUrl: '', clientId: '', patient: '', resourceTypes: [], accessToken: '', refreshToken: '', expiresAt: 0, platformType: 'fasten', environment: '' });
    const key = 'source-' + added.id;
    await stores.records.writer(ctx, key).upsert(patient as never);
    for (const r of extra) await stores.records.writer(ctx, key).upsert(r as never);
    return { key, ctx };
  }

  const mrn = { type: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v2-0203', code: 'MR' }] }, system: 'urn:clinic:mrn', value: 'MRN-1' };
  const login = { type: { text: 'MYCHARTLOGIN' }, system: 'urn:clinic:login', value: 'SYNTHETIC-LOGIN' };
  const ceid = { type: { text: 'CEID' }, system: 'urn:oid:1.2.840.114350.1.13.0.1.7.5.737384.0', value: 'CEID-1' };

  it('removes login identifiers from every report and export and keeps stored records unchanged', async () => {
    const patient = {
      resourceType: 'Patient', id: 'p1', name: [{ text: 'Synthetic Person' }],
      identifier: [
        login, mrn, ceid,
        { type: { coding: [{ code: 'PORTAL_LOGIN' }] }, system: 'urn:other', value: 'SYNTHETIC-PORTAL' },
        { type: { coding: [{ display: 'Patient username' }] }, value: 'SYNTHETIC-USER' },
        { system: 'urn:example:login-id', value: 'SYNTHETIC-SYSTEM' },
      ],
      text: { status: 'generated', div: '<div xmlns="http://www.w3.org/1999/xhtml">Login: SYNTHETIC-LOGIN</div>' },
    };
    const condition = { resourceType: 'Condition', id: 'c1', code: { text: 'Synthetic condition' }, subject: { reference: 'Patient/p1', identifier: login } };
    const { key, ctx } = await addSource('Synthetic Clinic', patient, [condition]);

    for (const path of [
      '/api/secure/summary/ips',
      '/api/secure/summary/ips?format=json',
      '/api/secure/summary/ips?format=html',
      '/api/secure/source/' + key + '/export',
      '/api/secure/source/' + key + '/export?format=html',
    ]) {
      const res = await call('GET', path);
      expect(res.status, path).toBe(200);
      const body = JSON.stringify(res.body);
      for (const secret of ['SYNTHETIC-LOGIN', 'SYNTHETIC-PORTAL', 'SYNTHETIC-USER', 'SYNTHETIC-SYSTEM']) {
        expect(body, path).not.toContain(secret);
      }
      if (!path.includes('html')) {
        expect(body, path).toContain('MRN-1');
        expect(body, path).toContain('CEID-1');
      }
    }
    const stored = await stores.engine.managers.records.detail(ctx, 'Patient/p1');
    expect(JSON.stringify(stored)).toContain('SYNTHETIC-LOGIN');
  });

  it('names the source of a Patient for display', async () => {
    const { key } = await addSource('Synthetic Clinic', { resourceType: 'Patient', id: 'p1', identifier: [mrn] });
    const list = await call('GET', '/api/secure/resource/fhir?sourceResourceType=Patient');
    expect(list.body.data[0].source_display).toBe('Synthetic Clinic');
    const detail = await call('GET', '/api/secure/resource/fhir/' + key + '/p1');
    expect(detail.body.data.source_display).toBe('Synthetic Clinic');
  });

  it('suggests matching sources without confirming or merging them', async () => {
    const a = await addSource('Clinic A', { resourceType: 'Patient', id: 'a', name: [{ text: 'Synthetic One' }], birthDate: '1980-01-01', identifier: [ceid, login] });
    await addSource('Clinic B', { resourceType: 'Patient', id: 'b', name: [{ text: 'Synthetic Two' }], identifier: [ceid, login] });
    await addSource('Clinic C', { resourceType: 'Patient', id: 'c', identifier: [{ ...ceid, system: 'urn:different' }] });
    await addSource('Clinic D', { resourceType: 'Patient', id: 'd', name: [{ text: 'Synthetic One' }], birthDate: '1980-01-01' });
    await addSource('Clinic E', { resourceType: 'Patient', id: 'e', identifier: [login] });

    const res = await call('GET', '/api/secure/records/identities');
    expect(res.status).toBe(200);
    const ids = res.body.data as { label: string; answer: string; suggested: string; evidence: string[]; conflicts: string[] }[];
    const text = (label: string) => ids.find((i) => i.label === label)!.evidence.join(' ');
    expect(text('Clinic A')).toMatch(/Clinic B.*Care Everywhere/);
    expect(text('Clinic A')).not.toMatch(/Clinic C.*(could be|may be)/);
    expect(text('Clinic A')).toMatch(/Clinic D.*name and date of birth/);
    expect(text('Clinic E')).not.toMatch(/could be|may be/);
    expect(JSON.stringify(ids)).not.toContain('SYNTHETIC-LOGIN');
    expect(ids.every((i) => i.answer === '')).toBe(true);
    expect(ids.every((i) => i.suggested === '')).toBe(true);
    expect(await stores.engine.managers.records.list(a.ctx, 'Patient')).toHaveLength(5);
  });
});
