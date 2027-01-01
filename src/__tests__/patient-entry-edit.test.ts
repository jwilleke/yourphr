import type { DocumentReference } from '@medplum/fhirtypes';
import { VISIT_REVIEW_REASON } from '../patient-entry/visit.js';
import type { Coverage, Goal, Provenance } from '@medplum/fhirtypes';
import type { Encounter } from '@medplum/fhirtypes';
import { LAB_ENTRY_TAG } from '../patient-entry/lab.js';
import { VISIT_ORIGINAL_DATE } from '../patient-entry/visit.js';
import type { Observation } from '@medplum/fhirtypes';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStores, type Stores } from '../app.js';
import { createYourPhrServer } from '../server.js';
import { ApiContext } from '../framework/ApiContext.js';
import { MANUAL_PLATFORM_TYPE } from '../app/managers/SourcesManager.js';
import { NEEDS_REVIEW, PATIENT_ENTRY_SOURCE, PGHD, RECORD_ORIGIN } from '../patient-entry/index.js';

// Drives the real server handler in memory, with signed-in synthetic accounts.
describe('editing and deleting patient-entered records through the routes', () => {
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

  const cases = [
    { type: 'Observation', first: { kind: 'vital', vital: 'weight', value: 70, unit: 'kg', effective_date_time: '2026-09-20' },
      second: { kind: 'vital', vital: 'weight', value: 71, unit: 'kg' }, incomplete: { kind: 'vital', vital: 'weight' }, field: 'effectiveDateTime' },
    { type: 'AllergyIntolerance', first: { kind: 'allergy', name: 'Synthetic pollen', effective_date_time: '2026-09-20' },
      second: { kind: 'allergy', name: 'Synthetic dust', effective_date_time: '2026-09-21' }, incomplete: { kind: 'allergy', name: 'Synthetic dust', effective_date_time: 'unreadable' }, field: 'recordedDate' },
    { type: 'MedicationStatement', first: { kind: 'medication', name: 'Synthetic medicine A', status: 'active', effective_date_time: '2026-09-20' },
      second: { kind: 'medication', name: 'Synthetic medicine B', status: 'stopped' }, incomplete: { kind: 'medication', name: 'Synthetic medicine B' }, field: 'dateAsserted' },
    { type: 'Condition', first: { kind: 'condition', name: 'Synthetic asthma', status: 'active', effective_date_time: '2026-09-20' },
      second: { kind: 'condition', name: 'Synthetic migraine', status: 'resolved' }, incomplete: { kind: 'condition', name: 'Synthetic migraine', effective_date_time: 'unreadable' }, field: 'recordedDate' },
    { type: 'Immunization', first: { kind: 'immunization', name: 'Synthetic vaccine A', status: 'completed', effective_date_time: '2026-09-20' },
      second: { kind: 'immunization', name: 'Synthetic vaccine B', status: 'not-done' }, incomplete: { kind: 'immunization', name: 'Synthetic vaccine B', effective_date_time: 'unreadable' }, field: 'occurrenceDateTime' },
    { type: 'Procedure', first: { kind: 'procedure', name: 'Synthetic surgery A', status: 'completed', effective_date_time: '2026-09-20' },
      second: { kind: 'procedure', name: 'Synthetic surgery B', status: 'not-done' }, incomplete: { kind: 'procedure', name: 'Synthetic surgery B', effective_date_time: 'unreadable' }, field: 'performedDateTime' },
  ] as const;

  const tags = (resource: { meta?: { tag?: { system?: string; code?: string }[] } }) =>
    (resource.meta?.tag ?? []).filter((t) => t.system === RECORD_ORIGIN).map((t) => t.code);

  it.each(cases)('edits and then deletes a confirmed $type, keeping its id and source', async (c) => {
    const created = await call('POST', '/api/secure/resource/patient-entry', c.first);
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const id: string = created.body.data.source_resource_id;
    const path = '/api/secure/resource/patient-entry/' + c.type + '/' + id;

    const edited = await call('PUT', path, c.second);
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    const stored = await stores.recordsProvider.read('alice', c.type, id);
    expect(stored?.sourceId).toBe(created.body.data.source_id);
    expect(stored?.resource.id).toBe(id);
    expect(stored?.resource.meta?.source).toBe(PATIENT_ENTRY_SOURCE);
    expect(tags(stored!.resource)).toContain(PGHD);
    expect(JSON.stringify(stored!.resource)).not.toBe(JSON.stringify(created.body.data.resource));
    const data = stored!.resource as unknown as Record<string, any>; // stored FHIR resource
    expect(data[c.field]).toBe('effective_date_time' in c.second ? c.second.effective_date_time : '2026-09-20');
    const before = created.body.data.resource;
    expect(data.subject ?? data.patient).toEqual(before.subject ?? before.patient);
    expect((await stores.recordsProvider.list('alice', { resourceType: c.type })).length).toBe(1);

    // An incomplete correction is held for review again.
    const flagged = await call('PUT', path, c.incomplete);
    expect(flagged.status).toBe(200);
    expect(flagged.body.data.needs_review.length).toBeGreaterThan(0);
    const ctx = ApiContext.system('test', 'alice', stores.engine);
    expect((await stores.records.awaitingReview(ctx)).map((x) => x.source_resource_id)).toContain(id);

    if (c.type === 'Observation') {
      const cleared = await call('PUT', path, { vital: 'weight', value: 72 });
      expect(cleared.status).toBe(200);
      expect(cleared.body.data.needs_review).toEqual([]);
      expect(tags(cleared.body.data.resource)).not.toContain(NEEDS_REVIEW);
    } else {
      expect((await call('POST', '/api/secure/records/review/' + id + '/confirm')).status).toBe(200);
    }

    // Another account can neither change nor delete it.
    expect((await call('PUT', path, c.first, 'bob')).status).toBe(404);
    expect((await call('DELETE', '/api/secure/resource/fhir/' + c.type + '/' + id, undefined, 'bob')).status).toBe(404);
    expect(await stores.recordsProvider.read('alice', c.type, id)).toBeDefined();

    const deleted = await call('DELETE', '/api/secure/resource/fhir/' + c.type + '/' + id);
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
    expect(await stores.recordsProvider.read('alice', c.type, id)).toBeUndefined();
    expect((await call('PUT', path, c.first)).status).toBe(404);
  });

  it.each(cases)('refuses to edit or delete an imported $type', async (c) => {
    const ctx = ApiContext.system('test', 'alice', stores.engine);
    const id = 'imported-' + c.type;
    const provider = await stores.sources.add(ctx, { userId: 'alice', display: 'Synthetic clinic', fhirBaseUrl: 'https://clinic.example.test/fhir', tokenUrl: '', clientId: '', patient: '', resourceTypes: [], accessToken: '', refreshToken: '', expiresAt: 0, platformType: 'fasten', environment: '' });
    await stores.records.writer(ctx, 'source-' + provider.id).upsert({ resourceType: c.type, id, meta: { source: PATIENT_ENTRY_SOURCE, tag: [{ system: RECORD_ORIGIN, code: PGHD }] } } as never);
    const before = await stores.recordsProvider.read('alice', c.type, id);
    expect(before?.sourceId).toBe('source-' + provider.id);
    expect((await call('PUT', '/api/secure/resource/patient-entry/' + c.type + '/' + id, c.second)).status).toBe(409);
    expect((await call('DELETE', '/api/secure/resource/fhir/' + c.type + '/' + id)).status).toBe(409);
    expect(await stores.recordsProvider.read('alice', c.type, id)).toEqual(before);
  });

  it('refuses empty, malformed, retyped and anonymous corrections without changing the record', async () => {
    const created = await call('POST', '/api/secure/resource/patient-entry', cases[0].first);
    const id: string = created.body.data.source_resource_id;
    const path = '/api/secure/resource/patient-entry/Observation/' + id;
    const before = await stores.recordsProvider.read('alice', 'Observation', id);
    expect((await call('PUT', path, { kind: 'vital' }, 'alice')).status).toBe(400);
    expect((await call('PUT', path, [], 'alice')).status).toBe(400);
    expect((await call('PUT', path, { vital: 3 }, 'alice')).status).toBe(400);
    expect((await call('PUT', path, { kind: 'allergy', name: 'Synthetic pollen', device_name: 'Unused scale' })).status).toBe(409);
    expect((await call('PUT', path, { vital: 'weight', value: 70, device: 'not-mine' })).status).toBe(400);
    expect((await call('PUT', path, cases[0].first, '')).status).toBe(401);
    expect(await stores.recordsProvider.read('alice', 'Observation', id)).toEqual(before);
    expect((await stores.recordsProvider.list('alice', { resourceType: 'Device' })).length).toBe(0);
  });

  it('keeps a correction in an older manual source and keeps the device unless it is changed', async () => {
    const ctx = ApiContext.system('test', 'alice', stores.engine);
    const legacy = await stores.sources.add(ctx, { userId: 'alice', display: '', fhirBaseUrl: '', tokenUrl: '', clientId: '', patient: '', resourceTypes: [], accessToken: '', refreshToken: '', expiresAt: 0, platformType: MANUAL_PLATFORM_TYPE, environment: '' });
    const device = await stores.records.deviceFor(ctx, 'Synthetic scale');
    await stores.records.writer(ctx, 'source-' + legacy.id).upsert({
      resourceType: 'Observation', id: 'legacy-weight', status: 'final', code: { text: 'weight' },
      valueQuantity: { value: 70 }, effectiveDateTime: '2026-09-01', device: { reference: device.reference },
      meta: { source: PATIENT_ENTRY_SOURCE, tag: [{ system: RECORD_ORIGIN, code: PGHD }] },
    });
    const path = '/api/secure/resource/patient-entry/Observation/legacy-weight';
    const edited = await call('PUT', path, { vital: 'weight', value: 69 });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect((await stores.recordsProvider.read('alice', 'Observation', 'legacy-weight'))?.sourceId).toBe('source-' + legacy.id);
    expect(edited.body.data.resource.device).toEqual({ reference: device.reference });
    const cleared = await call('PUT', path, { vital: 'weight', value: 69, device: '' });
    expect(cleared.status).toBe(200);
    expect(cleared.body.data.resource.device).toBeUndefined();
  });

  it('creates, reviews, edits and deletes a patient-reported condition without touching a provider condition', async () => {
    const ctx = ApiContext.system('test', 'alice', stores.engine);
    const provider = await stores.sources.add(ctx, { userId: 'alice', display: 'Synthetic clinic', fhirBaseUrl: 'https://clinic.example.test/fhir', tokenUrl: '', clientId: '', patient: '', resourceTypes: [], accessToken: '', refreshToken: '', expiresAt: 0, platformType: 'fasten', environment: '' });
    await stores.records.writer(ctx, 'source-' + provider.id).upsert({
      resourceType: 'Condition', id: 'provider-condition', subject: { display: 'Synthetic patient' },
      code: { text: 'Synthetic asthma' }, asserter: { reference: 'Practitioner/synthetic' },
    });
    const providerBefore = await stores.recordsProvider.read('alice', 'Condition', 'provider-condition');

    expect((await call('POST', '/api/secure/resource/patient-entry', { kind: 'condition', name: '' })).status).toBe(400);
    const created = await call('POST', '/api/secure/resource/patient-entry', {
      kind: 'condition', name: 'Synthetic asthma', status: 'active', effective_date_time: '2026-09-20',
      asserter: { reference: 'Practitioner/synthetic' },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(created.body.data.resource_type).toBe('Condition');
    const id: string = created.body.data.source_resource_id;
    const self = await stores.engine.managers.records.selfPatient(ctx);
    const marked = async () => {
      const stored = await stores.recordsProvider.read('alice', 'Condition', id);
      expect(stored?.sourceId).toBe(created.body.data.source_id);
      expect(stored?.sourceId).not.toBe('source-' + provider.id);
      expect(stored?.resource).toMatchObject({
        resourceType: 'Condition', id,
        subject: { reference: self.reference }, asserter: { reference: self.reference },
        meta: { source: PATIENT_ENTRY_SOURCE },
      });
      expect(tags(stored!.resource).filter((t) => t === PGHD)).toHaveLength(1);
      return stored!.resource;
    };

    await marked();
    expect(created.body.data.needs_review.length).toBeGreaterThan(0);
    expect(await stores.engine.managers.records.conditions(ctx)).toMatchObject([{ sourceResourceId: 'provider-condition', selfReported: false }]);
    expect((await stores.records.awaitingReview(ctx)).map((x) => x.source_resource_id)).toContain(id);

    expect((await call('POST', '/api/secure/records/review/' + id + '/confirm')).status).toBe(200);
    expect(tags(await marked())).not.toContain(NEEDS_REVIEW);
    const path = '/api/secure/resource/patient-entry/Condition/' + id;
    // A distinct title keeps both records visible in the chart, which collapses same-named conditions.
    const edited = await call('PUT', path, { name: 'Synthetic migraine', status: 'resolved' });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(await marked()).toMatchObject({
      code: { text: 'Synthetic migraine' }, recordedDate: '2026-09-20',
      clinicalStatus: { coding: [{ code: 'resolved' }] },
    });
    expect(tags(await marked())).toContain(NEEDS_REVIEW);
    expect((await stores.engine.managers.records.conditions(ctx)).map((c) => c.sourceResourceId)).toEqual(['provider-condition']);

    expect((await call('POST', '/api/secure/records/review/' + id + '/confirm')).status).toBe(200);
    expect((await stores.engine.managers.records.conditions(ctx)).find((c) => c.sourceResourceId === id))
      .toMatchObject({ title: 'Synthetic migraine', selfReported: true, state: 'Resolved' });

    const before = await stores.recordsProvider.read('alice', 'Condition', id);
    expect((await call('PUT', path, { name: '' })).status).toBe(400);
    expect((await call('PUT', path, { kind: 'allergy', name: 'Synthetic pollen' })).status).toBe(409);
    expect(await stores.recordsProvider.read('alice', 'Condition', id)).toEqual(before);

    expect((await call('PUT', '/api/secure/resource/patient-entry/Condition/provider-condition', { kind: 'condition', name: 'Changed' })).status).toBe(409);
    expect((await call('DELETE', '/api/secure/resource/fhir/Condition/provider-condition')).status).toBe(409);

    expect((await call('DELETE', '/api/secure/resource/fhir/Condition/' + id)).status).toBe(200);
    expect(await stores.recordsProvider.read('alice', 'Condition', id)).toBeUndefined();
    expect(await stores.recordsProvider.read('alice', 'Condition', 'provider-condition')).toEqual(providerBefore);
  });
  it('creates, reviews, edits and deletes a patient-reported immunization without touching a provider immunization', async () => {
    const ctx = ApiContext.system('test', 'alice', stores.engine);
    const provider = await stores.sources.add(ctx, { userId: 'alice', display: 'Synthetic clinic', fhirBaseUrl: 'https://clinic.example.test/fhir', tokenUrl: '', clientId: '', patient: '', resourceTypes: [], accessToken: '', refreshToken: '', expiresAt: 0, platformType: 'fasten', environment: '' });
    await stores.records.writer(ctx, 'source-' + provider.id).upsert({
      resourceType: 'Immunization', id: 'provider-immunization', status: 'completed', patient: { display: 'Synthetic patient' },
      vaccineCode: { text: 'Synthetic vaccine A' }, occurrenceDateTime: '2026-09-20', primarySource: true,
    });
    const providerBefore = await stores.recordsProvider.read('alice', 'Immunization', 'provider-immunization');

    expect((await call('POST', '/api/secure/resource/patient-entry', { kind: 'immunization', name: '' })).status).toBe(400);
    const created = await call('POST', '/api/secure/resource/patient-entry', {
      kind: 'immunization', name: 'Synthetic vaccine A', status: 'completed', effective_date_time: '2026-09-20',
      primarySource: true, reportOrigin: { text: 'Other Provider' },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(created.body.data.resource_type).toBe('Immunization');
    const id: string = created.body.data.source_resource_id;
    const self = await stores.engine.managers.records.selfPatient(ctx);
    const marked = async () => {
      const stored = await stores.recordsProvider.read('alice', 'Immunization', id);
      expect(stored?.sourceId).toBe(created.body.data.source_id);
      expect(stored?.sourceId).not.toBe('source-' + provider.id);
      expect(stored?.resource).toMatchObject({
        resourceType: 'Immunization', id,
        patient: { reference: self.reference },
        primarySource: false,
        reportOrigin: { coding: [{ system: RECORD_ORIGIN, code: PGHD }], text: 'Reported by the patient' },
        meta: { source: PATIENT_ENTRY_SOURCE },
      });
      expect(tags(stored!.resource).filter((t) => t === PGHD)).toHaveLength(1);
      return stored!.resource;
    };

    await marked();
    expect(created.body.data.needs_review.length).toBeGreaterThan(0);
    expect((await stores.engine.managers.records.immunizations(ctx)).map((i) => i.sourceResourceId)).toEqual(['provider-immunization']);
    expect((await stores.records.awaitingReview(ctx)).map((x) => x.source_resource_id)).toContain(id);

    expect((await call('POST', '/api/secure/records/review/' + id + '/confirm')).status).toBe(200);
    expect(tags(await marked())).not.toContain(NEEDS_REVIEW);
    const path = '/api/secure/resource/patient-entry/Immunization/' + id;
    // A distinct title keeps both records visible in the chart, which collapses same-named vaccines.
    const edited = await call('PUT', path, { name: 'Synthetic vaccine B', status: 'not-done', primarySource: true });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(await marked()).toMatchObject({
      vaccineCode: { text: 'Synthetic vaccine B' }, occurrenceDateTime: '2026-09-20', status: 'not-done',
      recorded: created.body.data.resource.recorded,
    });
    expect(tags(await marked())).toContain(NEEDS_REVIEW);
    expect((await stores.engine.managers.records.immunizations(ctx)).map((i) => i.sourceResourceId)).toEqual(['provider-immunization']);

    expect((await call('POST', '/api/secure/records/review/' + id + '/confirm')).status).toBe(200);
    expect((await stores.engine.managers.records.immunizations(ctx)).find((i) => i.sourceResourceId === id))
      .toMatchObject({ title: 'Synthetic vaccine B', source: 'Reported', state: 'NotDone' });

    const before = await stores.recordsProvider.read('alice', 'Immunization', id);
    expect((await call('PUT', path, { name: '' })).status).toBe(400);
    expect((await call('PUT', path, { kind: 'allergy', name: 'Synthetic pollen' })).status).toBe(409);
    expect(await stores.recordsProvider.read('alice', 'Immunization', id)).toEqual(before);

    expect((await call('PUT', '/api/secure/resource/patient-entry/Immunization/provider-immunization', { kind: 'immunization', name: 'Changed' })).status).toBe(409);
    expect((await call('DELETE', '/api/secure/resource/fhir/Immunization/provider-immunization')).status).toBe(409);

    expect((await call('DELETE', '/api/secure/resource/fhir/Immunization/' + id)).status).toBe(200);
    expect(await stores.recordsProvider.read('alice', 'Immunization', id)).toBeUndefined();
    expect(await stores.recordsProvider.read('alice', 'Immunization', 'provider-immunization')).toEqual(providerBefore);
  });

  it('keeps an unknown or descriptive immunization date when the entry is edited without a date', async () => {
    for (const date of [undefined, 'as a child']) {
      const created = await call('POST', '/api/secure/resource/patient-entry', { kind: 'immunization', name: 'Synthetic vaccine', status: 'completed', ...(date ? { effective_date_time: date } : {}) });
      expect(created.status, JSON.stringify(created.body)).toBe(200);
      const path = '/api/secure/resource/patient-entry/Immunization/' + created.body.data.source_resource_id;
      const edited = await call('PUT', path, { name: 'Synthetic corrected vaccine', status: 'completed' });
      expect(edited.status, JSON.stringify(edited.body)).toBe(200);
      expect(edited.body.data.resource).not.toHaveProperty('occurrenceDateTime');
      expect(edited.body.data.resource.occurrenceString).toBe(date);
      expect(edited.body.data.needs_review).toHaveLength(2);
      expect(tags(edited.body.data.resource)).toContain(NEEDS_REVIEW);
      const dated = await call('PUT', path, { name: 'Synthetic corrected vaccine', status: 'completed', effective_date_time: '2025-01-02' });
      expect(dated.body.data.resource.occurrenceDateTime).toBe('2025-01-02');
      expect(dated.body.data.resource).not.toHaveProperty('occurrenceString');
      expect(dated.body.data.resource).not.toHaveProperty('_occurrenceDateTime');
      expect(dated.body.data.needs_review).toHaveLength(1);
    }
  });


  it('creates, reviews, edits and deletes a patient-reported document without touching a provider document', async () => {
    const ctx = ApiContext.system('test', 'alice', stores.engine);
    const provider = await stores.sources.add(ctx, { userId: 'alice', display: 'Synthetic clinic', fhirBaseUrl: 'https://clinic.example.test/fhir', tokenUrl: '', clientId: '', patient: '', resourceTypes: [], accessToken: '', refreshToken: '', expiresAt: 0, platformType: 'fasten', environment: '' });
    await stores.records.writer(ctx, 'source-' + provider.id).upsert({
      resourceType: 'DocumentReference', id: 'provider-document', status: 'current', type: { text: 'Synthetic discharge letter' },
      author: [{ display: 'Synthetic clinician' }],
      content: [{ attachment: { contentType: 'application/pdf', url: 'Binary/provider-file', title: 'Synthetic provider.pdf' } }],
    });
    const providerBefore = await stores.recordsProvider.read('alice', 'DocumentReference', 'provider-document');

    const uploads = await stores.sources.add(ctx, { userId: 'alice', display: 'Uploaded documents', fhirBaseUrl: '', tokenUrl: '', clientId: '', patient: '', resourceTypes: [], accessToken: '', refreshToken: '', expiresAt: 0, platformType: MANUAL_PLATFORM_TYPE, environment: '' });
    const upload = stores.records.writer(ctx, 'source-' + uploads.id);
    await upload.upsert({ resourceType: 'Binary', id: 'uploaded-file', contentType: 'application/pdf', data: Buffer.from('%PDF-synthetic').toString('base64') });
    const attachment = { contentType: 'application/pdf', url: 'Binary/uploaded-file', title: 'Synthetic.pdf' };
    await upload.upsert({
      resourceType: 'DocumentReference', id: 'uploaded-document', status: 'current', type: { text: 'PDF document' },
      author: [{ reference: 'Practitioner/synthetic', display: 'Synthetic clinician' }],
      content: [{ attachment }],
    });
    await upload.upsert({
      resourceType: 'DocumentReference', id: 'second-document', status: 'current',
      author: [{ display: 'Synthetic second clinician' }],
      content: [{ attachment }],
    });
    const bob = ApiContext.system('test', 'bob', stores.engine);
    const bobSource = await stores.engine.managers.sources.manualSource(bob);
    await stores.records.writer(bob, 'source-' + bobSource.id).upsert({
      resourceType: 'DocumentReference', id: 'bob-document', status: 'current', content: [{ attachment: { contentType: 'text/plain', title: 'Synthetic private' } }],
    });
    const uploadBefore = await stores.recordsProvider.read('alice', 'DocumentReference', 'uploaded-document');
    const fileBefore = await stores.recordsProvider.read('alice', 'Binary', 'uploaded-file');
    const chart = async () => (await stores.engine.managers.records.list(ctx, 'DocumentReference')).map((r) => r['source_resource_id']);

    expect((await call('POST', '/api/secure/resource/patient-entry', { kind: 'document', name: '' })).status).toBe(400);
    expect((await call('POST', '/api/secure/resource/patient-entry', { kind: 'document', name: 3 })).status).toBe(400);
    expect((await call('POST', '/api/secure/resource/patient-entry', { kind: 'document', name: 'Synthetic', document: 'bob-document' })).status).toBe(400);
    expect((await call('POST', '/api/secure/resource/patient-entry', { kind: 'document', name: 'Synthetic', document: 'missing-document' })).status).toBe(400);

    const created = await call('POST', '/api/secure/resource/patient-entry', {
      kind: 'document', name: 'Synthetic discharge letter', document: 'uploaded-document',
      original_author: 'Synthetic named author', effective_date_time: '2026-09-20',
      subject: { reference: 'Patient/someone-else' }, author: [{ reference: 'Patient/someone-else' }],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(created.body.data.resource_type).toBe('DocumentReference');
    const id: string = created.body.data.source_resource_id;
    const self = await stores.engine.managers.records.selfPatient(ctx);
    const read = async () => {
      const stored = await stores.recordsProvider.read('alice', 'DocumentReference', id);
      expect(stored?.sourceId).toBe(created.body.data.source_id);
      expect(stored?.sourceId).not.toBe('source-' + provider.id);
      expect(stored?.resource).toMatchObject({
        resourceType: 'DocumentReference', id, subject: { reference: self.reference },
        meta: { source: PATIENT_ENTRY_SOURCE },
      });
      expect((stored!.resource as DocumentReference).author?.[0]).toEqual({ reference: self.reference });
      expect(stored!.resource).not.toHaveProperty('note');
      expect(tags(stored!.resource).filter((t) => t === PGHD)).toHaveLength(1);
      return stored!.resource as DocumentReference;
    };
    const provenance = async () => (await stores.recordsProvider.list('alice', { resourceType: 'Provenance' }))
      .map((held) => held.resource as Provenance)
      .filter((p) => p.target.some((t) => t.reference === 'DocumentReference/' + id));

    const first = await read();
    expect(first).toMatchObject({ type: { text: 'Synthetic discharge letter' }, content: [{ attachment }], context: { period: { start: '2026-09-20' } } });
    expect(first.author?.map((a) => a.display)).toEqual([undefined, 'Synthetic clinician', 'Synthetic named author']);
    expect(created.body.data.needs_review.length).toBeGreaterThan(1);
    expect(tags(first)).toContain(NEEDS_REVIEW);
    expect((first.extension ?? []).filter((e) => e.url === VISIT_REVIEW_REASON).map((e) => e.valueString)).toEqual(created.body.data.needs_review);
    expect(await chart()).not.toContain(id);
    const pending = (await stores.records.awaitingReview(ctx)).find((x) => x.source_resource_id === id);
    expect(pending?.reasons).toEqual(created.body.data.needs_review);
    expect(pending?.title).toBe('Synthetic discharge letter');
    expect(pending?.date).toBe('2026-09-20');

    expect((await call('POST', '/api/secure/records/review/' + id + '/confirm')).status).toBe(200);
    expect(tags(await read())).not.toContain(NEEDS_REVIEW);
    expect(await chart()).toContain(id);

    const path = '/api/secure/resource/patient-entry/DocumentReference/' + id;
    const edited = await call('PUT', path, {
      name: 'Synthetic corrected letter', status: 'current', author: [{ reference: 'Patient/someone-else' }],
    });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    const after = await read();
    expect(after).toMatchObject({ status: 'current', type: { text: 'Synthetic corrected letter' }, content: [{ attachment }], context: { period: { start: '2026-09-20' } } });
    expect(after.author?.map((a) => a.display)).toEqual([undefined, 'Synthetic clinician', 'Synthetic named author']);
    expect(after).not.toHaveProperty('_status');
    expect(tags(after)).toContain(NEEDS_REVIEW);
    expect(await chart()).not.toContain(id);
    const history = await provenance();
    expect(history.map((p) => p.activity?.coding?.[0]?.code).sort()).toEqual(expect.arrayContaining(['CREATE', 'UPDATE']));

    const changed = await call('PUT', path, { name: 'Synthetic corrected letter', status: 'superseded', document: 'second-document', original_author: '', effective_date_time: '2026-10' });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    const second = await read();
    expect(second).toMatchObject({ status: 'superseded', context: { related: [{ reference: 'DocumentReference/second-document' }], period: { start: '2026-10' } } });
    expect(second.author?.map((a) => a.display)).toEqual([undefined, 'Synthetic second clinician']);

    const before = await stores.recordsProvider.read('alice', 'DocumentReference', id);
    expect((await call('PUT', path, { name: '' })).status).toBe(400);
    expect((await call('PUT', path, { name: 'Synthetic corrected letter', effective_date_time: 3 })).status).toBe(400);
    expect((await call('PUT', path, { name: 'Synthetic corrected letter', document: 'bob-document' })).status).toBe(400);
    expect((await call('PUT', path, { name: 'Synthetic corrected letter', document: id })).status).toBe(400);
    expect((await call('PUT', path, { kind: 'allergy', name: 'Synthetic pollen' })).status).toBe(409);
    expect((await call('PUT', path, { name: 'Changed' }, 'bob')).status).toBe(404);
    expect((await call('DELETE', '/api/secure/resource/fhir/DocumentReference/' + id, undefined, 'bob')).status).toBe(404);
    expect(await stores.recordsProvider.read('alice', 'DocumentReference', id)).toEqual(before);

    expect((await call('PUT', '/api/secure/resource/patient-entry/DocumentReference/provider-document', { kind: 'document', name: 'Changed' })).status).toBe(409);
    expect((await call('DELETE', '/api/secure/resource/fhir/DocumentReference/provider-document')).status).toBe(409);
    expect((await call('PUT', '/api/secure/resource/patient-entry/DocumentReference/uploaded-document', { kind: 'document', name: 'Changed' })).status).toBe(409);
    expect((await call('DELETE', '/api/secure/resource/fhir/DocumentReference/' + id)).status).toBe(200);
    expect(await stores.recordsProvider.read('alice', 'DocumentReference', id)).toBeUndefined();
    expect(await provenance()).toEqual([]);
    expect(await stores.recordsProvider.read('alice', 'DocumentReference', 'provider-document')).toEqual(providerBefore);
    expect(await stores.recordsProvider.read('alice', 'DocumentReference', 'uploaded-document')).toEqual(uploadBefore);
    expect(await stores.recordsProvider.read('alice', 'Binary', 'uploaded-file')).toEqual(fileBefore);
  });

  it('keeps a document without a file, and an absent or unreadable document date, through an edit', async () => {
    const ctx = ApiContext.system('test', 'alice', stores.engine);
    for (const date of [undefined, 'in the spring', '2026-02-30']) {
      const created = await call('POST', '/api/secure/resource/patient-entry', {
        kind: 'document', name: 'Synthetic letter', status: 'current',
        ...(date ? { effective_date_time: date } : {}),
      });
      expect(created.status, JSON.stringify(created.body)).toBe(200);
      const id: string = created.body.data.source_resource_id;
      const path = '/api/secure/resource/patient-entry/DocumentReference/' + id;
      const edited = await call('PUT', path, { name: 'Synthetic corrected letter', status: 'current' });
      expect(edited.status, JSON.stringify(edited.body)).toBe(200);
      const resource = edited.body.data.resource as DocumentReference;
      expect(resource.context?.period).toBeUndefined();
      expect(resource).not.toHaveProperty('note');
      expect(tags(resource)).toContain(NEEDS_REVIEW);
      if (date) {
        expect(resource.extension).toContainEqual({ url: VISIT_ORIGINAL_DATE, valueString: date });
        expect(edited.body.data.needs_review).toHaveLength(3);
      } else {
        expect(edited.body.data.needs_review).toHaveLength(2);
      }
      const pending = (await stores.records.awaitingReview(ctx)).find((x) => x.source_resource_id === id);
      expect(pending?.reasons).toEqual(edited.body.data.needs_review);

      const dated = await call('PUT', path, { name: 'Synthetic corrected letter', status: 'current', effective_date_time: '2026-09-21' });
      expect(dated.body.data.resource.context.period).toEqual({ start: '2026-09-21' });
      expect(JSON.stringify(dated.body.data.resource)).not.toContain(VISIT_ORIGINAL_DATE);
    }
  });

  it('creates, reviews, edits and deletes a patient-reported goal without touching a provider goal', async () => {
    const ctx = ApiContext.system('test', 'alice', stores.engine);
    const provider = await stores.sources.add(ctx, { userId: 'alice', display: 'Synthetic clinic', fhirBaseUrl: 'https://clinic.example.test/fhir', tokenUrl: '', clientId: '', patient: '', resourceTypes: [], accessToken: '', refreshToken: '', expiresAt: 0, platformType: 'fasten', environment: '' });
    await stores.records.writer(ctx, 'source-' + provider.id).upsert({
      resourceType: 'Goal', id: 'provider-goal', lifecycleStatus: 'active', description: { text: 'Synthetic daily walk' },
      subject: { display: 'Synthetic patient' }, startDate: '2026-09-20',
    });
    const providerBefore = await stores.recordsProvider.read('alice', 'Goal', 'provider-goal');
    const chart = async () => (await stores.engine.managers.records.list(ctx, 'Goal')).map((r) => r['source_resource_id']);

    expect((await call('POST', '/api/secure/resource/patient-entry', { kind: 'goal', name: '' })).status).toBe(400);
    expect((await call('POST', '/api/secure/resource/patient-entry', { kind: 'goal', name: 3 })).status).toBe(400);
    const created = await call('POST', '/api/secure/resource/patient-entry', {
      kind: 'goal', name: 'Synthetic daily walk', effective_date_time: '2026-09-20',
      subject: { reference: 'Patient/someone-else' }, expressedBy: { reference: 'Patient/someone-else' },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(created.body.data.resource_type).toBe('Goal');
    const id: string = created.body.data.source_resource_id;
    const self = await stores.engine.managers.records.selfPatient(ctx);
    const read = async () => {
      const stored = await stores.recordsProvider.read('alice', 'Goal', id);
      expect(stored?.sourceId).toBe(created.body.data.source_id);
      expect(stored?.sourceId).not.toBe('source-' + provider.id);
      expect(stored?.resource).toMatchObject({
        resourceType: 'Goal', id, subject: { reference: self.reference }, expressedBy: { reference: self.reference },
        meta: { source: PATIENT_ENTRY_SOURCE },
      });
      expect(tags(stored!.resource).filter((t) => t === PGHD)).toHaveLength(1);
      return stored!.resource as unknown as Goal;
    };
    const provenance = async () => (await stores.recordsProvider.list('alice', { resourceType: 'Provenance' }))
      .map((held) => held.resource as Provenance)
      .filter((p) => p.target.some((t) => t.reference === 'Goal/' + id));

    const first = await read();
    expect(first).toMatchObject({ description: { text: 'Synthetic daily walk' }, startDate: '2026-09-20' });
    expect(first.lifecycleStatus).toBeUndefined();
    expect(created.body.data.needs_review.length).toBeGreaterThan(1);
    expect(tags(first)).toContain(NEEDS_REVIEW);
    expect(await chart()).toEqual(['provider-goal']);
    const pending = (await stores.records.awaitingReview(ctx)).find((x) => x.source_resource_id === id);
    expect(pending?.reasons).toEqual(created.body.data.needs_review);
    expect(pending?.title).toBe('Synthetic daily walk');
    expect(pending?.date).toBe('2026-09-20');

    expect((await call('POST', '/api/secure/records/review/' + id + '/confirm')).status).toBe(200);
    expect(tags(await read())).not.toContain(NEEDS_REVIEW);
    expect(await chart()).toContain(id);

    const path = '/api/secure/resource/patient-entry/Goal/' + id;
    const edited = await call('PUT', path, {
      name: 'Synthetic longer walk', status: 'active', expressedBy: { reference: 'Patient/someone-else' },
    });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    const after = await read();
    expect(after).toMatchObject({ lifecycleStatus: 'active', description: { text: 'Synthetic longer walk' }, startDate: '2026-09-20' });
    expect(after).not.toHaveProperty('_lifecycleStatus');
    expect(tags(after)).toContain(NEEDS_REVIEW);
    expect(await chart()).toEqual(['provider-goal']);
    const history = await provenance();
    expect(history.map((p) => p.activity?.coding?.[0]?.code).sort()).toEqual(expect.arrayContaining(['CREATE', 'UPDATE']));

    const redated = await call('PUT', path, { name: 'Synthetic longer walk', status: 'completed', effective_date_time: '2026-10' });
    expect(redated.status, JSON.stringify(redated.body)).toBe(200);
    expect(await read()).toMatchObject({ lifecycleStatus: 'completed', startDate: '2026-10' });

    const before = await stores.recordsProvider.read('alice', 'Goal', id);
    expect((await call('PUT', path, { name: '' })).status).toBe(400);
    expect((await call('PUT', path, { name: 'Synthetic longer walk', effective_date_time: 3 })).status).toBe(400);
    expect((await call('PUT', path, { kind: 'allergy', name: 'Synthetic pollen' })).status).toBe(409);
    expect((await call('PUT', path, { name: 'Changed' }, 'bob')).status).toBe(404);
    expect((await call('DELETE', '/api/secure/resource/fhir/Goal/' + id, undefined, 'bob')).status).toBe(404);
    expect(await stores.recordsProvider.read('alice', 'Goal', id)).toEqual(before);

    expect((await call('PUT', '/api/secure/resource/patient-entry/Goal/provider-goal', { kind: 'goal', name: 'Changed' })).status).toBe(409);
    expect((await call('DELETE', '/api/secure/resource/fhir/Goal/provider-goal')).status).toBe(409);
    expect((await call('DELETE', '/api/secure/resource/fhir/Goal/' + id)).status).toBe(200);
    expect(await stores.recordsProvider.read('alice', 'Goal', id)).toBeUndefined();
    expect(await provenance()).toEqual([]);
    expect(await stores.recordsProvider.read('alice', 'Goal', 'provider-goal')).toEqual(providerBefore);
  });

  it('keeps an absent or unreadable goal start date through an edit', async () => {
    const ctx = ApiContext.system('test', 'alice', stores.engine);
    for (const date of [undefined, 'in the spring', '2026-02-30']) {
      const created = await call('POST', '/api/secure/resource/patient-entry', {
        kind: 'goal', name: 'Synthetic goal', status: 'active',
        ...(date ? { effective_date_time: date } : {}),
      });
      expect(created.status, JSON.stringify(created.body)).toBe(200);
      const id: string = created.body.data.source_resource_id;
      const edited = await call('PUT', '/api/secure/resource/patient-entry/Goal/' + id, {
        name: 'Synthetic corrected goal', status: 'active',
      });
      expect(edited.status, JSON.stringify(edited.body)).toBe(200);
      const resource = edited.body.data.resource as Goal;
      expect(resource.startDate).toBeUndefined();
      if (date) {
        expect(resource.startCodeableConcept).toEqual({ text: date });
        expect(edited.body.data.needs_review).toHaveLength(2);
      } else {
        expect(resource.startCodeableConcept).toBeUndefined();
        expect(edited.body.data.needs_review).toHaveLength(1);
      }
      const pending = (await stores.records.awaitingReview(ctx)).find((x) => x.source_resource_id === id);
      expect(pending?.reasons).toEqual(edited.body.data.needs_review);

      const dated = await call('PUT', '/api/secure/resource/patient-entry/Goal/' + id, {
        name: 'Synthetic corrected goal', status: 'active', effective_date_time: '2026-09-21',
      });
      expect(dated.body.data.resource.startDate).toBe('2026-09-21');
      expect(dated.body.data.resource).not.toHaveProperty('startCodeableConcept');
    }
  });

  it('creates, reviews, edits and deletes patient-reported insurance without touching a provider coverage', async () => {
    const ctx = ApiContext.system('test', 'alice', stores.engine);
    const provider = await stores.sources.add(ctx, { userId: 'alice', display: 'Synthetic clinic', fhirBaseUrl: 'https://clinic.example.test/fhir', tokenUrl: '', clientId: '', patient: '', resourceTypes: [], accessToken: '', refreshToken: '', expiresAt: 0, platformType: 'fasten', environment: '' });
    await stores.records.writer(ctx, 'source-' + provider.id).upsert({
      resourceType: 'Coverage', id: 'provider-coverage', status: 'active', beneficiary: { display: 'Synthetic patient' },
      payor: [{ display: 'Synthetic Payer' }], period: { start: '2026-01-01' },
    });
    const providerBefore = await stores.recordsProvider.read('alice', 'Coverage', 'provider-coverage');
    const chart = async () => (await stores.engine.managers.records.list(ctx, 'Coverage')).map((r) => r['source_resource_id']);

    expect((await call('POST', '/api/secure/resource/patient-entry', { kind: 'insurance', name: '' })).status).toBe(400);
    expect((await call('POST', '/api/secure/resource/patient-entry', { kind: 'insurance', name: 'Synthetic Plan', member_id: 3 })).status).toBe(400);
    const created = await call('POST', '/api/secure/resource/patient-entry', {
      kind: 'insurance', name: 'Synthetic Health Plan', member_id: 'SYN-0001', policy_holder: 'Synthetic Spouse',
      effective_date_time: '2026-02-01', beneficiary: { reference: 'Patient/someone-else' },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(created.body.data.resource_type).toBe('Coverage');
    const id: string = created.body.data.source_resource_id;
    const self = await stores.engine.managers.records.selfPatient(ctx);
    const read = async () => {
      const stored = await stores.recordsProvider.read('alice', 'Coverage', id);
      expect(stored?.sourceId).toBe(created.body.data.source_id);
      expect(stored?.sourceId).not.toBe('source-' + provider.id);
      expect(stored?.resource).toMatchObject({
        resourceType: 'Coverage', id, beneficiary: { reference: self.reference }, meta: { source: PATIENT_ENTRY_SOURCE },
      });
      expect(stored?.resource).not.toHaveProperty('note');
      expect(tags(stored!.resource).filter((t) => t === PGHD)).toHaveLength(1);
      return stored!.resource as unknown as Coverage;
    };
    const provenance = async () => (await stores.recordsProvider.list('alice', { resourceType: 'Provenance' }))
      .map((held) => held.resource as Provenance)
      .filter((p) => p.target.some((t) => t.reference === 'Coverage/' + id));

    const first = await read();
    expect(first).toMatchObject({
      payor: [{ display: 'Synthetic Health Plan' }], subscriberId: 'SYN-0001', subscriber: { display: 'Synthetic Spouse' }, period: { start: '2026-02-01' },
    });
    expect(first.status).toBeUndefined();
    expect(created.body.data.needs_review.length).toBeGreaterThan(1);
    expect(tags(first)).toContain(NEEDS_REVIEW);
    expect(await chart()).toEqual(['provider-coverage']);
    const pending = (await stores.records.awaitingReview(ctx)).find((x) => x.source_resource_id === id);
    expect(pending?.reasons).toEqual(created.body.data.needs_review);
    expect(pending?.title).toBe('Synthetic Health Plan');
    expect(pending?.date).toBe('2026-02-01');

    expect((await call('POST', '/api/secure/records/review/' + id + '/confirm')).status).toBe(200);
    expect(tags(await read())).not.toContain(NEEDS_REVIEW);
    expect(await chart()).toContain(id);

    const path = '/api/secure/resource/patient-entry/Coverage/' + id;
    const edited = await call('PUT', path, { name: 'Synthetic Better Plan', status: 'active', beneficiary: { reference: 'Patient/someone-else' } });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    const after = await read();
    expect(after).toMatchObject({
      status: 'active', payor: [{ display: 'Synthetic Better Plan' }], subscriberId: 'SYN-0001',
      subscriber: { display: 'Synthetic Spouse' }, period: { start: '2026-02-01' },
    });
    expect(after).not.toHaveProperty('_status');
    expect(tags(after)).toContain(NEEDS_REVIEW);
    expect(await chart()).toEqual(['provider-coverage']);
    const history = await provenance();
    expect(history.map((p) => p.activity?.coding?.[0]?.code).sort()).toEqual(expect.arrayContaining(['CREATE', 'UPDATE']));

    const unreadable = await call('PUT', path, { name: 'Synthetic Better Plan', status: 'cancelled', effective_date_time: 'last spring' });
    expect(unreadable.status, JSON.stringify(unreadable.body)).toBe(200);
    expect(await read()).not.toHaveProperty('period');
    const kept = await call('PUT', path, { name: 'Synthetic Better Plan', status: 'cancelled' });
    expect(kept.body.data.resource.extension).toContainEqual({ url: VISIT_ORIGINAL_DATE, valueString: 'last spring' });
    expect((await stores.records.awaitingReview(ctx)).find((x) => x.source_resource_id === id)?.reasons).toEqual(kept.body.data.needs_review);

    const before = await stores.recordsProvider.read('alice', 'Coverage', id);
    expect((await call('PUT', path, { name: '' })).status).toBe(400);
    expect((await call('PUT', path, { name: 'Synthetic Better Plan', policy_holder: 3 })).status).toBe(400);
    expect((await call('PUT', path, { kind: 'allergy', name: 'Synthetic pollen' })).status).toBe(409);
    expect((await call('PUT', path, { name: 'Changed' }, 'bob')).status).toBe(404);
    expect((await call('DELETE', '/api/secure/resource/fhir/Coverage/' + id, undefined, 'bob')).status).toBe(404);
    expect(await stores.recordsProvider.read('alice', 'Coverage', id)).toEqual(before);

    expect((await call('PUT', '/api/secure/resource/patient-entry/Coverage/provider-coverage', { kind: 'insurance', name: 'Changed' })).status).toBe(409);
    expect((await call('DELETE', '/api/secure/resource/fhir/Coverage/provider-coverage')).status).toBe(409);
    expect((await call('DELETE', '/api/secure/resource/fhir/Coverage/' + id)).status).toBe(200);
    expect(await stores.recordsProvider.read('alice', 'Coverage', id)).toBeUndefined();
    expect(await provenance()).toEqual([]);
    expect(await stores.recordsProvider.read('alice', 'Coverage', 'provider-coverage')).toEqual(providerBefore);
  });

  it('creates, reviews, edits and deletes a patient-reported procedure without touching a provider procedure', async () => {
    const ctx = ApiContext.system('test', 'alice', stores.engine);
    const provider = await stores.sources.add(ctx, { userId: 'alice', display: 'Synthetic clinic', fhirBaseUrl: 'https://clinic.example.test/fhir', tokenUrl: '', clientId: '', patient: '', resourceTypes: [], accessToken: '', refreshToken: '', expiresAt: 0, platformType: 'fasten', environment: '' });
    await stores.records.writer(ctx, 'source-' + provider.id).upsert({
      resourceType: 'Procedure', id: 'provider-procedure', status: 'completed', subject: { display: 'Synthetic patient' },
      code: { text: 'Synthetic surgery A' }, performedDateTime: '2026-09-20',
    });
    const providerBefore = await stores.recordsProvider.read('alice', 'Procedure', 'provider-procedure');
    const chart = async () => (await stores.engine.managers.records.list(ctx, 'Procedure')).map((r) => r['source_resource_id']);

    expect((await call('POST', '/api/secure/resource/patient-entry', { kind: 'procedure', name: '' })).status).toBe(400);
    expect((await call('POST', '/api/secure/resource/patient-entry', { kind: 'procedure', name: 'Synthetic surgery A', performer: 3 })).status).toBe(400);
    const created = await call('POST', '/api/secure/resource/patient-entry', {
      kind: 'procedure', name: 'Synthetic surgery A', status: 'completed', effective_date_time: '2026-09-20',
      asserter: { reference: 'Practitioner/synthetic' }, recorder: { reference: 'Practitioner/synthetic' },
      reporter: { reference: 'Practitioner/synthetic' },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(created.body.data.resource_type).toBe('Procedure');
    const id: string = created.body.data.source_resource_id;
    const self = await stores.engine.managers.records.selfPatient(ctx);
    const marked = async () => {
      const stored = await stores.recordsProvider.read('alice', 'Procedure', id);
      expect(stored?.sourceId).toBe(created.body.data.source_id);
      expect(stored?.sourceId).not.toBe('source-' + provider.id);
      expect(stored?.resource).toMatchObject({
        resourceType: 'Procedure', id,
        subject: { reference: self.reference },
        asserter: { reference: self.reference },
        recorder: { reference: self.reference },
        meta: { source: PATIENT_ENTRY_SOURCE },
      });
      expect(stored?.resource).not.toHaveProperty('reporter');
      expect(tags(stored!.resource).filter((t) => t === PGHD)).toHaveLength(1);
      return stored!.resource;
    };

    expect(await marked()).not.toHaveProperty('performer');
    expect(created.body.data.needs_review.length).toBeGreaterThan(0);
    expect(tags(await marked())).toContain(NEEDS_REVIEW);
    expect(await chart()).toEqual(['provider-procedure']);
    expect((await stores.records.awaitingReview(ctx)).map((x) => x.source_resource_id)).toContain(id);

    expect((await call('POST', '/api/secure/records/review/' + id + '/confirm')).status).toBe(200);
    expect(tags(await marked())).not.toContain(NEEDS_REVIEW);
    expect(await chart()).toContain(id);

    const path = '/api/secure/resource/patient-entry/Procedure/' + id;
    const edited = await call('PUT', path, {
      name: 'Synthetic surgery B', status: 'not-done', performer: 'Dr. Synthetic',
      asserter: { reference: 'Practitioner/synthetic' },
    });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(await marked()).toMatchObject({
      code: { text: 'Synthetic surgery B' }, performedDateTime: '2026-09-20', status: 'not-done',
      performer: [{ actor: { display: 'Dr. Synthetic' } }],
    });
    expect(tags(await marked())).toContain(NEEDS_REVIEW);
    expect(await chart()).toEqual(['provider-procedure']);

    expect((await call('PUT', path, { name: 'Synthetic surgery B', status: 'completed' })).status).toBe(200);
    expect(await marked()).toMatchObject({ status: 'completed', performer: [{ actor: { display: 'Dr. Synthetic' } }] });

    const before = await stores.recordsProvider.read('alice', 'Procedure', id);
    expect((await call('PUT', path, { name: '' })).status).toBe(400);
    expect((await call('PUT', path, { name: 'Synthetic surgery B', performer: 3 })).status).toBe(400);
    expect((await call('PUT', path, { kind: 'allergy', name: 'Synthetic pollen' })).status).toBe(409);
    expect(await stores.recordsProvider.read('alice', 'Procedure', id)).toEqual(before);

    expect((await call('PUT', path, { name: 'Synthetic surgery B', status: 'completed', performer: '' })).status).toBe(200);
    expect(await marked()).not.toHaveProperty('performer');

    expect((await call('PUT', '/api/secure/resource/patient-entry/Procedure/provider-procedure', { kind: 'procedure', name: 'Changed' })).status).toBe(409);
    expect((await call('DELETE', '/api/secure/resource/fhir/Procedure/provider-procedure')).status).toBe(409);

    expect((await call('DELETE', '/api/secure/resource/fhir/Procedure/' + id)).status).toBe(200);
    expect(await stores.recordsProvider.read('alice', 'Procedure', id)).toBeUndefined();
    expect(await stores.recordsProvider.read('alice', 'Procedure', 'provider-procedure')).toEqual(providerBefore);
  });

  it('creates, reviews, edits and deletes patient-reported family history without touching a provider family history', async () => {
    const ctx = ApiContext.system('test', 'alice', stores.engine);
    const provider = await stores.sources.add(ctx, { userId: 'alice', display: 'Synthetic clinic', fhirBaseUrl: 'https://clinic.example.test/fhir', tokenUrl: '', clientId: '', patient: '', resourceTypes: [], accessToken: '', refreshToken: '', expiresAt: 0, platformType: 'fasten', environment: '' });
    await stores.records.writer(ctx, 'source-' + provider.id).upsert({
      resourceType: 'FamilyMemberHistory', id: 'provider-family-history', status: 'completed', patient: { display: 'Synthetic patient' }, relationship: { text: 'mother' },
      condition: [{ code: { text: 'Synthetic surgery A' } }],
    });
    const providerBefore = await stores.recordsProvider.read('alice', 'FamilyMemberHistory', 'provider-family-history');
    const chart = async () => (await stores.engine.managers.records.list(ctx, 'FamilyMemberHistory')).map((r) => r['source_resource_id']);

    expect((await call('POST', '/api/secure/resource/patient-entry', { kind: 'family-history', name: '' })).status).toBe(400);
    expect((await call('POST', '/api/secure/resource/patient-entry', { kind: 'family-history', name: 'Synthetic surgery A', relationship: 3 })).status).toBe(400);
    const created = await call('POST', '/api/secure/resource/patient-entry', {
      kind: 'family-history', name: 'Synthetic surgery A', effective_date_time: '2026-09-20',
      patient: { reference: 'Patient/someone-else' },
      asserter: { reference: 'Practitioner/synthetic' }, recorder: { reference: 'Practitioner/synthetic' },
      reporter: { reference: 'Practitioner/synthetic' },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(created.body.data.resource_type).toBe('FamilyMemberHistory');
    const id: string = created.body.data.source_resource_id;
    const self = await stores.engine.managers.records.selfPatient(ctx);
    const marked = async () => {
      const stored = await stores.recordsProvider.read('alice', 'FamilyMemberHistory', id);
      expect(stored?.sourceId).toBe(created.body.data.source_id);
      expect(stored?.sourceId).not.toBe('source-' + provider.id);
      expect(stored?.resource).toMatchObject({
        resourceType: 'FamilyMemberHistory', id,
        patient: { reference: self.reference },
        meta: { source: PATIENT_ENTRY_SOURCE },
      });
      expect(stored?.resource).not.toHaveProperty('reporter');
      expect(tags(stored!.resource).filter((t) => t === PGHD)).toHaveLength(1);
      return stored!.resource;
    };

    expect(await marked()).toMatchObject({ status: 'partial' });
    expect(created.body.data.needs_review.length).toBeGreaterThan(0);
    expect(tags(await marked())).toContain(NEEDS_REVIEW);
    expect(await chart()).toEqual(['provider-family-history']);
    expect((await stores.records.awaitingReview(ctx)).map((x) => x.source_resource_id)).toContain(id);

    expect((await call('POST', '/api/secure/records/review/' + id + '/confirm')).status).toBe(200);
    expect(tags(await marked())).not.toContain(NEEDS_REVIEW);
    expect(await chart()).toContain(id);

    const path = '/api/secure/resource/patient-entry/FamilyMemberHistory/' + id;
    const edited = await call('PUT', path, {
      name: 'Synthetic surgery B', relationship: 'My maternal aunt',
      patient: { reference: 'Patient/someone-else' },
    });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(await marked()).toMatchObject({
      status: 'completed', relationship: { text: 'My maternal aunt' },
      condition: [{ code: { text: 'Synthetic surgery B' }, onsetPeriod: { start: '2026-09-20' } }],
    });
    expect(tags(await marked())).toContain(NEEDS_REVIEW);
    expect(await chart()).toEqual(['provider-family-history']);

    expect((await call('PUT', path, { name: 'Synthetic surgery C' })).status).toBe(200);
    expect(await marked()).toMatchObject({ relationship: { text: 'My maternal aunt' }, condition: [{ code: { text: 'Synthetic surgery C' }, onsetPeriod: { start: '2026-09-20' } }] });

    const before = await stores.recordsProvider.read('alice', 'FamilyMemberHistory', id);
    expect((await call('PUT', path, { name: '' })).status).toBe(400);
    expect((await call('PUT', path, { name: 'Synthetic surgery B', relationship: 3 })).status).toBe(400);
    expect((await call('PUT', path, { kind: 'allergy', name: 'Synthetic pollen' })).status).toBe(409);
    expect(await stores.recordsProvider.read('alice', 'FamilyMemberHistory', id)).toEqual(before);

    const cleared = await call('PUT', path, { name: 'Synthetic surgery B', relationship: '' });
    expect(cleared.status).toBe(200);
    expect(await marked()).toMatchObject({ status: 'partial', relationship: { extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: 'unknown' }] } });
    expect(cleared.body.data.needs_review).toHaveLength(2);

    expect((await call('PUT', '/api/secure/resource/patient-entry/FamilyMemberHistory/provider-family-history', { kind: 'family-history', name: 'Changed' })).status).toBe(409);
    expect((await call('DELETE', '/api/secure/resource/fhir/FamilyMemberHistory/provider-family-history')).status).toBe(409);

    expect((await call('DELETE', '/api/secure/resource/fhir/FamilyMemberHistory/' + id)).status).toBe(200);
    expect(await stores.recordsProvider.read('alice', 'FamilyMemberHistory', id)).toBeUndefined();
    expect(await stores.recordsProvider.read('alice', 'FamilyMemberHistory', 'provider-family-history')).toEqual(providerBefore);
  });

  it('keeps a descriptive or absent onset of family history when the entry is edited without a date', async () => {
    for (const date of [undefined, 'in middle age']) {
      const created = await call('POST', '/api/secure/resource/patient-entry', { kind: 'family-history', name: 'Synthetic diabetes', relationship: 'father', ...(date ? { effective_date_time: date } : {}) });
      expect(created.status, JSON.stringify(created.body)).toBe(200);
      const id: string = created.body.data.source_resource_id;
      const path = '/api/secure/resource/patient-entry/FamilyMemberHistory/' + id;
      const edited = await call('PUT', path, { name: 'Synthetic corrected condition' });
      expect(edited.status, JSON.stringify(edited.body)).toBe(200);
      const stored = await stores.recordsProvider.read('alice', 'FamilyMemberHistory', id);
      expect((stored!.resource as any).condition).toEqual([{ code: { text: 'Synthetic corrected condition' }, ...(date ? { onsetString: date } : {}) }]);
      expect(stored!.resource).not.toHaveProperty('date');
      expect(edited.body.data.needs_review).toHaveLength(date ? 2 : 1);
      const dated = await call('PUT', path, { name: 'Synthetic corrected condition', effective_date_time: '2025-01-02' });
      expect(dated.body.data.resource.condition).toEqual([{ code: { text: 'Synthetic corrected condition' }, onsetPeriod: { start: '2025-01-02' } }]);
    }
  });

  it('creates, reviews, edits and deletes a patient-reported lab result without touching a provider lab result', async () => {
    const ctx = ApiContext.system('test', 'alice', stores.engine);
    const provider = await stores.sources.add(ctx, { userId: 'alice', display: 'Synthetic clinic', fhirBaseUrl: 'https://clinic.example.test/fhir', tokenUrl: '', clientId: '', patient: '', resourceTypes: [], accessToken: '', refreshToken: '', expiresAt: 0, platformType: 'fasten', environment: '' });
    await stores.records.writer(ctx, 'source-' + provider.id).upsert({
      resourceType: 'Observation', id: 'provider-lab', status: 'final', subject: { display: 'Synthetic patient' },
      category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'laboratory' }] }],
      code: { text: 'Synthetic cholesterol' }, valueQuantity: { value: 190, unit: 'mg/dL' },
    });
    const providerBefore = await stores.recordsProvider.read('alice', 'Observation', 'provider-lab');
    const chart = async () => (await stores.engine.managers.records.list(ctx, 'Observation')).map((r) => r['source_resource_id']);

    expect((await call('POST', '/api/secure/resource/patient-entry', { kind: 'lab', name: '' })).status).toBe(400);
    const created = await call('POST', '/api/secure/resource/patient-entry', {
      kind: 'lab', name: 'Synthetic cholesterol',
      subject: { reference: 'Patient/someone-else' }, performer: [{ reference: 'Practitioner/synthetic' }],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(created.body.data.resource_type).toBe('Observation');
    const id: string = created.body.data.source_resource_id;
    const self = await stores.engine.managers.records.selfPatient(ctx);
    const marked = async () => {
      const stored = await stores.recordsProvider.read('alice', 'Observation', id);
      expect(stored?.sourceId).toBe(created.body.data.source_id);
      expect(stored?.sourceId).not.toBe('source-' + provider.id);
      expect(stored?.resource).toMatchObject({
        resourceType: 'Observation', id, status: 'final',
        category: [{ coding: [{ code: 'laboratory' }] }],
        subject: { reference: self.reference }, performer: [{ reference: self.reference }],
        meta: { source: PATIENT_ENTRY_SOURCE },
      });
      expect(tags(stored!.resource).filter((t) => t === PGHD)).toHaveLength(1);
      return stored!.resource as Observation;
    };

    expect(await marked()).not.toHaveProperty('valueQuantity');
    expect(created.body.data.needs_review).toHaveLength(3);
    expect(tags(await marked())).toContain(NEEDS_REVIEW);
    expect(await chart()).toEqual(['provider-lab']);
    expect((await stores.records.awaitingReview(ctx)).map((x) => x.source_resource_id)).toContain(id);

    expect((await call('POST', '/api/secure/records/review/' + id + '/confirm')).status).toBe(200);
    expect(tags(await marked())).not.toContain(NEEDS_REVIEW);
    expect(await chart()).toContain(id);

    const path = '/api/secure/resource/patient-entry/Observation/' + id;
    const edited = await call('PUT', path, {
      name: 'Synthetic cholesterol', value: 180, unit: 'mg/dL', effective_date_time: '2026-09-20',
      performer: [{ reference: 'Practitioner/synthetic' }],
    });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(await marked()).toMatchObject({ code: { text: 'Synthetic cholesterol' }, valueQuantity: { value: 180, unit: 'mg/dL' }, effectiveDateTime: '2026-09-20' });
    expect(edited.body.data.needs_review).toHaveLength(1);
    expect(tags(await marked())).toContain(NEEDS_REVIEW);
    expect(await chart()).toEqual(['provider-lab']);

    const words = await call('PUT', path, { kind: 'lab', name: 'Synthetic cholesterol', value_text: 'Below detection limit' });
    expect(words.status, JSON.stringify(words.body)).toBe(200);
    expect(await marked()).toMatchObject({ valueString: 'Below detection limit', effectiveDateTime: '2026-09-20' });
    expect(await marked()).not.toHaveProperty('valueQuantity');
    expect((await marked()).meta?.tag?.filter((t) => t.code === 'lab')).toHaveLength(1);

    const before = await stores.recordsProvider.read('alice', 'Observation', id);
    expect((await call('PUT', path, { name: '' })).status).toBe(400);
    expect((await call('PUT', path, { name: 'Synthetic cholesterol', value_text: 3 })).status).toBe(400);
    expect((await call('PUT', path, { kind: 'allergy', name: 'Synthetic pollen' })).status).toBe(409);
    expect((await call('PUT', path, { kind: 'vital', vital: 'weight', value: 70 })).status).toBe(409);
    expect(await stores.recordsProvider.read('alice', 'Observation', id)).toEqual(before);

    expect((await call('PUT', '/api/secure/resource/patient-entry/Observation/provider-lab', { kind: 'lab', name: 'Changed', value: 1 })).status).toBe(409);
    expect((await call('DELETE', '/api/secure/resource/fhir/Observation/provider-lab')).status).toBe(409);

    expect((await call('DELETE', '/api/secure/resource/fhir/Observation/' + id)).status).toBe(200);
    expect(await stores.recordsProvider.read('alice', 'Observation', id)).toBeUndefined();
    expect(await stores.recordsProvider.read('alice', 'Observation', 'provider-lab')).toEqual(providerBefore);
  });

  it('keeps missing and unreadable lab dates when the entry is edited without a date', async () => {
    for (const date of [undefined, 'last spring']) {
      const created = await call('POST', '/api/secure/resource/patient-entry', { kind: 'lab', name: 'Synthetic test', value: 1, ...(date ? { effective_date_time: date } : {}) });
      expect(created.status, JSON.stringify(created.body)).toBe(200);
      const path = '/api/secure/resource/patient-entry/Observation/' + created.body.data.source_resource_id;
      const edited = await call('PUT', path, { name: 'Synthetic corrected test', value: 2 });
      expect(edited.status, JSON.stringify(edited.body)).toBe(200);
      expect(edited.body.data.resource).not.toHaveProperty('effectiveDateTime');
      expect(edited.body.data.needs_review).toHaveLength(2);
      if (date) expect(edited.body.data.needs_review.join(' ')).toContain(date);
      const dated = await call('PUT', path, { name: 'Synthetic corrected test', value: 2, effective_date_time: '2025-01-02' });
      expect(dated.status).toBe(200);
      expect(dated.body.data.resource.effectiveDateTime).toBe('2025-01-02');
      expect(dated.body.data.needs_review).toHaveLength(1);
    }
  });

  it('keeps editing an existing home glucose reading as a vital', async () => {
    const created = await call('POST', '/api/secure/resource/patient-entry', { kind: 'vital', vital: 'glucose', value: 100, unit: 'mg/dL', effective_date_time: '2026-09-20' });
    expect(created.status).toBe(200);
    const path = '/api/secure/resource/patient-entry/Observation/' + created.body.data.source_resource_id;
    const edited = await call('PUT', path, { vital: 'glucose', value: 110, unit: 'mg/dL' });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(edited.body.data.needs_review).toEqual([]);
    expect(edited.body.data.resource.code.coding[0].code).toBe('41653-7');
    expect((await call('PUT', path, { kind: 'lab', name: 'glucose', value: 110, unit: 'mg/dL' })).status).toBe(409);
  });

  it('keeps an unknown or descriptive procedure date when the entry is edited without a date', async () => {
    for (const date of [undefined, 'as a child']) {
      const created = await call('POST', '/api/secure/resource/patient-entry', { kind: 'procedure', name: 'Synthetic surgery', status: 'completed', ...(date ? { effective_date_time: date } : {}) });
      expect(created.status, JSON.stringify(created.body)).toBe(200);
      const path = '/api/secure/resource/patient-entry/Procedure/' + created.body.data.source_resource_id;
      const edited = await call('PUT', path, { name: 'Synthetic corrected surgery', status: 'completed' });
      expect(edited.status, JSON.stringify(edited.body)).toBe(200);
      expect(edited.body.data.resource).not.toHaveProperty('performedDateTime');
      expect(edited.body.data.resource.performedString).toBe(date);
      expect(edited.body.data.needs_review).toHaveLength(2);
      expect(tags(edited.body.data.resource)).toContain(NEEDS_REVIEW);
      const dated = await call('PUT', path, { name: 'Synthetic corrected surgery', status: 'completed', effective_date_time: '2025-01-02' });
      expect(dated.body.data.resource.performedDateTime).toBe('2025-01-02');
      expect(dated.body.data.resource).not.toHaveProperty('performedString');
      expect(dated.body.data.needs_review).toHaveLength(1);
    }
  });

  it('creates, reviews, edits and deletes a patient-reported visit without touching a provider visit', async () => {
    const ctx = ApiContext.system('test', 'alice', stores.engine);
    const provider = await stores.sources.add(ctx, { userId: 'alice', display: 'Synthetic clinic', fhirBaseUrl: 'https://clinic.example.test/fhir', tokenUrl: '', clientId: '', patient: '', resourceTypes: [], accessToken: '', refreshToken: '', expiresAt: 0, platformType: 'fasten', environment: '' });
    await stores.records.writer(ctx, 'source-' + provider.id).upsert({
      resourceType: 'Encounter', id: 'provider-visit', status: 'finished', class: { display: 'ambulatory' },
      subject: { display: 'Synthetic patient' }, type: [{ text: 'Synthetic check-up' }], period: { start: '2026-09-20' },
    });
    const providerBefore = await stores.recordsProvider.read('alice', 'Encounter', 'provider-visit');
    const chart = async () => (await stores.engine.managers.records.list(ctx, 'Encounter')).map((r) => r['source_resource_id']);

    expect((await call('POST', '/api/secure/resource/patient-entry', { kind: 'visit', name: '' })).status).toBe(400);
    expect((await call('POST', '/api/secure/resource/patient-entry', { kind: 'visit', name: 'Synthetic check-up', encounter_class: 3 })).status).toBe(400);
    const created = await call('POST', '/api/secure/resource/patient-entry', {
      kind: 'visit', name: 'Synthetic check-up', effective_date_time: '2026-09-20',
      subject: { reference: 'Patient/someone-else' },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(created.body.data.resource_type).toBe('Encounter');
    const id: string = created.body.data.source_resource_id;
    const self = await stores.engine.managers.records.selfPatient(ctx);
    const read = async () => {
      const stored = await stores.recordsProvider.read('alice', 'Encounter', id);
      expect(stored?.sourceId).toBe(created.body.data.source_id);
      expect(stored?.sourceId).not.toBe('source-' + provider.id);
      expect(stored?.resource).toMatchObject({ resourceType: 'Encounter', id, subject: { reference: self.reference }, meta: { source: PATIENT_ENTRY_SOURCE } });
      expect(stored?.resource).not.toHaveProperty('note');
      expect(tags(stored!.resource).filter((t) => t === PGHD)).toHaveLength(1);
      return stored!.resource as unknown as Encounter;
    };

    const first = await read();
    expect(first).toMatchObject({
      status: 'unknown',
      class: { extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: 'unknown' }] },
      type: [{ text: 'Synthetic check-up' }],
      period: { start: '2026-09-20' },
    });
    expect(first.participant).toBeUndefined();
    expect(created.body.data.needs_review.length).toBeGreaterThan(1);
    expect(tags(first)).toContain(NEEDS_REVIEW);
    expect(await chart()).toEqual(['provider-visit']);
    const pending = (await stores.records.awaitingReview(ctx)).find((x) => x.source_resource_id === id);
    expect(pending?.reasons).toEqual(created.body.data.needs_review);
    expect(pending?.title).toBe('Synthetic check-up');

    expect((await call('POST', '/api/secure/records/review/' + id + '/confirm')).status).toBe(200);
    expect(tags(await read())).not.toContain(NEEDS_REVIEW);
    expect(await chart()).toContain(id);

    const path = '/api/secure/resource/patient-entry/Encounter/' + id;
    const edited = await call('PUT', path, {
      name: 'Synthetic follow-up', status: 'finished', encounter_class: 'virtual', performer: 'Dr Synthetic',
    });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(await read()).toMatchObject({
      status: 'finished', class: { display: 'virtual' }, type: [{ text: 'Synthetic follow-up' }],
      participant: [{ individual: { display: 'Dr Synthetic' } }], period: { start: '2026-09-20' },
    });
    expect(tags(await read())).toContain(NEEDS_REVIEW);
    expect(await chart()).toEqual(['provider-visit']);

    expect((await call('PUT', path, { name: 'Synthetic follow-up', status: 'finished' })).status).toBe(200);
    expect(await read()).toMatchObject({ class: { display: 'virtual' }, participant: [{ individual: { display: 'Dr Synthetic' } }] });

    const before = await stores.recordsProvider.read('alice', 'Encounter', id);
    expect((await call('PUT', path, { name: '' })).status).toBe(400);
    expect((await call('PUT', path, { name: 'Synthetic follow-up', encounter_class: 3 })).status).toBe(400);
    expect((await call('PUT', path, { kind: 'allergy', name: 'Synthetic pollen' })).status).toBe(409);
    expect((await call('PUT', path, { name: 'Changed' }, 'bob')).status).toBe(404);
    expect((await call('DELETE', '/api/secure/resource/fhir/Encounter/' + id, undefined, 'bob')).status).toBe(404);
    expect(await stores.recordsProvider.read('alice', 'Encounter', id)).toEqual(before);

    const cleared = await call('PUT', path, { name: 'Synthetic follow-up', status: 'finished', encounter_class: '', performer: '' });
    expect(cleared.status).toBe(200);
    const afterClear = await read();
    expect(afterClear.class.code).toBeUndefined();
    expect(afterClear.class.display).toBeUndefined();
    expect(afterClear.participant).toBeUndefined();

    expect((await call('PUT', '/api/secure/resource/patient-entry/Encounter/provider-visit', { kind: 'visit', name: 'Changed' })).status).toBe(409);
    expect((await call('DELETE', '/api/secure/resource/fhir/Encounter/provider-visit')).status).toBe(409);
    expect((await call('DELETE', '/api/secure/resource/fhir/Encounter/' + id)).status).toBe(200);
    expect(await stores.recordsProvider.read('alice', 'Encounter', id)).toBeUndefined();
    expect(await stores.recordsProvider.read('alice', 'Encounter', 'provider-visit')).toEqual(providerBefore);
  });

  it('keeps a missing or unreadable visit date through an edit', async () => {
    const ctx = ApiContext.system('test', 'alice', stores.engine);
    for (const date of [undefined, 'last summer', '2026-02-30', '3']) {
      const created = await call('POST', '/api/secure/resource/patient-entry', {
        kind: 'visit', name: 'Synthetic visit', status: 'finished', encounter_class: 'ambulatory',
        ...(date ? { effective_date_time: date } : {}),
      });
      expect(created.status, JSON.stringify(created.body)).toBe(200);
      const id: string = created.body.data.source_resource_id;
      const resource = created.body.data.resource as Encounter;
      expect(resource.period).toBeUndefined();
      expect(resource).not.toHaveProperty('note');
      if (date) expect(resource.extension).toContainEqual({ url: VISIT_ORIGINAL_DATE, valueString: date });

      const edited = await call('PUT', '/api/secure/resource/patient-entry/Encounter/' + id, {
        name: 'Synthetic corrected visit', status: 'finished',
      });
      expect(edited.status, JSON.stringify(edited.body)).toBe(200);
      expect(edited.body.data.resource.period).toBeUndefined();
      if (date) expect(edited.body.data.resource.extension).toContainEqual({ url: VISIT_ORIGINAL_DATE, valueString: date });
      const pending = (await stores.records.awaitingReview(ctx)).find((x) => x.source_resource_id === id);
      expect(pending?.reasons).toEqual(edited.body.data.needs_review);

      const dated = await call('PUT', '/api/secure/resource/patient-entry/Encounter/' + id, {
        name: 'Synthetic corrected visit', status: 'finished', effective_date_time: '2026-09-21',
      });
      expect(dated.body.data.resource.period).toEqual({ start: '2026-09-21' });
      expect(JSON.stringify(dated.body.data.resource)).not.toContain(VISIT_ORIGINAL_DATE);
    }
  });

  it.each([
    { kind: 'symptom', category: 'survey', name: 'Synthetic headache', other: 'lifestyle' },
    { kind: 'lifestyle', category: 'social-history', name: 'Synthetic smoking', other: 'symptom' },
  ])('creates, reviews, edits and deletes a patient-reported $kind without touching a provider record', async (c) => {
    const ctx = ApiContext.system('test', 'alice', stores.engine);
    const provider = await stores.sources.add(ctx, { userId: 'alice', display: 'Synthetic clinic', fhirBaseUrl: 'https://clinic.example.test/fhir', tokenUrl: '', clientId: '', patient: '', resourceTypes: [], accessToken: '', refreshToken: '', expiresAt: 0, platformType: 'fasten', environment: '' });
    const providerCategory = [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: c.category }] }];
    await stores.records.writer(ctx, 'source-' + provider.id).upsert({
      resourceType: 'Observation', id: 'provider-observation', status: 'final', subject: { display: 'Synthetic patient' },
      category: providerCategory, code: { text: c.name }, valueString: 'Provider words',
    });
    // Even copied patient-reported marks do not make a provider's record editable.
    await stores.records.writer(ctx, 'source-' + provider.id).upsert({
      resourceType: 'Observation', id: 'provider-marked', status: 'final',
      meta: { source: PATIENT_ENTRY_SOURCE, tag: [{ system: RECORD_ORIGIN, code: PGHD }] },
      category: providerCategory, code: { text: c.name },
    });
    const providerBefore = await stores.recordsProvider.read('alice', 'Observation', 'provider-observation');
    const providerMarkedBefore = await stores.recordsProvider.read('alice', 'Observation', 'provider-marked');
    const chart = async () => (await stores.engine.managers.records.list(ctx, 'Observation')).map((r) => r['source_resource_id']);

    expect((await call('POST', '/api/secure/resource/patient-entry', { kind: c.kind, name: c.name }, '')).status).toBe(401);
    expect((await call('POST', '/api/secure/resource/patient-entry', { kind: c.kind, name: '' })).status).toBe(400);
    const created = await call('POST', '/api/secure/resource/patient-entry', {
      kind: c.kind, name: c.name,
      subject: { reference: 'Patient/someone-else' }, performer: [{ reference: 'Practitioner/synthetic' }],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(created.body.data.resource_type).toBe('Observation');
    const id: string = created.body.data.source_resource_id;
    const self = await stores.engine.managers.records.selfPatient(ctx);
    const marked = async () => {
      const stored = await stores.recordsProvider.read('alice', 'Observation', id);
      expect(stored?.sourceId).toBe(created.body.data.source_id);
      expect(stored?.sourceId).not.toBe('source-' + provider.id);
      expect(stored?.resource).toMatchObject({
        resourceType: 'Observation', id, status: 'final',
        category: [{ coding: [{ code: c.category }] }],
        subject: { reference: self.reference }, performer: [{ reference: self.reference }],
        meta: { source: PATIENT_ENTRY_SOURCE },
      });
      expect(tags(stored!.resource).filter((t) => t === PGHD)).toHaveLength(1);
      expect(stored!.resource.meta?.tag?.filter((t) => t.system === LAB_ENTRY_TAG.system && t.code === c.kind)).toHaveLength(1);
      return stored!.resource as Observation;
    };

    const initialChart = await chart();
    expect(initialChart).toContain('provider-observation');
    expect(initialChart).not.toContain(id);
    expect(created.body.data.needs_review).toHaveLength(2);
    expect(tags(await marked())).toContain(NEEDS_REVIEW);
    const waiting = (await stores.records.awaitingReview(ctx)).find((x) => x.source_resource_id === id);
    expect(waiting?.reasons).toEqual(created.body.data.needs_review);

    expect((await call('POST', '/api/secure/records/review/' + id + '/confirm')).status).toBe(200);
    expect(tags(await marked())).not.toContain(NEEDS_REVIEW);
    expect(await chart()).toContain(id);

    const path = '/api/secure/resource/patient-entry/Observation/' + id;
    const edited = await call('PUT', path, {
      name: c.name, value_text: 'Only sometimes', effective_date_time: '2026-09-20',
      performer: [{ reference: 'Practitioner/synthetic' }],
    });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(await marked()).toMatchObject({ code: { text: c.name }, valueString: 'Only sometimes', effectiveDateTime: '2026-09-20' });
    expect(edited.body.data.needs_review).toHaveLength(1);
    expect(tags(await marked())).toContain(NEEDS_REVIEW);
    expect(await chart()).not.toContain(id);

    const numeric = await call('PUT', path, { kind: c.kind, name: c.name, value: 2, unit: 'times' });
    expect(numeric.status, JSON.stringify(numeric.body)).toBe(200);
    expect(await marked()).toMatchObject({ valueQuantity: { value: 2, unit: 'times' }, effectiveDateTime: '2026-09-20' });
    expect(await marked()).not.toHaveProperty('valueString');

    const before = await stores.recordsProvider.read('alice', 'Observation', id);
    expect((await call('PUT', path, { name: '' })).status).toBe(400);
    expect((await call('PUT', path, { name: c.name, value_text: 3 })).status).toBe(400);
    for (const kind of [c.other, 'lab', 'vital', 'allergy']) {
      expect((await call('PUT', path, { kind, name: c.name, value: 1 })).status).toBe(409);
    }
    expect((await call('PUT', path, { kind: c.kind, name: 'Changed' }, 'bob')).status).toBe(404);
    expect((await call('DELETE', '/api/secure/resource/fhir/Observation/' + id, undefined, 'bob')).status).toBe(404);
    expect(await stores.recordsProvider.read('alice', 'Observation', id)).toEqual(before);

    for (const providerId of ['provider-observation', 'provider-marked']) {
      expect((await call('PUT', '/api/secure/resource/patient-entry/Observation/' + providerId, { kind: c.kind, name: 'Changed' })).status).toBe(409);
      expect((await call('DELETE', '/api/secure/resource/fhir/Observation/' + providerId)).status).toBe(409);
    }
    for (const first of [
      { kind: 'lab', name: 'Synthetic lab', value: 1 },
      { kind: 'vital', vital: 'weight', value: 70, unit: 'kg' },
    ]) {
      const existing = await call('POST', '/api/secure/resource/patient-entry', first);
      expect(existing.status, JSON.stringify(existing.body)).toBe(200);
      expect((await call('PUT', '/api/secure/resource/patient-entry/Observation/' + existing.body.data.source_resource_id, { kind: c.kind, name: c.name })).status).toBe(409);
    }

    expect((await call('DELETE', '/api/secure/resource/fhir/Observation/' + id)).status).toBe(200);
    expect(await stores.recordsProvider.read('alice', 'Observation', id)).toBeUndefined();
    expect(await stores.recordsProvider.read('alice', 'Observation', 'provider-observation')).toEqual(providerBefore);
    expect(await stores.recordsProvider.read('alice', 'Observation', 'provider-marked')).toEqual(providerMarkedBefore);
  });

  it.each(['symptom', 'lifestyle'])('keeps missing and unreadable %s dates when the entry is edited without a date', async (kind) => {
    for (const date of [undefined, 'last spring']) {
      const created = await call('POST', '/api/secure/resource/patient-entry', { kind, name: 'Synthetic entry', ...(date ? { effective_date_time: date } : {}) });
      expect(created.status, JSON.stringify(created.body)).toBe(200);
      const path = '/api/secure/resource/patient-entry/Observation/' + created.body.data.source_resource_id;
      for (let i = 0; i < 2; i++) {
        const edited = await call('PUT', path, { name: 'Synthetic corrected entry' + i });
        expect(edited.status, JSON.stringify(edited.body)).toBe(200);
        expect(edited.body.data.resource).not.toHaveProperty('effectiveDateTime');
        expect(edited.body.data.needs_review).toHaveLength(2);
        if (date) expect(edited.body.data.needs_review.join(' ')).toContain(date);
      }
      const dated = await call('PUT', path, { name: 'Synthetic corrected entry', effective_date_time: '2025-01-02' });
      expect(dated.status).toBe(200);
      expect(dated.body.data.resource.effectiveDateTime).toBe('2025-01-02');
      expect(dated.body.data.needs_review).toHaveLength(1);
    }
  });
});
