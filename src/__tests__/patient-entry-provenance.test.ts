import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStores, type Stores } from '../app.js';
import { createYourPhrServer } from '../server.js';
import type { Provenance } from '@medplum/fhirtypes';
import { ApiContext } from '../framework/ApiContext.js';

// Drives the real server handler in memory, with signed-in synthetic accounts.
describe('provenance of patient-entered records', () => {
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
  function call(method: string, path: string, body?: unknown, user = 'alice'): Promise<{ status: number; body: any }> {
    return new Promise((resolve, reject) => {
      const req = Object.assign(new EventEmitter(), {
        method, url: path,
        headers: { ...(user ? { authorization: 'Bearer ' + tokens[user] } : {}), 'content-type': 'application/json', host: 'localhost' },
        socket: Object.assign(new EventEmitter(), { remoteAddress: '127.0.0.1' }),
      });
      let status = 0;
      const timer = setTimeout(() => reject(new Error('no response to ' + method + ' ' + path)), 3000);
      const res = Object.assign(new EventEmitter(), {
        headersSent: false, writableFinished: false, statusCode: 200,
        setHeader() { return this; },
        getHeader() { return undefined; },
        removeHeader() {},
        writeHead(code: number) { status = code; this.statusCode = code; this.headersSent = true; return this; },
        end(data?: string) {
          clearTimeout(timer);
          this.writableFinished = true;
          EventEmitter.prototype.emit.call(this, 'finish');
          resolve({ status, body: data ? JSON.parse(data) : undefined });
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

  const provenances = async (user = 'alice') =>
    (await stores.recordsProvider.list(user, { resourceType: 'Provenance' }))
      .filter((held) => (held.resource as Provenance).activity?.coding?.some((c) => c.system === 'http://terminology.hl7.org/CodeSystem/v3-DataOperation'));

  it('stores a separate provenance for creating and for each correction, and removes them with the record', async () => {
    const created = await call('POST', '/api/secure/resource/patient-entry', { kind: 'allergy', name: 'Synthetic pollen', effective_date_time: '2026-09-20' });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const id: string = created.body.data.source_resource_id;
    const first = await provenances();
    expect(first).toHaveLength(1);
    const p = first[0]!.resource as Provenance;
    const record = created.body.data.resource;
    expect(first[0]!.sourceId).toBe(created.body.data.source_id);
    expect(p.target).toEqual([{ reference: 'AllergyIntolerance/' + id }]);
    expect(Number.isNaN(Date.parse(p.recorded))).toBe(false);
    expect(p.activity?.coding?.[0]?.code).toBe('CREATE');
    expect(p.agent[0]?.who.reference).toBe(record.patient.reference);
    expect(p.agent[1]?.who.display).toBe('YourPHR');
    expect(JSON.stringify(p)).not.toContain('Synthetic pollen');

    const path = '/api/secure/resource/patient-entry/AllergyIntolerance/' + id;
    expect((await call('PUT', path, { kind: 'allergy', name: 'Synthetic dust' }, 'bob')).status).toBe(404);
    expect((await call('PUT', path, { kind: 'allergy', name: 42 })).status).toBe(400);
    expect(await provenances()).toHaveLength(1);

    const edited = await call('PUT', path, { kind: 'allergy', name: 'Synthetic dust' });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    const second = await provenances();
    expect(second.map((h) => (h.resource as Provenance).activity?.coding?.[0]?.code).sort()).toEqual(['CREATE', 'UPDATE']);
    expect(new Set(second.map((h) => h.id)).size).toBe(2);
    expect(await provenances('bob')).toHaveLength(0);

    expect((await call('DELETE', '/api/secure/resource/fhir/AllergyIntolerance/' + id, undefined, 'bob')).status).toBe(404);
    expect(await provenances()).toHaveLength(2);
    expect((await call('DELETE', '/api/secure/resource/fhir/AllergyIntolerance/' + id)).status).toBe(200);
    expect(await provenances()).toHaveLength(0);
  });

  it('removes only the discarded record’s provenance and stores none for an empty submission', async () => {
    expect((await call('POST', '/api/secure/resource/patient-entry', {})).status).toBe(400);
    expect(await provenances()).toHaveLength(0);

    const kept = await call('POST', '/api/secure/resource/patient-entry', { kind: 'allergy', name: 'Synthetic kept', effective_date_time: '2026-09-20' });
    const pending = await call('POST', '/api/secure/resource/patient-entry', { kind: 'allergy', name: 'Synthetic pending', effective_date_time: 'unreadable' });
    expect(pending.status, JSON.stringify(pending.body)).toBe(200);
    expect(await provenances()).toHaveLength(2);
    const ctx = ApiContext.system('test', 'alice', stores.engine);
    await stores.records.discardReview(ctx, pending.body.data.source_resource_id);
    const left = await provenances();
    expect(left.map((h) => (h.resource as Provenance).target[0]?.reference)).toEqual(['AllergyIntolerance/' + kept.body.data.source_resource_id]);
  });
});
