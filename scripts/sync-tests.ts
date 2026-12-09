/**
 * Does a resync duplicate? (yourphr#539, gate 5)
 *
 * The failure this exists to rule out is a record list that doubles every time somebody presses
 * refresh — worse than one that fails, because it looks like it worked.
 *
 * Driven by a fake FHIR server (reached by name through an injected transport) and a temporary SQLite file: no network, no credentials,
 * no patient data, so it runs in CI.
 *
 *   npm run sync
 */
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Bundle } from '@medplum/fhirtypes';
import { SqliteFhirRepository } from '../src/SqliteFhirRepository.js';
import { SqliteRecordsProvider } from '../src/app/providers/SqliteRecordsProvider.js';
import { FhirHttpError, syncFrom, nextPageUrl } from '../src/sources/index.js';
import { SmartSourceClientProvider } from '../src/app/providers/SmartSourceClientProvider.js';
import type { ConnectedSource } from '../src/app/providers/BaseSourcesProvider.js';
import { narrowTypes, readCapability, attachmentRefs, ATTACHMENT_OWNER_TYPES, type AttachmentRef } from '../src/sources/index.js';
import { fetchDocuments } from '../src/sync/documents.js';
import { sha1Base64 } from '../src/sync/binary.js';
import { fakeOrigin, fakeHostTransport } from './lib/fake-hosts.js';

/** Reaches the fake servers below by name, through the injected transport (yourphr#899) — no switch on the guard. */
const transport = fakeHostTransport();

const results: { name: string; ok: boolean; detail: string }[] = [];
function check(name: string, ok: boolean, detail = ''): void {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

function condition(id: string, text: string) {
  return {
    resourceType: 'Condition' as const,
    id,
    subject: { reference: 'Patient/p1' },
    code: { text },
    recordedDate: '2026-01-01',
  };
}

/** Serves two pages of Conditions, linked by `next`, plus a Patient. */
function startFhirServer(pageTwoText = 'Asthma') {
  let requests = 0;
  const server = createServer((req, res: ServerResponse) => {
    requests++;
    const base = fakeOrigin((server.address() as AddressInfo).port);
    const send = (bundle: Bundle) => {
      res.writeHead(200, { 'content-type': 'application/fhir+json' });
      res.end(JSON.stringify(bundle));
    };

    if (req.url?.startsWith('/Everything?page=2')) {
      send({
        resourceType: 'Bundle',
        type: 'searchset',
        entry: [{ resource: condition('c3', pageTwoText) }, { resource: { resourceType: 'Patient', id: 'p1' } }],
      });
      return;
    }
    if (req.url?.startsWith('/Everything')) {
      send({
        resourceType: 'Bundle',
        type: 'searchset',
        link: [{ relation: 'next', url: `${base}/Everything?page=2` }],
        entry: [{ resource: condition('c1', 'Hypertension') }, { resource: condition('c2', 'Diabetes') }],
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return { server, requestCount: () => requests };
}

function listen(server: ReturnType<typeof startFhirServer>['server']): Promise<string> {
  return new Promise((done) =>
    server.listen(0, '127.0.0.1', () => done(fakeOrigin((server.address() as AddressInfo).port)))
  );
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'spike-sync-'));
  const dbFile = join(dir, 'sync.db');
  const repo = new SqliteFhirRepository({ file: dbFile, userId: 'user-a' });
  const records = SqliteRecordsProvider.overRepository(repo);
  const writerFor = (sourceId = '') => records.writer(repo.userId ?? '', sourceId);

  console.log('\nnext-link handling\n');
  const sameOrigin: Bundle = {
    resourceType: 'Bundle',
    type: 'searchset',
    link: [{ relation: 'next', url: 'https://fhir.example.com/Everything?page=2' }],
  };
  check(
    'follows a next link on the same origin',
    nextPageUrl(sameOrigin, 'https://fhir.example.com/Everything') === 'https://fhir.example.com/Everything?page=2'
  );
  check('returns nothing when there is no next link', nextPageUrl({ resourceType: 'Bundle', type: 'searchset' }, 'https://fhir.example.com/x') === undefined);

  // A provider paging the client onto another host would be handed the Authorization header.
  const offOrigin: Bundle = {
    resourceType: 'Bundle',
    type: 'searchset',
    link: [{ relation: 'next', url: 'https://evil.example.net/steal' }],
  };
  let leftOrigin = '';
  try {
    nextPageUrl(offOrigin, 'https://fhir.example.com/Everything');
  } catch (err) {
    leftOrigin = (err as Error).message;
  }
  check('refuses a next link that leaves the origin', leftOrigin.includes('leaves the origin'), leftOrigin);

  const relative: Bundle = {
    resourceType: 'Bundle',
    type: 'searchset',
    link: [{ relation: 'next', url: '/Everything?page=2' }],
  };
  check(
    'resolves a relative next link against the current page',
    nextPageUrl(relative, 'https://fhir.example.com/Everything') === 'https://fhir.example.com/Everything?page=2'
  );

  console.log('\nfirst sync\n');
  const provider = startFhirServer();
  const base = await listen(provider.server);

  const first = await syncFrom(`${base}/Everything`, { writer: writerFor(), accessToken: 'at-1', transport });
  check('follows the next link across pages', first.pages === 2, `${first.pages} pages`);
  check('receives every resource', first.received === 4, `${first.received}`);
  check('creates all four on a first run', first.created === 4 && first.updated === 0, `${first.created} created, ${first.updated} updated`);

  const afterFirst = await repo.search({ resourceType: 'Condition', count: 100, total: 'accurate' });
  check('three Conditions stored', afterFirst.total === 3, `${afterFirst.total}`);

  console.log('\nresync — the gate\n');
  const second = await syncFrom(`${base}/Everything`, { writer: writerFor(), accessToken: 'at-1', transport });
  check('a resync creates nothing new', second.created === 0, `${second.created} created`);
  // yourphr#781: identical records are confirmed, not rewritten — no new version, no history copy.
  check('a resync of identical records writes nothing: all unchanged, none updated', second.unchanged === 4 && second.updated === 0, `${second.updated} updated, ${second.unchanged} unchanged`);

  const afterSecond = await repo.search({ resourceType: 'Condition', count: 100, total: 'accurate' });
  check('the record count is unchanged after a resync', afterSecond.total === 3, `${afterSecond.total} (was ${afterFirst.total})`);

  const third = await syncFrom(`${base}/Everything`, { writer: writerFor(), accessToken: 'at-1', transport });
  const afterThird = await repo.search({ resourceType: 'Condition', count: 100, total: 'accurate' });
  check('and after a third', afterThird.total === 3, `${afterThird.total}`);
  check('a third sync still creates nothing', third.created === 0);

  console.log('\nchanged records update rather than duplicate\n');
  provider.server.close();
  const revised = startFhirServer('Asthma, resolved');
  const revisedBase = await listen(revised.server);
  await syncFrom(`${revisedBase}/Everything`, { writer: writerFor(), accessToken: 'at-1', transport });

  const c3 = (await repo.readResource('Condition', 'c3')) as { code?: { text?: string } };
  check('the updated text replaced the old one', c3.code?.text === 'Asthma, resolved', c3.code?.text ?? 'missing');
  const afterUpdate = await repo.search({ resourceType: 'Condition', count: 100, total: 'accurate' });
  check('a changed record did not add a row', afterUpdate.total === 3, `${afterUpdate.total}`);
  revised.server.close();

  console.log('\nrecords that cannot be synced safely\n');
  const idless = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/fhir+json' });
    res.end(
      JSON.stringify({
        resourceType: 'Bundle',
        type: 'searchset',
        entry: [{ resource: { resourceType: 'Condition', code: { text: 'no id' } } }, { resource: null }],
      })
    );
  });
  const idlessBase = await listen(idless as never);
  const idlessReport = await syncFrom(`${idlessBase}/Everything`, { writer: writerFor(), accessToken: 'at-1', transport });
  check('a resource with no id is skipped, not stored', idlessReport.created === 0, `${idlessReport.created} created`);
  check('and the skip is reported rather than silent', idlessReport.skipped.length === 2, `${idlessReport.skipped.length} skipped`);
  idless.close();

  console.log('\ntwo providers, one resource id\n');

  // The store keys on (resource_type, id, user_id) — there is no source in the key, and there
  // should not be: FHIR identity is (resourceType, id), Medplum's FhirRepository.readResource takes
  // no source, and references like "Patient/p1" resolve by that pair. Forking that contract would
  // fork the whole spike.
  //
  // But two providers CAN issue the same id to one person — the earlier shadow run measured 0
  // collisions across 8 real sources, which is a property of one person's data, not a guarantee.
  // Overwriting is the worst available answer: the record does not double, it DISAPPEARS, and the
  // row count never changes so nothing looks wrong. Writes are therefore attributed to a source and
  // a contested id is refused and reported.
  const providerA = startFhirServer();
  const aBase = await listen(providerA.server);
  const firstRun = await syncFrom(`${aBase}/Everything`, {
    writer: writerFor('epic'),
    accessToken: 'at-a',
    transport,
  });
  check('a first source stores normally', firstRun.collisions.length === 0);
  providerA.server.close();

  const collide = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/fhir+json' });
    res.end(
      JSON.stringify({
        resourceType: 'Bundle',
        type: 'searchset',
        entry: [
          { resource: { resourceType: 'Condition', id: 'c1', code: { text: 'A DIFFERENT PROVIDER' } } },
          { resource: { resourceType: 'Condition', id: 'zz9', code: { text: 'Uncontested' } } },
        ],
      })
    );
  });
  const collideBase = await listen(collide as never);
  const crossSource = await syncFrom(`${collideBase}/Everything`, {
    writer: writerFor('cerner'),
    accessToken: 'at-b',
    transport,
  });
  collide.close();

  check('the colliding record is refused', crossSource.collisions.length === 1, JSON.stringify(crossSource.collisions[0]?.resource));
  check('the refusal names both sources',
    (crossSource.collisions[0]?.detail ?? '').includes('epic') && (crossSource.collisions[0]?.detail ?? '').includes('cerner'),
    crossSource.collisions[0]?.detail ?? 'no detail');

  const c1 = (await repo.readResource('Condition', 'c1')) as { code?: { text?: string } };
  check('the first provider\'s record survives untouched', c1.code?.text === 'Hypertension', c1.code?.text ?? 'missing');

  // One contested id must not cost the patient the rest of the sync.
  check('uncontested records from the second source still store', crossSource.created === 1, `${crossSource.created} created`);
  const zz9 = (await repo.readResource('Condition', 'zz9')) as { code?: { text?: string } };
  check('and are readable', zz9.code?.text === 'Uncontested');

  // Attribution must not leak past the run that set it.
  check('the source is not left attributed after a sync', repo.sourceId === undefined, String(repo.sourceId));

  // --- an Epic-shaped server (yourphr#753) ---
  // Epic refuses `Patient?patient=` (Patient has no such search parameter) and an Observation
  // search without a category. The client must READ the patient by id, and a per-type refusal must
  // surface as a FhirHttpError carrying its status, so the manager can skip that type alone.
  const epicSeen: string[] = [];
  const epic = createServer((req, res) => {
    epicSeen.push(req.url ?? '');
    const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/fhir+json' }); res.end(JSON.stringify(body)); };
    // Shaped as Epic's own refusals are (captured live 2026-09-22): a missing REQUIRED parameter is
    // `severity: fatal, code: required` — which is the signal yourphr#754 keys on — while an
    // otherwise-bad request is `code: invalid`, which must NOT trigger a category retry.
    const outcome = (text: string, code = 'invalid', severity = 'error') => ({ resourceType: 'OperationOutcome', issue: [{ severity, code, diagnostics: text }] });
    const url = req.url ?? '';
    if (url === '/metadata') return json(200, {
      resourceType: 'CapabilityStatement', fhirVersion: '4.0.1',
      rest: [{ mode: 'server', resource: [
        { type: 'Patient', searchParam: [{ name: '_id' }, { name: 'identifier' }] },
        { type: 'Observation', searchParam: [{ name: 'patient' }, { name: 'category' }, { name: 'code' }] },
        { type: 'Condition', searchParam: [{ name: 'patient' }, { name: 'category' }] },
        { type: 'Binary', searchParam: [{ name: '_id' }] },
      ] }],
    });
    if (url.startsWith('/Patient?')) return json(400, outcome('patient is not a valid search parameter for Patient'));
    if (url === '/Patient/epic-pt%2B1') return json(200, { resourceType: 'Patient', id: 'epic-pt+1', name: [{ family: 'Lin' }] });
    if (url.startsWith('/Condition?patient=epic-pt%2B1&')) return json(200, { resourceType: 'Bundle', type: 'searchset', entry: [{ resource: { ...condition('epic-c1', 'Asthma'), subject: { reference: 'Patient/epic-pt+1' } } }] });
    if (url.startsWith('/Observation?')) {
      const category = new URL(url, 'http://x').searchParams.get('category');
      // Epic's rule (yourphr#754): no category, no answer. With one, it serves that slice only.
      if (!category) return json(400, outcome('This resource requires a category for searching', 'required', 'fatal'));
      if (category === 'laboratory') return json(200, { resourceType: 'Bundle', type: 'searchset', entry: [{ resource: { resourceType: 'Observation', id: 'epic-lab-1', status: 'final', code: { text: 'Haemoglobin' } } }] });
      if (category === 'vital-signs') return json(200, { resourceType: 'Bundle', type: 'searchset', entry: [{ resource: { resourceType: 'Observation', id: 'epic-vital-1', status: 'final', code: { text: 'Blood pressure' } } }] });
      if (category === 'social-history') return json(403, outcome('not granted'));
      return json(200, { resourceType: 'Bundle', type: 'searchset' });
    }
    json(404, outcome('not found'));
  });
  await new Promise<void>((resolve) => epic.listen(0, '127.0.0.1', resolve));
  const epicBase = fakeOrigin((epic.address() as AddressInfo).port);
  const epicClient = new SmartSourceClientProvider({ transport });
  const epicSource = { id: 9, userId: 'default', display: 'Epic sandbox', fhirBaseUrl: epicBase, tokenUrl: '', clientId: 'cid', patient: 'epic-pt+1', resourceTypes: ['Patient', 'Condition', 'Observation'], accessToken: 'tok', refreshToken: '', expiresAt: 0, lastSyncAt: 0, platformType: 'ehr', environment: 'sandbox' } as unknown as ConnectedSource;
  const epicWriter = writerFor('source-9');

  const epicPatient = await epicClient.fetchPages(epicSource, 'Patient', 'tok', epicWriter, 5);
  check('Epic: the patient is READ by id, never searched with ?patient=', epicPatient.created === 1 && epicSeen.includes('/Patient/epic-pt%2B1') && !epicSeen.some((u) => u.startsWith('/Patient?')), epicSeen.join(' '));
  const epicConditions = await epicClient.fetchPages(epicSource, 'Condition', 'tok', epicWriter, 5);
  check('Epic: the patient id is URL-encoded in a search', epicConditions.created === 1 && epicSeen.some((u) => u.startsWith('/Condition?patient=epic-pt%2B1&')));
  // yourphr#754: the plain search is refused, so the client asks once per US Core category. Labs and
  // vitals arrive; the refused category costs only itself; the type reports once, not ten times.
  const epicObs = await epicClient.fetchPages(epicSource, 'Observation', 'tok', epicWriter, 5);
  const asked = epicSeen.filter((u) => u.startsWith('/Observation?'));
  check('Epic: a refused Observation search is re-asked by category, and labs and vitals arrive',
    epicObs.created === 2 && asked.some((u) => u.includes('category=laboratory')) && asked.some((u) => u.includes('category=vital-signs')),
    `${epicObs.created} created from ${asked.length} searches`);
  check('Epic: the plain search is tried FIRST — a required combination is what a server supports, not what it demands',
    asked[0] === '/Observation?patient=epic-pt%2B1&_count=100', asked[0] ?? 'none');
  check('Epic: one refused category costs only itself, and the fetch says what it did',
    (epicObs.detail ?? '').includes('9 of 10 answered') && (epicObs.detail ?? '').includes('social-history'), epicObs.detail ?? 'no detail');

  // A type nobody has category codes for keeps its refusal: there is nothing better to try.
  let noPlan: unknown;
  try { await epicClient.fetchPages(epicSource, 'CarePlan', 'tok', epicWriter, 5); } catch (err) { noPlan = err; }
  check('a refusal with no category list to fall back on is still a FhirHttpError carrying its status',
    noPlan instanceof FhirHttpError && noPlan.status === 404, String(noPlan));
  // yourphr#756: the statement is read over HTTP and distilled — types, their search parameters,
  // and whether Patient/$everything is advertised.
  const { capability, reason } = await readCapability(epicBase, 'tok', { transport, nowSeconds: 1_700_000_000 });
  check('a CapabilityStatement is read and distilled to what a sync needs',
    !!capability && capability.fhirVersion === '4.0.1' && capability.everything === false && Object.keys(capability.types).length === 4, reason || JSON.stringify(capability?.types));
  check('it narrows a type list to what the server serves AND can search by patient',
    JSON.stringify(narrowTypes(capability!, ['Patient', 'Observation', 'Condition', 'Binary', 'MedicationStatement'])) ===
      JSON.stringify({ keep: ['Patient', 'Observation', 'Condition'], dropped: [{ type: 'Binary', reason: 'the server serves it but not by patient' }, { type: 'MedicationStatement', reason: 'the server does not serve it' }] }));

  const notThere = await readCapability(`${epicBase}/nowhere`, 'tok', { transport });
  check('a statement that cannot be read is a reason, never a throw', notThere.capability === undefined && notThere.reason !== '', notThere.reason);
  epic.close();

  // --- athenahealth: MedicationRequest needs intent ---
  // athenahealth refuses a plain MedicationRequest search with a 403 naming the required combination
  // [[patient,intent],[_id]]. The client asks again once, naming every R4 intent.
  const athenaSeen: string[] = [];
  const athena = createServer((req, res) => {
    athenaSeen.push(req.url ?? '');
    const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/fhir+json' }); res.end(JSON.stringify(body)); };
    const url = new URL(req.url ?? '', 'http://x');
    if (url.pathname === '/MedicationRequest') {
      const intent = url.searchParams.get('intent');
      if (!intent) return json(403, { issue: [{ details: { text: 'The search query could not be performed because one of the required parameter combinations [[patient,intent],[_id]] was not provided.' }, expression: ['patient,intent', '_id'], severity: 'fatal', code: 'forbidden' }], resourceType: 'OperationOutcome' });
      const wanted = intent.split(',');
      const all = [{ resourceType: 'MedicationRequest', id: 'mr-order', status: 'active', intent: 'order', subject: { reference: 'Patient/ath-1' } },
        { resourceType: 'MedicationRequest', id: 'mr-plan', status: 'completed', intent: 'plan', subject: { reference: 'Patient/ath-1' } }];
      return json(200, { resourceType: 'Bundle', type: 'searchset', entry: all.filter((r) => wanted.includes(r.intent)).map((resource) => ({ resource })) });
    }
    if (url.pathname === '/Immunization') return json(403, { resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'forbidden', diagnostics: 'insufficient_scope' }] });
    json(404, { resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'not-found' }] });
  });
  await new Promise<void>((resolve) => athena.listen(0, '127.0.0.1', resolve));
  const athenaBase = fakeOrigin((athena.address() as AddressInfo).port);
  const athenaSource = { ...epicSource, id: 10, display: 'athenahealth', fhirBaseUrl: athenaBase, patient: 'ath-1' } as unknown as ConnectedSource;
  const athenaMeds = await epicClient.fetchPages(athenaSource, 'MedicationRequest', 'tok', writerFor('source-10'), 5);
  const medAsks = athenaSeen.filter((u) => u.startsWith('/MedicationRequest?'));
  check('athenahealth: a refused MedicationRequest search is re-asked once with every intent, and orders AND plans arrive',
    athenaMeds.created === 2 && medAsks.length === 2 && (medAsks[1] ?? '').includes('intent=proposal%2Cplan%2Corder'),
    `${athenaMeds.created} created from ${medAsks.join(' ')}`);
  check('athenahealth: the fetch says it asked by intent', (athenaMeds.detail ?? '').startsWith('asked by intent'), athenaMeds.detail ?? 'no detail');
  let scopeRefusal: unknown;
  try { await epicClient.fetchPages(athenaSource, 'Immunization', 'tok', writerFor('source-10'), 5); } catch (err) { scopeRefusal = err; }
  check('athenahealth: a 403 for a scope never granted is not retried',
    scopeRefusal instanceof FhirHttpError && scopeRefusal.status === 403 && athenaSeen.filter((u) => u.startsWith('/Immunization?')).length === 1, String(scopeRefusal));
  athena.close();

  // --- Patient/$everything where advertised (yourphr#758) ---
  const everythingSeen: string[] = [];
  const everythingServer = createServer((req, res) => {
    everythingSeen.push(req.url ?? '');
    const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/fhir+json' }); res.end(JSON.stringify(body)); };
    if (req.url === '/metadata') return json(200, {
      resourceType: 'CapabilityStatement', fhirVersion: '4.0.1',
      rest: [{ mode: 'server', resource: [{ type: 'Patient', searchParam: [{ name: '_id' }], operation: [{ name: 'everything' }] }, { type: 'Condition', searchParam: [{ name: 'patient' }] }] }],
    });
    if ((req.url ?? '').startsWith('/Patient/ev-1/%24everything') || (req.url ?? '').startsWith('/Patient/ev-1/$everything')) {
      return json(200, { resourceType: 'Bundle', type: 'searchset', entry: [
        { resource: { resourceType: 'Patient', id: 'ev-1' } },
        { resource: condition('ev-c1', 'From $everything') },
      ] });
    }
    json(404, { resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'not-found' }] });
  });
  const everythingBase = await listen(everythingServer as never);
  const everythingCap = await readCapability(everythingBase, 'tok', { transport });
  check('a server that advertises Patient/$everything is recognised', everythingCap.capability?.everything === true, everythingCap.reason);

  const everythingClient = new SmartSourceClientProvider({ transport });
  const everythingSource = { ...epicSource, id: 10, fhirBaseUrl: everythingBase, patient: 'ev-1' } as ConnectedSource;
  const everythingReport = await everythingClient.fetchEverything(everythingSource, 'tok', writerFor('source-10'), 5);
  check('the operation returns the record in one call, paged and stored like any other fetch',
    everythingReport.created === 2 && everythingSeen.some((u) => u.includes('everything')), `${everythingReport.created} created`);
  everythingServer.close();

  // --- transient failures and the page budget (yourphr#759) ---
  let flakeHits = 0;
  const flaky = createServer((req, res) => {
    flakeHits++;
    // 502 once, then the real answer: a gateway blip must not cost the type its whole cycle.
    if (flakeHits === 1) { res.writeHead(502, { 'content-type': 'text/html' }); res.end('<html>bad gateway</html>'); return; }
    res.writeHead(200, { 'content-type': 'application/fhir+json' });
    res.end(JSON.stringify({ resourceType: 'Bundle', type: 'searchset', entry: [{ resource: condition('flaky-1', 'Retried') }] }));
  });
  const flakyBase = await listen(flaky as never);
  const retried = await syncFrom(`${flakyBase}/Condition?patient=p1`, { writer: writerFor('flaky'), accessToken: 'at', transport });
  check('a 502 is retried once, and the records arrive', retried.created === 1 && flakeHits === 2, `${flakeHits} requests, ${retried.created} created`);
  flaky.close();

  let refusalHits = 0;
  const refusing = createServer((_req, res) => {
    refusalHits++;
    res.writeHead(400, { 'content-type': 'application/fhir+json' });
    res.end(JSON.stringify({ resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'invalid', diagnostics: 'no' }] }));
  });
  const refusingBase = await listen(refusing as never);
  let refused: unknown;
  try { await syncFrom(`${refusingBase}/Condition?patient=p1`, { writer: writerFor('refusing'), accessToken: 'at', transport }); } catch (err) { refused = err; }
  check('a 4xx is NOT retried — it will say the same thing again', refusalHits === 1 && refused instanceof FhirHttpError, `${refusalHits} requests`);
  refusing.close();

  const endless = createServer((req, res) => {
    const base = fakeOrigin((endless.address() as AddressInfo).port);
    res.writeHead(200, { 'content-type': 'application/fhir+json' });
    res.end(JSON.stringify({
      resourceType: 'Bundle', type: 'searchset',
      link: [{ relation: 'next', url: `${base}/Condition?page=${Number(new URL(req.url ?? '', base).searchParams.get('page') ?? '0') + 1}` }],
      entry: [{ resource: condition(`endless-${new URL(req.url ?? '', base).searchParams.get('page') ?? '0'}`, 'Forever') }],
    }));
  });
  const endlessBase = await listen(endless as never);
  const capped2 = await syncFrom(`${endlessBase}/Condition?page=0`, { writer: writerFor('endless'), accessToken: 'at', maxPages: 3, transport });
  check('a provider that always returns a next link is TRUNCATED, not thrown away',
    capped2.truncated === true && capped2.pages === 3 && capped2.created === 3, `${capped2.pages} pages, ${capped2.created} created, truncated=${capped2.truncated}`);
  endless.close();

  console.log('\ndocuments behind the records (yourphr#776)\n');
  // A synthetic provider: DocumentReferences that point at Binaries, one served as the native file,
  // one as FHIR JSON, one refused. Nothing here is a real record.
  const pdfBytes = Buffer.from('%PDF-1.4\nsynthetic document for the sync harness\n%%EOF', 'utf8');
  const noteBytes = Buffer.from('synthetic note for the sync harness', 'utf8');
  let binaryHits = 0;
  const docServer = createServer((req, res) => {
    const origin = fakeOrigin((docServer.address() as AddressInfo).port);
    const url = new URL(req.url ?? '', origin);
    if (url.pathname === '/DocumentReference') {
      res.writeHead(200, { 'content-type': 'application/fhir+json' });
      res.end(JSON.stringify({ resourceType: 'Bundle', type: 'searchset', entry: [
        { resource: { resourceType: 'DocumentReference', id: 'dr-pdf', status: 'current', content: [{ attachment: { contentType: 'application/pdf', url: `${origin}/Binary/doc-pdf`, hash: sha1Base64(pdfBytes) } }] } },
        { resource: { resourceType: 'DocumentReference', id: 'dr-note', status: 'current', content: [{ attachment: { contentType: 'text/plain', url: 'Binary/doc-note' } }] } },
        { resource: { resourceType: 'DocumentReference', id: 'dr-denied', status: 'current', content: [{ attachment: { contentType: 'application/pdf', url: 'Binary/doc-denied' } }] } },
      ] }));
      return;
    }
    binaryHits++;
    if (url.pathname === '/Binary/doc-pdf' && req.headers.authorization === 'Bearer doc-token') { res.writeHead(200, { 'content-type': 'application/pdf' }); res.end(pdfBytes); return; }
    if (url.pathname === '/Binary/doc-note' && req.headers.authorization === 'Bearer doc-token') {
      res.writeHead(200, { 'content-type': 'application/fhir+json' });
      res.end(JSON.stringify({ resourceType: 'Binary', id: 'doc-note', contentType: 'text/plain', data: noteBytes.toString('base64') }));
      return;
    }
    res.writeHead(403, { 'content-type': 'application/fhir+json' });
    res.end(JSON.stringify({ resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'forbidden', diagnostics: 'insufficient_scope' }] }));
  });
  const docBase = await listen(docServer);
  const docSource = { id: 7, fhirBaseUrl: docBase, patient: 'p1' } as unknown as ConnectedSource;
  const docClient = new SmartSourceClientProvider({ transport });
  const docWriter = writerFor('source-7');
  await docClient.fetchPages(docSource, 'DocumentReference', 'doc-token', docWriter, 5);
  const heldDocRefs = (await records.list(repo.userId ?? '', { resourceType: 'DocumentReference', sourceId: 'source-7' })).map((r) => r.resource);
  const refs = new Map<string, AttachmentRef>();
  for (const r of heldDocRefs) for (const ref of attachmentRefs(r, docBase).refs) refs.set(ref.binaryId, ref);
  check('the attachments are found on the stored DocumentReferences (absolute and relative urls)', refs.size === 3 && ATTACHMENT_OWNER_TYPES.includes('DocumentReference'), [...refs.keys()].join(', '));

  const statuses = new Map();
  const saved: string[] = [];
  const pass = () => fetchDocuments({
    refs: [...refs.values()], writer: docWriter, now: 1000, maxBytes: 1_000_000, maxDocuments: 50, statuses,
    saveStatus: async (st) => { statuses.set(st.binaryId, st); saved.push(`${st.binaryId}:${st.state}`); },
    fetchOne: (ref) => docClient.fetchDocument(docSource, 'doc-token', ref, 1_000_000),
  });
  const first1 = await pass();
  check('the documents are fetched and stored; the refused one is recorded, not fatal', first1.stored === 2 && first1.failed.unavailable === 1, JSON.stringify(first1));
  const pdfRow = await records.read(repo.userId ?? '', 'Binary', 'doc-pdf');
  check('a Binary the provider served as the native file is stored with its bytes, type and id', pdfRow?.sourceId === 'source-7' && (pdfRow.resource as { contentType?: string }).contentType === 'application/pdf'
    && Buffer.from((pdfRow.resource as { data?: string }).data ?? '', 'base64').equals(pdfBytes));
  const noteRow = await records.read(repo.userId ?? '', 'Binary', 'doc-note');
  check('a Binary the provider served as FHIR JSON is stored as it sent it', (noteRow?.resource as { contentType?: string } | undefined)?.contentType === 'text/plain');
  check('the refused document left nothing behind but its status', (await records.read(repo.userId ?? '', 'Binary', 'doc-denied')) === undefined && statuses.get('doc-denied')?.state === 'unavailable');

  const hitsBefore = binaryHits;
  const versionsBefore = (await records.history(repo.userId ?? '', 'Binary', 'doc-pdf')).versions;
  const second1 = await pass();
  check('a resync fetches nothing it already holds and writes nothing again', binaryHits === hitsBefore && second1.stored === 0 && second1.alreadyHeld === 2
    && (await records.history(repo.userId ?? '', 'Binary', 'doc-pdf')).versions === versionsBefore, `${binaryHits - hitsBefore} requests, ${second1.waiting} waiting`);
  check('and does not ask the refusing document again until it is due', second1.waiting === 1);
  docServer.close();

  repo.db.close();
  rmSync(dir, { recursive: true, force: true });

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
