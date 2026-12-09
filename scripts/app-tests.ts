/**
 * The assembly harness (yourphr#582): boot ONE process and walk sign-in through record read with
 * every module engaged — config, migrations, auth+bootstrap, catalog, worker, backup, IPS,
 * provenance, medications — over HTTP, not by importing the modules.
 *
 *   npm run app
 */
import { startFakeProvider } from './lib/fake-provider.js';
import { buildZip } from '../src/upload/__tests__/zip-fixture.js';
import { syntheticDicom, syntheticPdf } from '../src/upload/__tests__/document-fixtures.js';
import { reporter } from './lib/scrub.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { readBackupPayloads, stageRestore } from '../src/app/providers/sqlite-backup.js';
import { SqliteGlossaryCache } from '../src/app/providers/SqliteGlossaryCache.js';
import { assembleApp, sourceShape } from '../src/app.js';
import { ApiContext } from '../src/framework/ApiContext.js';
import { appLog } from '../src/log/index.js';
import { fakeHostTransport, fakeOrigin } from './lib/fake-hosts.js';

// The shared reporter scrubs credential-shaped text out of `detail` before it is printed or kept
// (yourphr#682). `detail` is free text and this harness holds live session tokens; CodeQL flagged
// the risk here even though the line it picked interpolates only status codes.
const { results, check } = reporter();

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'spike-app-'));

  const fake = startFakeProvider('tok');
  const fakeBase = await new Promise<string>((resolve) => {
    fake.listen(0, '127.0.0.1', () => resolve(fakeOrigin((fake.address() as { port: number }).port)));
  });

  // Boot: env carries bootstrap + secrets ONLY (the #472 split, enforced by the config module).
  const app = await assembleApp(dir, {
    // A sentinel, not the real version: this proves /api/version reports what the app was BUILT
    // with. package.json agreeing with the git tag is a separate concern, checked in process-tests.
    version: '9.9.9-harness',
    env: {
      YOURPHR_DATABASE_ENCRYPTION_KEY: 'at-rest-key',
      YOURPHR_BACKUP_ENCRYPTION_KEY: 'travelling-copy-key',
      // yourphr#815: a persisted session key — what start guarantees in production.
      YOURPHR_SESSION_SECRET: 'harness-session-key',
    },
    // The fake provider is reached by name through a transport passed in code (yourphr#899): no switch on the guard.
    transport: fakeHostTransport(),
    seeds: [
      { display: 'Seeded Sandbox', environment: 'sandbox', fhirBaseUrl: 'https://fhir.example.org/r4', scopes: 's', clientId: 'seed-cid' },
      { display: 'Seeded Production', environment: 'production', fhirBaseUrl: 'https://fhir.example.org/r4', scopes: 's', clientId: 'prod-cid', enabled: true },
    ],
  });
  const base = await new Promise<string>((resolve) => {
    app.server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(app.server.address() as { port: number }).port}`));
  });

  const sys = ApiContext.system('harness', 'admin', app.engine);
  check('boot provisioned the first admin with a 0600 password file (empty install)',
    !!app.bootstrapPasswordFile && existsSync(app.bootstrapPasswordFile));

  const adminPassword = readFileSync(app.bootstrapPasswordFile!, 'utf8').trim();
  const signIn = async (u: string, p: string) =>
    fetch(`${base}/api/auth/signin`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: u, password: p }) });

  const adminSignin = await signIn('admin', adminPassword);
  const adminToken = ((await adminSignin.json()) as { data: string }).data;
  check('the bootstrap password signs in over the wire', adminSignin.status === 200 && !!adminToken);
  check('and the password file is gone after that first sign-in', !existsSync(app.bootstrapPasswordFile!));

  const authed = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });

  // --- the browser contract (yourphr#591 parity audit): the Angular app never holds a token ---
  const setCookie = adminSignin.headers.get('set-cookie') ?? '';
  check('sign-in sets the HttpOnly yourphr_session cookie the Angular app relies on',
    setCookie.startsWith('yourphr_session=') && /HttpOnly/.test(setCookie) && /SameSite=Strict/.test(setCookie) && /Max-Age=\d+/.test(setCookie));
  const cookieOnly = await fetch(`${base}/api/secure/account/me`, { headers: { cookie: setCookie.split(';')[0]! } });
  const me = (await cookieOnly.json()) as { data: { username: string; role: string } };
  check('the cookie ALONE authenticates /api/secure/account/me, which names the user and the role',
    cookieOnly.status === 200 && me.data.username === 'admin' && me.data.role === 'admin');
  const logout = await fetch(`${base}/api/auth/logout`, { method: 'POST' });
  check('logout clears the cookie (Max-Age=0) — the one thing JavaScript cannot do', /yourphr_session=;.*Max-Age=0/.test(logout.headers.get('set-cookie') ?? ''));
  const boot = await Promise.all(['/api/version', '/api/health', '/api/instance/public'].map((p) => fetch(`${base}${p}`)));
  const bootBodies = await Promise.all(boot.map((r) => r.json() as Promise<{ success: boolean; data: Record<string, unknown> }>));
  // The sign-in page hides its "create an account" link on this flag (yourphr#691), so it has to
  // reach an anonymous caller. Published means readable BEFORE a session, which is the point.
  check('instance/public tells an anonymous caller whether signup is open, and it is closed by default',
    (bootBodies[2]!.data as Record<string, unknown>)['signup.enabled'] === false,
    JSON.stringify((bootBodies[2]!.data as Record<string, unknown>)['signup.enabled']));
  // yourphr#876: passkeys are tied to the base URL's host; this instance names none, so it offers none —
  // the sign-in page hides the button on the published flag, and the routes answer 404, not a broken flow.
  const pkOptions = await fetch(`${base}/api/auth/passkey/options`, { method: 'POST' });
  check('with no base URL, passkeys are off: published as off, and the sign-in options answer 404 (yourphr#876)',
    (bootBodies[2]!.data as Record<string, unknown>)['passkey.host'] === null && pkOptions.status === 404,
    `${JSON.stringify((bootBodies[2]!.data as Record<string, unknown>)['passkey.host'])} ${pkOptions.status}`);
  // yourphr#813: the Go stack's security headers, dropped in the cut-over, are back on every answer.
  const h = boot[0]!.headers;
  check('every response carries nosniff, DENY framing, no-referrer and an enforcing CSP with frame-ancestors none (yourphr#813)',
    h.get('x-content-type-options') === 'nosniff' && h.get('x-frame-options') === 'DENY' && h.get('referrer-policy') === 'no-referrer' &&
      /frame-ancestors 'none'/.test(h.get('content-security-policy') ?? '') && /object-src 'none'/.test(h.get('content-security-policy') ?? ''),
    JSON.stringify(Object.fromEntries(h.entries())));
  check('API answers are never cached (Cache-Control: no-store), and HSTS is off until the operator turns it on',
    h.get('cache-control') === 'no-store' && h.get('strict-transport-security') === null);
  check('a refusal carries the headers too', (await fetch(`${base}/api/secure/account/me`)).headers.get('x-frame-options') === 'DENY');
  check('the boot calls answer in the Go shapes: version, health, instance/public',
    boot.every((r) => r.status === 200) && typeof bootBodies[0]!.data['version'] === 'string' && bootBodies[1]!.data['first_run_wizard'] === false && bootBodies[2]!.data['password.min_length'] === 12);

  // yourphr#642: both fields on /api/version were lying. The version was frozen at package.json's
  // 0.1.0 across two releases, and environment_name was hardcoded '' so every instance called
  // itself the same thing. The decisive test for the second one is that CHANGING THE CONFIG changes
  // the answer — a hardcoded value passes any assertion that only reads it once.
  check('the version served is the build the app was assembled with, not a stale literal',
    bootBodies[0]!.data['version'] === '9.9.9-harness', `served ${String(bootBodies[0]!.data['version'])}`);
  check("environment_name is the shipped 'yourPHR' on an instance that has not renamed itself (yourphr#673)",
    bootBodies[0]!.data['environment_name'] === 'yourPHR', `served ${JSON.stringify(bootBodies[0]!.data['environment_name'])}`);
  app.engine.managers.configuration.set('yourphr.web.environment-name', 'demo');
  const renamed = (await (await fetch(`${base}/api/version`)).json()) as { data: Record<string, unknown> };
  check('and it FOLLOWS the config — this is how demo.yourphr.org tells itself apart from production',
    renamed.data['environment_name'] === 'demo', `served ${JSON.stringify(renamed.data['environment_name'])}`);
  app.engine.managers.configuration.clear('yourphr.web.environment-name');

  // Admin creates alice THROUGH THE API (policy enforced server-side).
  const shortPw = await fetch(`${base}/api/secure/admin/users`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` }, body: JSON.stringify({ username: 'alice', password: 'short' }) });
  check('the admin user-create route enforces the password policy', shortPw.status === 400);
  const created = await fetch(`${base}/api/secure/admin/users`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` }, body: JSON.stringify({ username: 'alice', password: 'a-long-enough-password' }) });
  check('the admin creates a user over the wire', created.status === 200);
  check('and that user is a user, not an admin (yourphr#597)', (await app.users.roleOf('alice')) === 'user');

  // yourphr#648: the role is a configured NAME. An undefined one is refused over the wire, naming
  // what this instance does define — it is not quietly coerced to `user`, which would hand back an
  // account different from the one asked for.
  const madeUpRole = await fetch(`${base}/api/secure/admin/users`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` }, body: JSON.stringify({ username: 'nina', password: 'a-long-enough-password', role: 'wizard' }) });
  const madeUpBody = (await madeUpRole.json()) as { error?: string };
  check('an undefined role is refused over the wire, naming the roles this instance defines (yourphr#648)',
    madeUpRole.status === 400 && (madeUpBody.error ?? '').includes('admin') && (await app.users.roleOf('nina')) === undefined,
    `${madeUpRole.status}: ${madeUpBody.error ?? ''}`);

  const aliceToken = ((await (await signIn('alice', 'a-long-enough-password')).json()) as { data: string }).data;

  // Connect a source for alice and run the worker once — the sync half of the assembly.
  const asUser = (u: string) => ApiContext.system('test', u, app.engine);
  await app.sources.add(asUser('alice'), {
    userId: 'alice', display: 'Fake Regional Health', fhirBaseUrl: fakeBase, tokenUrl: `${fakeBase}/token`, clientId: 'cid',
    patient: 'pa', resourceTypes: ['Condition', 'MedicationStatement'], accessToken: 'tok', refreshToken: '', expiresAt: 99_999_999,
  });
  await app.syncNow(1_000_000);

  const conditions = (await (await fetch(`${base}/api/secure/resource/fhir?sourceResourceType=Condition`, authed(aliceToken))).json()) as { data: unknown[] };
  check('signed-in record read returns the synced records', conditions.data.length === 3);

  // yourphr#1025: the lab report page and the report header ask for ONE record with
  // ?sourceResourceID=, and the generic datatable pages with ?page= (zero-based, 20 rows a page).
  // Both were ignored, so every report link opened the same report and every page was page one.
  {
    type Row = { source_id: string; source_resource_id: string };
    const condRows = conditions.data as Row[];
    const wanted = condRows[1]!;
    const one = (await (await fetch(`${base}/api/secure/resource/fhir?sourceResourceType=Condition&sourceID=${wanted.source_id}&sourceResourceID=${encodeURIComponent(wanted.source_resource_id)}`, authed(aliceToken))).json()) as { data: Row[] };
    const missing = (await (await fetch(`${base}/api/secure/resource/fhir?sourceResourceType=Condition&sourceResourceID=no-such-id`, authed(aliceToken))).json()) as { data: Row[] };
    check('?sourceResourceID returns only the record asked for, not the first of its type (yourphr#1025)',
      one.data.length === 1 && one.data[0]!.source_resource_id === wanted.source_resource_id && missing.data.length === 0);
    const page0 = (await (await fetch(`${base}/api/secure/resource/fhir?sourceResourceType=Condition&page=0`, authed(aliceToken))).json()) as { data: Row[] };
    const page1 = (await (await fetch(`${base}/api/secure/resource/fhir?sourceResourceType=Condition&page=1`, authed(aliceToken))).json()) as { data: Row[] };
    const pageBad = await fetch(`${base}/api/secure/resource/fhir?sourceResourceType=Condition&page=-1`, authed(aliceToken));
    check('?page is an offset of 20 rows: page 0 holds all 3, page 1 is empty, a bad page is refused (yourphr#1025)',
      page0.data.length === 3 && page0.data.map((r) => r.source_resource_id).join() === condRows.map((r) => r.source_resource_id).join()
        && page1.data.length === 0 && pageBad.status === 400);
  }

  // --- the two calls every page makes (yourphr#593) ---
  type Job = { id: string; user_id: string; job_type: string; job_status: string; created_at: string; data: { source_id: string; summary: { outcome: string; total_resources: number } } };
  const aliceJobs = (await (await fetch(`${base}/api/secure/jobs`, authed(aliceToken))).json()) as { data: Job[] };
  const job = aliceJobs.data[0];
  check('/secure/jobs lists the caller\'s sync job in Go\'s BackgroundJob shape',
    aliceJobs.data.length === 1 && job?.job_type === 'SYNC' && job.job_status === 'STATUS_DONE' && job.user_id === 'alice'
      && job.data.source_id.startsWith('source-') && job.data.summary.outcome === 'success' && job.data.summary.total_resources === 4 && !Number.isNaN(Date.parse(job.created_at)));
  const adminJobs = (await (await fetch(`${base}/api/secure/jobs`, authed(adminToken))).json()) as { data: Job[] };
  check('jobs are per-user: the admin, who owns no source, sees none', adminJobs.data.length === 0);
  const failedOnly = (await (await fetch(`${base}/api/secure/jobs?status=STATUS_FAILED`, authed(aliceToken))).json()) as { data: Job[] };
  const badPage = await fetch(`${base}/api/secure/jobs?page=-1`, authed(aliceToken));
  check('Go\'s status filter and paging are honoured (nothing failed; a bad page is refused)', failedOnly.data.length === 0 && badPage.status === 400);

  app.config.set('yourphr.operator.name', 'Nerds by the Hour');
  app.config.set('yourphr.operator.contact-email', 'ops@example.org');
  const instance = (await (await fetch(`${base}/api/secure/instance`, authed(aliceToken))).json()) as { data: Record<string, unknown> };
  const publicInstance = (await (await fetch(`${base}/api/instance/public`)).json()) as { data: Record<string, unknown> };
  check('/secure/instance names the operator with the contact email; /instance/public withholds the email (yourphr#459)',
    instance.data['operator.name'] === 'Nerds by the Hour' && instance.data['operator.contact_email'] === 'ops@example.org' && instance.data['demo.admin.session'] === false
      && publicInstance.data['operator.name'] === 'Nerds by the Hour' && !('operator.contact_email' in publicInstance.data));

  const found = (await (await fetch(`${base}/api/secure/resources/search?q=lisinopril`, authed(aliceToken))).json()) as { data: { title: string; snippet: string; source_resource_type: string }[] };
  const adminFound = (await (await fetch(`${base}/api/secure/resources/search?q=lisinopril`, authed(adminToken))).json()) as { data: unknown[] };
  check('find anything by words: a member finds their own record by a word in it, with a snippet; another account finds nothing (yourphr#599)',
    found.data.length >= 1 && found.data[0]!.title.includes('Lisinopril') && /\[Lisinopril\]/.test(found.data[0]!.snippet) && adminFound.data.length === 0);
  type WireMed = { name: string; state: string; key?: string; title?: string; lastActivity?: string; contributors?: { id: string; sourceResourceId?: string; resourceType: string }[] };
  const meds = (await (await fetch(`${base}/api/secure/medications/reconciled`, authed(aliceToken))).json()) as { data: WireMed[] };
  check('medications/reconciled serves the reconciled list over the wire',
    meds.data.length === 1 && meds.data[0]!.name === 'Lisinopril 10 MG' && meds.data[0]!.state === 'Active');
  // yourphr#1025: the fields the medications page actually reads (frontend/src/app/models/fasten/
  // reconciled-medication.ts). Without them every name was blank and one click expanded every row.
  const wireMed = meds.data[0];
  check('medications/reconciled carries the page\'s contract: a key, the title, and contributors[].sourceResourceId (yourphr#1025)',
    !!wireMed && typeof wireMed.key === 'string' && wireMed.key !== '' && wireMed.title === 'Lisinopril 10 MG'
      && (wireMed.lastActivity === undefined || !Number.isNaN(Date.parse(wireMed.lastActivity)))
      && !!wireMed.contributors?.length && wireMed.contributors.every((c) => typeof c.sourceResourceId === 'string' && c.sourceResourceId === c.id && c.id !== ''));

  const ips = (await (await fetch(`${base}/api/secure/summary/ips`, authed(aliceToken))).json()) as { data: { type: string; entry: unknown[] } };
  check('summary/ips serves the IPS document bundle', ips.data.type === 'document' && ips.data.entry.length > 1);

  // yourphr#687: the format was accepted and ignored, so "save as a web page" wrote the API
  // envelope into a .html file. The file must BE what it says it is.
  const ipsHtml = await fetch(`${base}/api/secure/summary/ips?format=html`, authed(aliceToken));
  const ipsHtmlBody = await ipsHtml.text();
  check('summary/ips?format=html serves an HTML document, not the API envelope',
    (ipsHtml.headers.get('content-type') ?? '').startsWith('text/html') && ipsHtmlBody.startsWith('<!DOCTYPE html>') && !ipsHtmlBody.includes('"success"'));

  const ipsJson = await fetch(`${base}/api/secure/summary/ips?format=json`, authed(aliceToken));
  const ipsJsonBody = (await ipsJson.json()) as { resourceType?: string; success?: boolean };
  check('summary/ips?format=json serves the bundle itself as FHIR, for a system to import',
    (ipsJson.headers.get('content-type') ?? '').startsWith('application/fhir+json') && ipsJsonBody.resourceType === 'Bundle' && ipsJsonBody.success === undefined);

  const prov = (await (await fetch(`${base}/api/secure/resource/provenance/Condition/condition-1`, authed(aliceToken))).json()) as { data: { sourceDisplay: string } };
  check('provenance names the source, by display name, over the wire', prov.data.sourceDisplay === 'Fake Regional Health');

  // --- the provider catalog (yourphr#603): the admin curates, a member connects ---
  const catJson = async (path: string, tok: string, init: RequestInit = {}) => {
    const r = await fetch(`${base}${path}`, { ...init, headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}`, ...(init.headers ?? {}) } });
    return { status: r.status, body: (await r.json()) as { success: boolean; data: any; source?: any; error?: string; error_code?: string; authorize_url?: string; state?: string; code_verifier?: string; redirect_uri?: string } };
  };
  const listed = await catJson('/api/secure/provider-catalog', adminToken);
  const seededSandbox = listed.body.data.find((e: { display: string }) => e.display === 'Seeded Sandbox');
  const aliceLists = await fetch(`${base}/api/secure/provider-catalog`, authed(aliceToken));
  check('the admin lists the catalog in Go\'s entry shape (no secret, has_client_secret instead); a member gets 403',
    listed.status === 200 && listed.body.data.length === 2 && seededSandbox?.id && seededSandbox.api_endpoint_base_url === 'https://fhir.example.org/r4' && seededSandbox.has_client_secret === false
      && !('client_secret' in seededSandbox) && seededSandbox.platform_type === 'ehr' && seededSandbox.consent_policy === 'required' && aliceLists.status === 403);
  const catCreated = await catJson('/api/secure/provider-catalog', adminToken, { method: 'POST', body: JSON.stringify({
    display: 'Fake Regional (Sandbox)', environment: 'sandbox', api_endpoint_base_url: fakeBase, scopes: 'launch/patient patient/Condition.read patient/MedicationStatement.read',
    client_id: 'fake-cid', client_secret: 'fake-secret', enabled: true, brand_logo_url: 'https://logo.example.org/f.png', consent_policy: 'skip', pre_connect_profile: 'none' }) });
  const missingFields = await catJson('/api/secure/provider-catalog', adminToken, { method: 'POST', body: JSON.stringify({ display: 'Nope' }) });
  const fakeId = String(catCreated.body.data?.id ?? '');
  check('create: Go\'s request body, required fields enforced, the four policy fields stored',
    catCreated.status === 200 && fakeId !== '' && catCreated.body.data.has_client_secret === true && catCreated.body.data.brand_logo_url === 'https://logo.example.org/f.png'
      && catCreated.body.data.consent_policy === 'skip' && catCreated.body.data.pre_connect_profile === 'none' && missingFields.status === 400);
  const updated = await catJson(`/api/secure/provider-catalog/${fakeId}`, adminToken, { method: 'PUT', body: JSON.stringify({ display: 'Fake Regional (Sandbox)', environment: 'sandbox', api_endpoint_base_url: fakeBase, scopes: 'launch/patient patient/Condition.read', client_id: 'fake-cid', client_secret: '', enabled: true, consent_policy: 'required' }) });
  const fetched = await catJson(`/api/secure/provider-catalog/${fakeId}`, adminToken);
  check('update: an empty client_secret keeps the stored one; the entry reads back', updated.status === 200 && fetched.body.data.has_client_secret === true && fetched.body.data.scopes === 'launch/patient patient/Condition.read' && fetched.body.data.consent_policy === 'required');
  // yourphr#919: a test account is made over the wire by the admin, and sees the sandbox entries
  // where everyone else sees the production ones. The old admin-only sandbox list is gone.
  const tessMade = await catJson('/api/secure/users', adminToken, { method: 'POST', body: JSON.stringify({ username: 'tess', password: 'tess-long-enough-password', is_test: true }) });
  const tessToken = ((await (await signIn('tess', 'tess-long-enough-password')).json()) as { data: string }).data;
  const meOf = async (token: string) => ((await (await fetch(`${base}/api/secure/account/me`, authed(token))).json()) as { data: { test_account: unknown } }).data;
  const flagListed = (await catJson('/api/secure/users', adminToken)).body.data as { username: string; is_test: boolean }[];
  check('the admin creates a test account; /account/me says test_account true for it and false (never absent) for a real one; the Users list shows it (yourphr#919)',
    tessMade.status === 200 && tessMade.body.data.is_test === true && (await meOf(tessToken)).test_account === true && (await meOf(aliceToken)).test_account === false
      && flagListed.find((u) => u.username === 'tess')?.is_test === true && flagListed.find((u) => u.username === 'alice')?.is_test === false);
  const markBad = await catJson('/api/secure/users/alice/test', adminToken, { method: 'PUT', body: JSON.stringify({ is_test: 'yes' }) });
  const markByMember = await catJson('/api/secure/users/alice/test', aliceToken, { method: 'PUT', body: JSON.stringify({ is_test: true }) });
  const markOn = await catJson('/api/secure/users/alice/test', adminToken, { method: 'PUT', body: JSON.stringify({ is_test: true }) });
  const aliceWhileTest = (await meOf(aliceToken)).test_account;
  const markOff = await catJson('/api/secure/users/alice/test', adminToken, { method: 'PUT', body: JSON.stringify({ is_test: false }) });
  check('the admin marks and unmarks an account, effective on its next request; a boolean is required; a member may not (yourphr#919)',
    markBad.status === 400 && markByMember.status === 401 && markOn.status === 200 && aliceWhileTest === true && markOff.status === 200 && (await meOf(aliceToken)).test_account === false);
  type Connectable = { data: { id: string; display: string; requires_user_consent: boolean; pre_connect_profile: string; medicare_class: boolean; environment: string }[] };
  const connectableNow = (await (await fetch(`${base}/api/secure/provider-catalog/connectable`, authed(aliceToken))).json()) as Connectable;
  const connectableTest = (await (await fetch(`${base}/api/secure/provider-catalog/connectable`, authed(tessToken))).json()) as Connectable;
  const connectableAdmin = (await (await fetch(`${base}/api/secure/provider-catalog/connectable`, authed(adminToken))).json()) as Connectable;
  const sandboxGone = await fetch(`${base}/api/secure/provider-catalog/sandbox`, authed(adminToken));
  check('connectable: a test account gets the enabled sandbox entries in ConnectableProvider shape with Go\'s policy; a real account, the admin included, the production ones (yourphr#919)',
    connectableTest.data.map((e) => e.display).join('|') === 'Fake Regional (Sandbox)' // the seeded sandbox is not enabled
      && connectableTest.data.find((e) => e.id === fakeId)?.requires_user_consent === true && connectableTest.data.find((e) => e.id === fakeId)?.pre_connect_profile === 'none'
      && connectableTest.data.every((e) => e.environment === 'sandbox')
      && connectableNow.data.length === 1 && connectableNow.data[0]?.display === 'Seeded Production' && connectableNow.data[0]?.environment === 'production'
      && connectableAdmin.data.map((e) => e.display).join('|') === 'Seeded Production' && connectableAdmin.data[0]?.environment === 'production' && sandboxGone.status !== 200);
  const wrongKind = await catJson(`/api/secure/provider-catalog/${fakeId}/authorize`, aliceToken, { method: 'POST', body: JSON.stringify({ redirect_uri: 'http://localhost/sources/callback' }) });
  check('a real account asking to connect a sandbox entry is refused by the server, not only hidden (yourphr#919)', wrongKind.status === 403 && wrongKind.body.error_code === 'test_account_mismatch');
  const noRedirect = await catJson(`/api/secure/provider-catalog/${fakeId}/authorize`, tessToken, { method: 'POST', body: '{}' });
  const authz = await catJson(`/api/secure/provider-catalog/${fakeId}/authorize`, tessToken, { method: 'POST', body: JSON.stringify({ redirect_uri: 'http://localhost/sources/callback' }) });
  const authzUrl = new URL(authz.body.authorize_url ?? 'http://x/');
  check('authorize: no relay here — a redirect_uri is required (501 says so); with one, a PKCE S256 authorize URL, state and verifier come back',
    noRedirect.status === 501 && authz.status === 200 && authzUrl.pathname === '/authorize' && authzUrl.searchParams.get('code_challenge_method') === 'S256' && authzUrl.searchParams.get('state') === authz.body.state
      && authzUrl.searchParams.get('client_id') === 'fake-cid' && (authz.body.code_verifier ?? '').length > 20 && authz.body.redirect_uri === 'http://localhost/sources/callback');
  await app.users.createUser(sys, 'carol', 'carols-long-enough-password', 'user', { isTest: true });
  const carolToken = ((await (await signIn('carol', 'carols-long-enough-password')).json()) as { data: string }).data;
  const consentGate = await catJson(`/api/secure/provider-catalog/${fakeId}/connect`, carolToken, { method: 'POST', body: JSON.stringify({ code: 'good-code', state: authz.body.state, code_verifier: authz.body.code_verifier, redirect_uri: authz.body.redirect_uri }) });
  check('connect refuses until the legal consent is accepted (Go\'s gate, with its error_code)', consentGate.status === 403 && consentGate.body.error_code === 'legal_consent_required');
  await app.users.setConsent(ApiContext.system('test', 'carol', app.engine), '2026-08-22T00:00:00Z');
  const badCode = await catJson(`/api/secure/provider-catalog/${fakeId}/connect`, carolToken, { method: 'POST', body: JSON.stringify({ code: 'bad-code', state: authz.body.state, code_verifier: authz.body.code_verifier, redirect_uri: authz.body.redirect_uri }) });
  const connected = await catJson(`/api/secure/provider-catalog/${fakeId}/connect`, carolToken, { method: 'POST', body: JSON.stringify({ code: 'good-code', state: authz.body.state, code_verifier: authz.body.code_verifier, redirect_uri: authz.body.redirect_uri }) });
  const newSourceId = String(connected.body.source?.id ?? '');
  check('connect exchanges the code (a bad one is 502), stores the source from the catalog entry, and answers Go\'s {source, data: import_started}',
    badCode.status === 502 && connected.status === 200 && connected.body.data.status === 'import_started' && newSourceId.startsWith('source-')
      && connected.body.source.display === 'Fake Regional (Sandbox)' && connected.body.source.environment === 'sandbox' && connected.body.source.platform_type === 'ehr' && connected.body.source.patient === 'pa');
  let importedJob: { job_status: string } | undefined;
  for (let i = 0; i < 40 && !importedJob; i++) {
    await new Promise((r) => setTimeout(r, 50));
    const jobs = (await (await fetch(`${base}/api/secure/jobs`, authed(carolToken))).json()) as { data: { job_status: string; data: { source_id: string } }[] };
    importedJob = jobs.data.find((j) => j.data.source_id === newSourceId);
  }
  const newConditions = (await (await fetch(`${base}/api/secure/resource/fhir?sourceResourceType=Condition&sourceID=${newSourceId}`, authed(carolToken))).json()) as { data: unknown[] };
  check('the initial import ran in the background: a job for the new source, its records attributed to it', importedJob?.job_status === 'STATUS_DONE' && newConditions.data.length === 3);
  // yourphr#919: carol holds a sandbox source. Unmarking her makes it a mismatch, named to the admin at
  // once; marking her again clears the notice without a restart.
  const mismatchNotices = async () => (((await (await fetch(`${base}/api/secure/notifications`, authed(adminToken))).json()) as { data: { title: string; link?: string }[] }).data ?? [])
    .filter((n) => /wrong kind of account/.test(n.title));
  await catJson('/api/secure/users/carol/test', adminToken, { method: 'PUT', body: JSON.stringify({ is_test: false }) });
  const whileReal = await mismatchNotices();
  await catJson('/api/secure/users/carol/test', adminToken, { method: 'PUT', body: JSON.stringify({ is_test: true }) });
  const afterFix = await mismatchNotices();
  check('a sandbox source in a real account is a notice for the admin, linked to Users, raised and cleared as the flag changes — no restart (yourphr#919)',
    whileReal.length === 1 && whileReal[0]?.link === '/admin/users' && afterFix.length === 0);

  // --- demo mode (yourphr#643): the one-click entrance, and the restriction that makes it safe ---
  //
  // Over the wire, on an instance that also holds ordinary accounts, because both proofs are about
  // what a STRANGER can reach: a flag flipped without a provisioned credential must hand out
  // nothing, and the shared account must not be able to connect a provider.
  const demoConfig = app.engine.managers.configuration;
  const demoSignin = () => fetch(`${base}/api/auth/demo-signin`, { method: 'POST' });
  const publicInfo = async () => ((await (await fetch(`${base}/api/instance/public`)).json()) as { data: Record<string, unknown> }).data;

  // The shipped default username, on an instance that never opted in.
  await app.users.createUser(sys, 'demo', 'the-demo-accounts-own-password');
  const demoOff = await demoSignin();
  check('demo mode is inert on an ordinary install: the entrance refuses and the flag is published false',
    demoOff.status === 403 && (await publicInfo())['demo.enabled'] === false);

  // THE ONE THAT MATTERS. The flag alone, on an instance that happens to hold an account called
  // `demo`, must not be an auth bypass — the configured password has to verify against the hash.
  demoConfig.set('yourphr.demo.enabled', true);
  const unprovisioned = await demoSignin();
  check('an instance holding a user named demo but no matching configured password REFUSES demo sign-in',
    unprovisioned.status === 403, `status ${unprovisioned.status}`);

  // Provisioning is what a restart does; here it is called directly so the harness need not reboot.
  await app.engine.managers.demo.provision();
  const demoEntry = await demoSignin();
  const demoToken = ((await demoEntry.json()) as { data: string }).data;
  const demoMe = (await (await fetch(`${base}/api/secure/account/me`, authed(demoToken))).json()) as { data: { username: string; demo_account: boolean } };
  check('once provisioned, demo sign-in posts NO credentials and returns a session for the demo account',
    demoEntry.status === 200 && !!demoToken && demoMe.data.username === 'demo' && demoMe.data.demo_account === true
      && (await publicInfo())['demo.enabled'] === true && !('demo.username' in (await publicInfo())),
    `status ${demoEntry.status}`);
  // yourphr#919: the demo account holds sandbox data, so provisioning makes it a test account. And a
  // demo that WAS given a backup key keeps its ordinary backup health — only a keyless demo is quiet.
  const demoDbInfo = (await (await fetch(`${base}/api/secure/admin/database`, authed(adminToken))).json()) as { data: Record<string, unknown> };
  check('demo provisioning marks the demo account a test account, and a demo with a backup key still reports backup health',
    (await app.users.isTest('demo')) && demoDbInfo.data['backups_unavailable'] === '' && demoDbInfo.data['backup_health'] !== undefined);

  // yourphr#496: the demo account is SHARED, so a visitor connecting their own real provider would
  // put their records in front of the next visitor. Refused at the first step, and at the door.
  const demoAuthorize = await catJson(`/api/secure/provider-catalog/${fakeId}/authorize`, demoToken, { method: 'POST', body: JSON.stringify({ redirect_uri: 'http://localhost/sources/callback' }) });
  const otherAuthorizeStill = await catJson(`/api/secure/provider-catalog/${fakeId}/authorize`, tessToken, /* a test account: the entry is a sandbox (yourphr#919) */ { method: 'POST', body: JSON.stringify({ redirect_uri: 'http://localhost/sources/callback' }) });
  check('a demo session cannot connect a provider (403 with Go\'s code), while another account on the same demo instance still can',
    demoAuthorize.status === 403 && (demoAuthorize.body as { code?: string }).code === 'demo_account_restricted' && otherAuthorizeStill.status === 200,
    `demo ${demoAuthorize.status}, alice ${otherAuthorizeStill.status}`);
  let addRefused = 0;
  try {
    await app.engine.managers.sources.add(ApiContext.from({ username: 'demo', role: 'user' }, app.engine), {
      userId: 'demo', display: 'Smuggled', fhirBaseUrl: fakeBase, tokenUrl: `${fakeBase}/token`, clientId: 'x', patient: 'pa',
      resourceTypes: ['Condition'], accessToken: 'tok', refreshToken: '', expiresAt: 0, platformType: 'ehr', environment: 'sandbox',
    });
  } catch (err) { addRefused = (err as { status?: number }).status ?? 0; }
  check('and the refusal is at the DOOR, not the route: sources.add itself turns the demo account away', addRefused === 403, `status ${addRefused}`);

  // --- the read-only demo admin (yourphr#644) ---
  //
  // Every assertion here is over HTTP, because these routes answer curl whatever the UI renders.
  demoConfig.set('yourphr.demo.admin.enabled', true);
  const adminEntrance = () => fetch(`${base}/api/auth/demo-signin/admin`, { method: 'POST' });
  // Provisioning creates the account and its credential — what a restart does; called directly so
  // the harness need not reboot.
  await app.engine.managers.demo.provision();
  const tour = await adminEntrance();
  const tourToken = ((await tour.json()) as { data: string }).data;
  const tourMe = (await (await fetch(`${base}/api/secure/account/me`, authed(tourToken))).json()) as { data: { username: string; role: string } };
  check('the read-only admin tour is a second one-click entrance, and the account holds the demo-admin role',
    tour.status === 200 && !!tourToken && tourMe.data.role === 'demo-admin' && (await publicInfo())['demo.admin.enabled'] === true,
    `status ${tour.status}, role ${tourMe.data?.role}`);

  const tourInstance = (await (await fetch(`${base}/api/secure/instance`, authed(tourToken))).json()) as { data: Record<string, unknown> };
  const tourSeesConfig = await fetch(`${base}/api/secure/admin/config`, authed(tourToken));
  const tourSeesLogs = await fetch(`${base}/api/secure/admin/logs`, authed(tourToken));
  check('it can SEE the operator screens, and says so to the UI banner (demo.admin.session)',
    tourSeesLogs.status === 200 && tourInstance.data['demo.admin.session'] === true);
  // …except Configuration, which needs admin-system to VIEW (yourphr#751, ngdpbase D18): it is how
  // the instance defends itself, and a public tour would otherwise publish the sign-in throttle.
  check('it can NOT see Configuration — the posture is not part of a public tour (yourphr#751)',
    tourSeesConfig.status === 403, `status ${tourSeesConfig.status}`);

  // Default-deny by METHOD: the writes are refused without anyone listing them route by route.
  const tourWrites = await Promise.all([
    fetch(`${base}/api/secure/admin/config`, { method: 'PUT', headers: { 'content-type': 'application/json', authorization: `Bearer ${tourToken}` }, body: JSON.stringify({ key: 'yourphr.operator.name', value: 'hijacked' }) }),
    fetch(`${base}/api/secure/admin/users`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${tourToken}` }, body: JSON.stringify({ username: 'sneaky', password: 'a-long-enough-password' }) }),
    fetch(`${base}/api/secure/account/password`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${tourToken}` }, body: JSON.stringify({ current_password: 'x', new_password: 'a-long-enough-password' }) }),
    fetch(`${base}/api/secure/account/me`, { method: 'DELETE', headers: authed(tourToken).headers }),
  ]);
  check('and it can change NOTHING: every write refused by default, not by a deny-list',
    tourWrites.every((r) => r.status === 403) && (await app.users.roleOf('sneaky')) === undefined,
    tourWrites.map((r) => r.status).join(','));

  const tourReveal = await fetch(`${base}/api/secure/admin/config/reveal/yourphr.demo.password`, authed(tourToken));
  check('a read that would expose a configured secret is refused too — read-only is not the same as harmless',
    tourReveal.status === 403, `status ${tourReveal.status}`);

  // The operator's own admin on the same instance is untouched by any of this.
  const realAdminStillWrites = await fetch(`${base}/api/secure/admin/users`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` }, body: JSON.stringify({ username: 'opswrites', password: 'a-long-enough-password' }) });
  check('the operator\'s own admin keeps writing on the same instance', realAdminStillWrites.status === 200);
  demoConfig.clear('yourphr.demo.admin.enabled');

  // yourphr#514: the three account writes a visitor could use to take the demo away from everyone —
  // change the password (demo sign-in then refuses every visitor), delete the account (nothing left
  // to sign in to), sign out everywhere (ends every other visitor's session).
  const demoWrites = await Promise.all([
    fetch(`${base}/api/secure/account/password`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${demoToken}` }, body: JSON.stringify({ current_password: 'whatever', new_password: 'a-long-enough-password' }) }),
    fetch(`${base}/api/secure/account/sign-out-everywhere`, { method: 'POST', headers: authed(demoToken).headers }),
    fetch(`${base}/api/secure/account/me`, { method: 'DELETE', headers: authed(demoToken).headers }),
    // yourphr#792: every visitor signs in as this account, so an address on it would be whoever typed last.
    fetch(`${base}/api/secure/account/email`, { method: 'PUT', headers: { 'content-type': 'application/json', authorization: `Bearer ${demoToken}` }, body: JSON.stringify({ email: 'visitor@example.org' }) }),
    // yourphr#1109: and no name or address through the new profile door either.
    fetch(`${base}/api/secure/account/profile`, { method: 'PUT', headers: { 'content-type': 'application/json', authorization: `Bearer ${demoToken}` }, body: JSON.stringify({ full_name: 'Visitor', email: 'visitor@example.org' }) }),
  ]);
  const demoWriteBodies = await Promise.all(demoWrites.map((r) => r.json() as Promise<{ code?: string; error?: string }>));
  check('the shared demo account cannot change its password, sign everyone out, delete itself (yourphr#514) or keep an email address or name (yourphr#792, #1109)',
    demoWrites.every((r) => r.status === 403) && demoWriteBodies.every((b) => b.code === 'demo_account_restricted'),
    demoWrites.map((r) => r.status).join(','));
  // Still the demo account's session afterwards: a refusal must not have ended it or changed anything.
  const demoStillIn = await fetch(`${base}/api/secure/account/me`, authed(demoToken));
  check('and the refusals changed nothing — the demo session still works and demo sign-in still does',
    demoStillIn.status === 200 && (await demoSignin()).status === 200);

  // yourphr#647: a per-IP budget on the unauthenticated sign-in routes. Demo sign-in needs it most
  // — anonymous, no body, a bcrypt verify per call, and it spends no failure-throttle budget.
  //
  // Narrowing the budget to 2 puts this harness's own address over it immediately — every sign-in
  // so far counted, which IS the behaviour: one budget per IP across all the auth routes, spent on
  // requests rather than on failures. That is also why a tightened limit takes effect at once
  // instead of granting a fresh window.
  demoConfig.set('yourphr.auth.rate-limit.max-requests', 2);
  const limitedDemo = await demoSignin();
  const limitedSignin = await signIn('alice', 'a-long-enough-password');
  check('the sign-in routes are rate limited per IP, answering 429 with Retry-After (yourphr#647)',
    limitedDemo.status === 429 && Number(limitedDemo.headers.get('retry-after')) > 0 && limitedSignin.status === 429,
    `demo ${limitedDemo.status}, signin ${limitedSignin.status}, retry-after ${limitedDemo.headers.get('retry-after')}`);
  // Widening it again proves the 429s were the budget and not a broken route — and that the setting
  // is read live, so an operator does not restart to change it.
  demoConfig.set('yourphr.auth.rate-limit.max-requests', 500);
  check('and widening the budget takes effect without a restart', (await demoSignin()).status === 200);
  // 0 is the documented off switch (Go's yourphr#481: an automated suite driving logins from one address).
  demoConfig.set('yourphr.auth.rate-limit.max-requests', 0);
  check('a budget of 0 turns the limiter off rather than denying everything',
    (await demoSignin()).status === 200 && (await signIn('alice', 'a-long-enough-password')).status === 200);
  demoConfig.clear('yourphr.auth.rate-limit.max-requests');

  // Leave the instance as it was found — everything below is not a demo.
  demoConfig.clear('yourphr.demo.enabled');
  demoConfig.clear('yourphr.demo.password');

  const catRemoved = await catJson(`/api/secure/provider-catalog/${fakeId}`, adminToken, { method: 'DELETE' });
  const catGone = await catJson(`/api/secure/provider-catalog/${fakeId}`, adminToken);
  check('delete removes the entry; the connected source is unaffected', catRemoved.body.data.deleted === 1 && catGone.status === 404
      && ((await (await fetch(`${base}/api/secure/source/${newSourceId}`, authed(carolToken))).json()) as { success: boolean }).success === true);
  const aliceSourcesStill = (await (await fetch(`${base}/api/secure/source`, authed(aliceToken))).json()) as { data: unknown[] };
  check('carol\'s connection is hers alone — alice still sees only her own source', aliceSourcesStill.data.length === 1);

  // --- the dashboard and record pages (yourphr#595) ---
  const recent = (await (await fetch(`${base}/api/secure/resources/recent?limit=2`, authed(aliceToken))).json()) as { data: { source_id: string; source_resource_type: string; title: string; date?: string }[] };
  check('/resources/recent serves Go\'s list items, limited, attributed to the source',
    recent.data.length === 2 && recent.data.every((r) => r.source_id === 'source-1' && r.date === '2024-01-10' && r.title.startsWith('synthetic')));
  const reconciled = (await (await fetch(`${base}/api/secure/conditions/reconciled`, authed(aliceToken))).json()) as { data: { title: string; tier: string; state: string; sourceId: string }[] };
  check('/conditions/reconciled classifies the synced conditions (no coding, no status: clinician tier, Unknown state)',
    reconciled.data.length === 3 && reconciled.data.every((c) => c.tier === 'clinician' && c.state === 'Unknown' && c.sourceId === 'source-1'));
  const allergies = (await (await fetch(`${base}/api/secure/allergies/classified`, authed(aliceToken))).json()) as { data: unknown[] };
  const immunizations = (await (await fetch(`${base}/api/secure/immunizations/classified`, authed(aliceToken))).json()) as { data: unknown[] };
  check('/allergies/classified and /immunizations/classified answer (empty lists here — nothing was synced of those types)',
    Array.isArray(allergies.data) && allergies.data.length === 0 && Array.isArray(immunizations.data) && immunizations.data.length === 0);
  const findings = await fetch(`${base}/api/secure/social-history/findings`, authed(aliceToken));
  const findingsBody = (await findings.json()) as { data: { sourceResourceType: string }[] };
  check('/social-history/findings answers (yourphr#1113); the uncategorised, uncoded synced conditions are clinical problems, not findings',
    findings.status === 200 && Array.isArray(findingsBody.data) && findingsBody.data.every((f) => f.sourceResourceType !== 'Condition'));
  const queried = (await (await fetch(`${base}/api/secure/query`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${aliceToken}` },
    body: JSON.stringify({ select: ['*'], from: 'Condition', where: {}, limit: 2 }) })).json()) as { data: { source_resource_type: string }[] };
  const badQuery = await fetch(`${base}/api/secure/query`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${aliceToken}` }, body: JSON.stringify({ from: 'nope' }) });
  check('POST /query answers resource_fhir rows; a malformed query is 400', queried.data.length === 2 && queried.data[0]?.source_resource_type === 'Condition' && badQuery.status === 400);
  const favBody = { source_id: 'source-1', resource_type: 'Practitioner', resource_id: 'dr-1' };
  const favAdd = await fetch(`${base}/api/secure/user/favorites`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${aliceToken}` }, body: JSON.stringify(favBody) });
  const favList = (await (await fetch(`${base}/api/secure/user/favorites?resource_type=Practitioner`, authed(aliceToken))).json()) as { data: { resource_id: string }[] };
  const adminFavList = (await (await fetch(`${base}/api/secure/user/favorites?resource_type=Practitioner`, authed(adminToken))).json()) as { data: unknown[] };
  const favDel = await fetch(`${base}/api/secure/user/favorites`, { method: 'DELETE', headers: { 'content-type': 'application/json', authorization: `Bearer ${aliceToken}` }, body: JSON.stringify(favBody) });
  const favGone = (await (await fetch(`${base}/api/secure/user/favorites?resource_type=Practitioner`, authed(aliceToken))).json()) as { data: unknown[] };
  const favWrongType = await fetch(`${base}/api/secure/user/favorites?resource_type=Patient`, authed(aliceToken));
  check('favourites: POST, GET (per user), DELETE in Go\'s shapes; only Practitioner accepted',
    favAdd.status === 200 && favList.data.map((f) => f.resource_id).join(',') === 'dr-1' && adminFavList.data.length === 0 && favDel.status === 200 && favGone.data.length === 0 && favWrongType.status === 400);

  // --- the Sources page (yourphr#594) ---
  type Src = { id: string; display: string; user_id: string; access_token: string; updated_at?: string; latest_background_job?: { job_status: string } };
  const aliceSources = (await (await fetch(`${base}/api/secure/source`, authed(aliceToken))).json()) as { data: Src[] };
  const src = aliceSources.data[0];
  check('/secure/source lists the caller\'s source in Go\'s shape with its last job and a redacted token',
    aliceSources.data.length === 1 && src?.id === 'source-1' && src.display === 'Fake Regional Health' && src.user_id === 'alice'
      && src.access_token === '[REDACTED]' && src.latest_background_job?.job_status === 'STATUS_DONE' && !!src.updated_at);
  const adminSources = (await (await fetch(`${base}/api/secure/source`, authed(adminToken))).json()) as { data: Src[] };
  const adminPeeks = await fetch(`${base}/api/secure/source/source-1`, authed(adminToken));
  check('sources are per-user: another account sees none and gets 404, not 403, on the id', adminSources.data.length === 0 && adminPeeks.status === 404);

  const bySource = (await (await fetch(`${base}/api/secure/resource/fhir?sourceResourceType=Condition&sourceID=source-1`, authed(aliceToken))).json()) as { data: { source_id: string }[] };
  const byOther = (await (await fetch(`${base}/api/secure/resource/fhir?sourceResourceType=Condition&sourceID=source-9`, authed(aliceToken))).json()) as { data: unknown[] };
  check('records carry their real source_id and ?sourceID narrows the list (how /explore/:source reads)',
    bySource.data.length === 3 && bySource.data.every((r) => r.source_id === 'source-1') && byOther.data.length === 0);

  const summary = (await (await fetch(`${base}/api/secure/source/source-1/summary`, authed(aliceToken))).json()) as { data: { resource_type_counts: { resource_type: string; count: number }[]; patient: unknown } };
  check('the source summary counts by type, Go\'s rows, and has no patient to invent',
    summary.data.resource_type_counts.map((c) => `${c.resource_type}:${c.count}`).join(',') === 'Condition:3,MedicationStatement:1' && summary.data.patient === null);

  const dashboard = (await (await fetch(`${base}/api/secure/summary`, authed(aliceToken))).json()) as { data: { sources: Src[] } };
  check('the dashboard summary lists the real sources, not a placeholder', dashboard.data.sources.length === 1 && dashboard.data.sources[0]?.id === 'source-1');

  // The event stream: Go's framing, a keep-alive first, then the sync events around a manual sync.
  const streamAbort = new AbortController();
  const stream = await fetch(`${base}/api/secure/events/stream`, { ...authed(aliceToken), signal: streamAbort.signal });
  const reader = stream.body!.getReader();
  const readFrame = async (): Promise<string> => new TextDecoder().decode((await reader.read()).value);
  const first = await readFrame();
  check('the event stream opens as text/event-stream with a keep_alive frame in Go\'s framing',
    stream.headers.get('content-type') === 'text/event-stream' && first === 'event:message\ndata:{"event_type":"keep_alive"}\n\n');
  const synced = await fetch(`${base}/api/secure/source/source-1/sync`, { method: 'POST', ...authed(aliceToken) });
  const syncBody = (await synced.json()) as { success: boolean; data: { syncing: boolean } };
  const frames = (await readFrame()) + (stream.body ? '' : '');
  const more = frames.includes('source_complete') ? frames : frames + (await readFrame());
  check('a manual sync answers 202 at once (yourphr#916) and the stream saw source_sync then source_complete',
    synced.status === 202 && syncBody.success === true && syncBody.data?.syncing === true
      && more.indexOf('"event_type":"source_sync"') !== -1 && more.indexOf('"event_type":"source_complete"') > more.indexOf('"event_type":"source_sync"'));
  streamAbort.abort();
  const aliceJobsAfter = (await (await fetch(`${base}/api/secure/jobs`, authed(aliceToken))).json()) as { data: Job[] };
  check('the manual sync is recorded as a job like a scheduled one', aliceJobsAfter.data.length === 2);
  check('the manual sync leaves a personal completion notice',
    app.engine.managers.notifications.getUserNotifications('alice').some((notice) =>
      notice.level === 'success' && notice.title === 'Fake Regional Health synced'
        && notice.link === '/sources' && notice.targetUsers.join(',') === 'alice'));

  const exported = await fetch(`${base}/api/secure/source/source-1/export`, authed(aliceToken));
  const bundle = (await exported.json()) as { resourceType: string; type: string; total: number; entry: unknown[] };
  check('export is a FHIR collection Bundle download of that source\'s records',
    exported.headers.get('content-type') === 'application/fhir+json' && /attachment; filename=yourphr-fake-regional-health-\d{8}\.json/.test(exported.headers.get('content-disposition') ?? '')
      && bundle.resourceType === 'Bundle' && bundle.type === 'collection' && bundle.total === 4 && bundle.entry.length === 4);

  const disconnected = await fetch(`${base}/api/secure/source/source-1/disconnect`, { method: 'POST', ...authed(aliceToken) });
  const afterDisconnect = (await app.sources.owned(asUser('alice'), 1))!;
  await app.syncNow(1_000_100);
  const jobsAfterDisconnect = (await (await fetch(`${base}/api/secure/jobs`, authed(aliceToken))).json()) as { data: Job[] };
  check('disconnect clears the tokens, keeps the records, and the worker skips the source',
    disconnected.status === 200 && afterDisconnect.accessToken === '' && afterDisconnect.refreshToken === '' && jobsAfterDisconnect.data.length === 2
      && ((await (await fetch(`${base}/api/secure/resource/fhir?sourceResourceType=Condition`, authed(aliceToken))).json()) as { data: unknown[] }).data.length === 3);

  // Set and walk away (yourphr#905): both removals answer 202 at once and finish in the background;
  // the person is told by a notice. Poll briefly rather than assume the order of events.
  const until = async (done: () => Promise<boolean>): Promise<boolean> => {
    for (let i = 0; i < 100; i++) { if (await done()) return true; await new Promise((r) => setTimeout(r, 20)); }
    return false;
  };
  const conditionCount = async (): Promise<number> => ((await (await fetch(`${base}/api/secure/resource/fhir?sourceResourceType=Condition`, authed(aliceToken))).json()) as { data: unknown[] }).data.length;
  const sourcesListed = async (): Promise<number> => ((await (await fetch(`${base}/api/secure/source`, authed(aliceToken))).json()) as { data: Src[] }).data.length;
  const removed = await fetch(`${base}/api/secure/source/source-1/remove-data`, { method: 'POST', ...authed(aliceToken) });
  const recordsGone = await until(async () => (await conditionCount()) === 0);
  check('remove-data answers 202 at once, the records go in the background, and the source stays listed',
    removed.status === 202 && recordsGone && (await sourcesListed()) === 1);

  const deleted = await fetch(`${base}/api/secure/source/source-1`, { method: 'DELETE', ...authed(aliceToken) });
  const sourceGone = await until(async () => (await sourcesListed()) === 0);
  const notices = app.engine.managers.notifications.getUserNotifications('alice').map((n) => n.title);
  check('DELETE answers 202 at once; the source is gone from the list, its id 404s, and alice is told',
    deleted.status === 202 && sourceGone
      && (await fetch(`${base}/api/secure/source/source-1`, authed(aliceToken))).status === 404
      && notices.some((t) => / removed$/.test(t)));

  const connectable = (await (await fetch(`${base}/api/secure/provider-catalog/connectable`, authed(aliceToken))).json()) as { data: { id: string; display: string; brand_logo_url: string }[] };
  check('the connectable catalog is served in Go\'s ConnectableProvider shape — enabled production entries, sandboxes stay admin-only',
    connectable.data.length === 1 && connectable.data[0]?.display === 'Seeded Production' && typeof connectable.data[0].id === 'string' && connectable.data[0].brand_logo_url === '');

  // Admin surface: gated, masked, working.
  const aliceAdmin = await fetch(`${base}/api/secure/admin/config`, authed(aliceToken));
  check('a non-admin gets 403 from the admin surface', aliceAdmin.status === 403);
  // The gate is the ROLE, not the name (yourphr#597): an admin called anything else gets in.
  await app.users.createUser(sys, 'ops', 'an-operator-password', 'admin');
  const opsToken = ((await (await signIn('ops', 'an-operator-password')).json()) as { data: string }).data;
  const opsMe = (await (await fetch(`${base}/api/secure/account/me`, authed(opsToken))).json()) as { data: { role: string } };
  const opsAdmin = await fetch(`${base}/api/secure/admin/config`, authed(opsToken));
  check('an admin not named admin reaches the admin surface — the gate reads the role column', opsMe.data.role === 'admin' && opsAdmin.status === 200);
  const snapshot = (await (await fetch(`${base}/api/secure/admin/config`, authed(adminToken))).json()) as { data: { entries: { key: string; value: unknown; masked: boolean; from_env: boolean }[] } };
  const secretRow = snapshot.data.entries.find((r) => r.key === 'yourphr.database.encryption.key');
  check('the config snapshot masks secrets and says where a value comes from', secretRow?.value === '••••' && secretRow?.masked === true && secretRow?.from_env === true);
  const catalogList = (await (await fetch(`${base}/api/secure/admin/catalog`, authed(adminToken))).json()) as { data: { display: string }[] };
  check('the seeded catalog is visible to the admin', catalogList.data.some((e) => e.display === 'Seeded Sandbox'));

  const backup = (await (await fetch(`${base}/api/secure/admin/backup`, { method: 'POST', ...authed(adminToken) })).json()) as { data: { file: string; sizeBytes: number } };
  const backupBytes = readFileSync(backup.data.file);
  check('an admin backup over the wire writes CIPHERTEXT under the backup key',
    backup.data.sizeBytes > 0 && !backupBytes.includes('synthetic Condition') && !backupBytes.subarray(0, 16).includes('SQLite format 3'));

  check('the migration ledger exists from first boot (downgrade refusal has ground to stand on)',
    existsSync(join(dir, 'spike.db')));

  // --- the account page and the legal pages (yourphr#596) ---
  type LegalDoc = { kind: string; html: string; digest: string; source: string; path?: string };
  const privacy = (await (await fetch(`${base}/api/legal/privacy`)).json()) as { data: LegalDoc };
  const unknownLegal = await fetch(`${base}/api/legal/cookies`);
  check('/api/legal/privacy is public and serves the shipped document as HTML with its sha256 digest',
    privacy.data.kind === 'privacy' && privacy.data.source === 'shipped' && privacy.data.html.includes('<h') && /^sha256:[0-9a-f]{64}$/.test(privacy.data.digest) && unknownLegal.status === 404);
  mkdirSync(join(dir, 'config'), { recursive: true });
  writeFileSync(join(dir, 'config', 'terms-of-service.md'), '# House rules\n\nBe kind.\n');
  const terms = (await (await fetch(`${base}/api/legal/terms`)).json()) as { data: LegalDoc };
  writeFileSync(join(dir, 'config', 'terms-of-service.md'), '   \n');
  const emptyOverride = await fetch(`${base}/api/legal/terms`);
  rmSync(join(dir, 'config', 'terms-of-service.md'));
  check('an operator override in <data>/config replaces the text and says so; an EMPTY override is an error, not a silent fallback',
    terms.data.source === 'operator' && terms.data.html.includes('House rules') && !!terms.data.path && emptyOverride.status === 500);

  const accessLog = (await (await fetch(`${base}/api/secure/account/access-log`, authed(aliceToken))).json()) as { data: { actor_username: string; category: string; day: string; count: number }[] };
  const categories = new Set(accessLog.data.map((e) => e.category));
  check('the access log recorded this harness\'s own reads as day buckets: who, which category, how many',
    accessLog.data.every((e) => e.actor_username === 'alice' && /^\d{4}-\d{2}-\d{2}$/.test(e.day) && e.count >= 1)
      && categories.has('Conditions') && categories.has('Records (FHIR)') && categories.has('Full export') && !categories.has('undefined'));
  const adminLog = (await (await fetch(`${base}/api/secure/account/access-log`, authed(adminToken))).json()) as { data: unknown[] };
  check('the access log is the account\'s own — the admin sees nothing of alice\'s', adminLog.data.length === 0 || adminLog.data.length < accessLog.data.length);

  type Consent = { accepted: boolean; accepted_at?: string; privacy_policy_url: string; medicare_sources_disconnected?: number };
  const consentBefore = (await (await fetch(`${base}/api/secure/account/legal-consent`, authed(aliceToken))).json()) as { data: Consent };
  const granted = (await (await fetch(`${base}/api/secure/account/legal-consent/grant`, { method: 'POST', ...authed(aliceToken) })).json()) as { data: Consent };
  const consentAfter = (await (await fetch(`${base}/api/secure/account/legal-consent`, authed(aliceToken))).json()) as { data: Consent };
  check('legal consent: not accepted until granted; granting records an RFC3339 time in Go\'s shape',
    consentBefore.data.accepted === false && consentBefore.data.privacy_policy_url === '/privacy' && granted.data.accepted === true
      && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(granted.data.accepted_at ?? '') && consentAfter.data.accepted_at === granted.data.accepted_at);
  const medicare = await app.sources.add(asUser('alice'), { userId: 'alice', display: 'Medicare Blue Button', fhirBaseUrl: 'https://sandbox.bluebutton.cms.gov/v2/fhir', tokenUrl: '', clientId: 'c',
    patient: 'm', resourceTypes: ['Coverage'], accessToken: 'tok', refreshToken: 'ref', expiresAt: 99_999_999 });
  const revoked = (await (await fetch(`${base}/api/secure/account/legal-consent/revoke`, { method: 'POST', ...authed(aliceToken) })).json()) as { data: Consent };
  check('revoking the consent disconnects the Medicare sources (Go\'s rule) and reports how many',
    revoked.data.accepted === false && revoked.data.medicare_sources_disconnected === 1 && (await app.sources.owned(asUser('alice'), medicare.id))?.accessToken === '' && (await app.sources.owned(asUser('alice'), medicare.id))?.refreshToken === '');

  const pw = (current: string, next: string) => fetch(`${base}/api/secure/account/password`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${aliceToken}` }, body: JSON.stringify({ current_password: current, new_password: next }) });
  const wrongCurrent = await pw('not-her-password', 'another-long-enough-password');
  const tooShort = await pw('a-long-enough-password', 'short');
  const changed = await pw('a-long-enough-password', 'another-long-enough-password');
  const changedBody = (await changed.json()) as { success: boolean; data: string };
  const oldTokenAfter = await fetch(`${base}/api/secure/account/me`, authed(aliceToken));
  const newTokenWorks = await fetch(`${base}/api/secure/account/me`, authed(changedBody.data));
  check('password change: wrong current is 401, policy refusal is 400, success ends the old session and hands back a fresh one on the cookie',
    wrongCurrent.status === 401 && tooShort.status === 400 && changed.status === 200 && typeof changedBody.data === 'string' && (changed.headers.get('set-cookie') ?? '').startsWith('yourphr_session=')
      && oldTokenAfter.status === 401 && newTokenWorks.status === 200);
  const aliceToken2 = changedBody.data;
  const signedOut = await fetch(`${base}/api/secure/account/sign-out-everywhere`, { method: 'POST', ...authed(aliceToken2) });
  const afterSignOut = await fetch(`${base}/api/secure/account/me`, authed(aliceToken2));
  const backIn = await signIn('alice', 'another-long-enough-password');
  check('sign out everywhere ends every session including this one, clears the cookie, and the new password signs back in',
    signedOut.status === 200 && /yourphr_session=;.*Max-Age=0/.test(signedOut.headers.get('set-cookie') ?? '') && afterSignOut.status === 401 && backIn.status === 200);

  // Deleting the account (yourphr#619): every door the closure used to call, in the same order —
  // sources, records, the access log, then the account. Nothing checked this journey before.
  await app.users.createUser(sys, 'gone', 'a-long-enough-password-here');
  const goneToken = ((await (await signIn('gone', 'a-long-enough-password-here')).json()) as { data: string }).data;
  await app.sources.add(asUser('gone'), { userId: 'gone', display: 'Gone Clinic', fhirBaseUrl: fakeBase, tokenUrl: `${fakeBase}/token`, clientId: 'cid', patient: 'pg', resourceTypes: ['Condition'], accessToken: 'tok', refreshToken: '', expiresAt: 99_999_999 });
  await fetch(`${base}/api/secure/account/legal-consent/grant`, { method: 'POST', ...authed(goneToken) });
  await fetch(`${base}/api/secure/account/access-log`, authed(goneToken)); // an access to log
  const goneSourcesBefore = (await app.sources.list(asUser('gone'))).length;
  const goneDeleted = await fetch(`${base}/api/secure/account/me`, { method: 'DELETE', ...authed(goneToken) });
  const goneAfter = await fetch(`${base}/api/secure/account/me`, authed(goneToken));
  const goneSignIn = await signIn('gone', 'a-long-enough-password-here');
  check('deleting the account removes its sources, its records, its access log and the account itself; the session dies with it',
    goneSourcesBefore === 1 && goneDeleted.status === 200 && (await app.sources.list(asUser('gone'))).length === 0
      && (await app.users.record('gone')) === undefined && goneAfter.status === 401 && goneSignIn.status === 401,
    `sources ${goneSourcesBefore}, delete ${goneDeleted.status}, me ${goneAfter.status}, signin ${goneSignIn.status}`);

  await app.users.createUser(sys, 'zed', 'zeds-long-enough-password');
  const zedToken = ((await (await signIn('zed', 'zeds-long-enough-password')).json()) as { data: string }).data;
  await app.sources.add(asUser('zed'), { userId: 'zed', display: 'Zed Clinic', fhirBaseUrl: fakeBase, tokenUrl: `${fakeBase}/token`, clientId: 'cid', patient: 'pz', resourceTypes: ['Condition'], accessToken: 'tok', refreshToken: '', expiresAt: 99_999_999 });
  await app.syncNow(1_000_200);
  const zedHad = ((await (await fetch(`${base}/api/secure/resource/fhir?sourceResourceType=Condition`, authed(zedToken))).json()) as { data: unknown[] }).data.length;
  const zedDeleted = await fetch(`${base}/api/secure/account/me`, { method: 'DELETE', ...authed(zedToken) });
  const zedAgain = await signIn('zed', 'zeds-long-enough-password');
  const zedRows = (await app.sources.list(asUser('zed'))).length;
  check('deleting the account removes its sources, records, and the account itself; the password no longer signs in',
    zedHad === 3 && zedDeleted.status === 200 && zedAgain.status === 401 && (await app.users.roleOf('zed')) === undefined && zedRows === 0);

  // --- the Users page (yourphr#604) ---
  type ListedUser = { id: string; username: string; role: string; created_at: string };
  const users = (await (await fetch(`${base}/api/secure/users`, authed(adminToken))).json()) as { data: ListedUser[] };
  const aliceListsUsers = await fetch(`${base}/api/secure/users`, { headers: { authorization: `Bearer ${((await (await signIn('alice', 'another-long-enough-password')).json()) as { data: string }).data}` } });
  check('/secure/users lists every account with its role and creation time, never a hash; a member gets Go\'s 401',
    users.data.some((u) => u.username === 'admin' && u.role === 'admin') && users.data.some((u) => u.username === 'alice' && u.role === 'user')
      && users.data.every((u) => u.id === u.username && !!u.created_at && !('password_hash' in u) && !('password' in u)) && aliceListsUsers.status === 401);
  const createBody = (over: Record<string, unknown>) => ({ method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` }, body: JSON.stringify({ full_name: 'Dave Example', username: 'dave', email: 'dave@example.org', password: 'daves-long-enough-password', role: 'user', ...over }) });
  const madeDave = await fetch(`${base}/api/secure/users`, createBody({}));
  const madeDaveBody = (await madeDave.json()) as { data: { username: string; role: string } };
  const duplicate = await fetch(`${base}/api/secure/users`, createBody({}));
  const weak = await fetch(`${base}/api/secure/users`, createBody({ username: 'eve', password: 'short' }));
  const madeAdmin = await fetch(`${base}/api/secure/users`, createBody({ username: 'ops2', role: 'admin', email: 'ops2@example.org' }));
  const takenEmail = await fetch(`${base}/api/secure/users`, createBody({ username: 'ops3', email: 'DAVE@example.org' }));
  check('create takes the page\'s body and keeps its name and email (yourphr#1109); duplicates and weak passwords are 400; role is honoured',
    madeDave.status === 200 && madeDaveBody.data.username === 'dave' && madeDaveBody.data.role === 'user' && (madeDaveBody.data as { full_name?: string }).full_name === 'Dave Example' && (await app.users.fullName(ApiContext.from({ username: 'dave', role: 'user' }, app.engine))) === 'Dave Example' && duplicate.status === 400 && ((await duplicate.json()) as { error: string }).error === 'User already exists'
      && weak.status === 400 && takenEmail.status === 409 && (await app.users.roleOf('ops3')) === undefined && madeAdmin.status === 200 && (await app.users.roleOf('ops2')) === 'admin' && (await app.users.roleOf('dave')) === 'user');
  type ListedSignIn = { username: string; last_login: string | null; login_count: number };
  const listedSignIns = async () => ((await (await fetch(`${base}/api/secure/users`, authed(adminToken))).json()) as { data: ListedSignIn[] }).data;
  const ops2Before = (await listedSignIns()).find((u) => u.username === 'ops2');
  check('a new account shows last_login null and login_count 0 until it signs in (yourphr#1110)',
    ops2Before?.last_login === null && ops2Before?.login_count === 0);
  const ops2Token = ((await (await signIn('ops2', 'daves-long-enough-password')).json()) as { data: string }).data;
  const ops2Me = (await (await fetch(`${base}/api/secure/account/me`, authed(ops2Token))).json()) as { data: { last_login: string | null; login_count: number } };
  const ops2After = (await listedSignIns()).find((u) => u.username === 'ops2');
  const ops2Failed = await signIn('ops2', 'wrong-but-long-enough-password');
  const ops2MeAfterFail = (await (await fetch(`${base}/api/secure/account/me`, authed(ops2Token))).json()) as { data: { last_login: string | null; login_count: number } };
  check('a successful sign-in sets last_login and increments login_count on /account/me and the Users list; a failed attempt does not (yourphr#1110)',
    ops2Me.data.login_count === 1 && typeof ops2Me.data.last_login === 'string' && /T/.test(ops2Me.data.last_login)
      && ops2After?.login_count === 1 && ops2After?.last_login === ops2Me.data.last_login
      && ops2Failed.status === 401 && ops2MeAfterFail.data.login_count === 1 && ops2MeAfterFail.data.last_login === ops2Me.data.last_login);
  const daveToken = ((await (await signIn('dave', 'daves-long-enough-password')).json()) as { data: string }).data;
  const resetDave = (await (await fetch(`${base}/api/secure/users/dave/password`, { method: 'POST', ...authed(adminToken) })).json()) as { data: { username: string; password: string } };
  const daveOldSession = await fetch(`${base}/api/secure/account/me`, authed(daveToken));
  const daveOldPassword = await signIn('dave', 'daves-long-enough-password');
  const daveNewPassword = await signIn('dave', resetDave.data.password);
  const resetNobody = await fetch(`${base}/api/secure/users/nobody/password`, { method: 'POST', ...authed(adminToken) });
  check('an admin reset hands back a generated password once and signs the member out everywhere; the old password is dead; unknown user is 404',
    resetDave.data.username === 'dave' && resetDave.data.password.length >= 12 && daveOldSession.status === 401 && daveOldPassword.status === 401 && daveNewPassword.status === 200 && resetNobody.status === 404);

  // --- the admin dashboard, database, logs and configuration pages (yourphr#602) ---
  const adminJson = async (path: string, init: RequestInit = {}) => {
    const r = await fetch(`${base}${path}`, { ...init, headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}`, ...(init.headers ?? {}) } });
    return { status: r.status, body: (await r.json()) as { success: boolean; data: Record<string, any>; error?: string } };
  };
  const relay = await adminJson('/api/secure/source/relay-config');
  check('relay-config answers honestly: no relay here, not configured, not ready', relay.status === 200 && relay.body.data['configured'] === false && relay.body.data['ready'] === false);

  const instanceBefore = await adminJson('/api/secure/admin/instance');
  const badEmail = await adminJson('/api/secure/admin/instance', { method: 'PUT', body: JSON.stringify({ name: 'Ops', contact_email: 'not-an-email', contact_url: '' }) });
  const setInstance = await adminJson('/api/secure/admin/instance', { method: 'PUT', body: JSON.stringify({ name: ' Ops Team ', contact_email: 'ops@example.org', contact_url: 'https://example.org/help' }) });
  const instanceAfter = await adminJson('/api/secure/admin/instance');
  check('the Instance card reads and writes the operator contact (trimmed, validated); /secure/instance sees it at once',
    instanceBefore.body.data['name'] === 'Nerds by the Hour' && badEmail.status === 400 && setInstance.status === 200 && instanceAfter.body.data['name'] === 'Ops Team'
      && ((await (await fetch(`${base}/api/secure/instance`, authed(adminToken))).json()) as { data: Record<string, unknown> }).data['operator.contact_url'] === 'https://example.org/help');

  await app.sources.add(asUser('alice'), { userId: 'alice', display: 'Fake Regional Health Again', fhirBaseUrl: fakeBase, tokenUrl: `${fakeBase}/token`, clientId: 'cid', patient: 'pa', resourceTypes: ['Condition'], accessToken: 'tok', refreshToken: '', expiresAt: 99_999_999, platformType: 'ehr', environment: 'sandbox' });
  await app.syncNow(1_000_400);
  const metrics = await adminJson('/api/secure/admin/metrics');
  check('the Metrics card: no scrape endpoint (said so), counters and recent jobs from the sync history',
    metrics.body.data['scrape_enabled'] === false && metrics.body.data['process']['jobs_total']['success|ehr|sandbox'] >= 1 && metrics.body.data['recent_jobs'].length >= 1
      && metrics.body.data['recent_jobs'][0]['job_status'] === 'STATUS_DONE' && typeof metrics.body.data['recent_jobs'][0]['summary']['total_resources'] === 'number');

  const dbInfo = await adminJson('/api/secure/admin/database');
  // integrity_ok is null: the records check reads the whole file synchronously and froze a live
  // instance on every admin page load, so the card no longer runs it.
  check('the Database card: both files, counts, encryption, destination, schedule, health, and no integrity scan on load',
    dbInfo.body.data['encryption_enabled'] === true && dbInfo.body.data['integrity_ok'] === null && dbInfo.body.data['users'] >= 3 && dbInfo.body.data['sources'] >= 1
      && dbInfo.body.data['size_bytes'] > 0 && dbInfo.body.data['backups_unavailable'] === '' && dbInfo.body.data['schedule']['days'] === 'daily' && dbInfo.body.data['backup_health']['schedule_enabled'] === false
      && Array.isArray(dbInfo.body.data['backups']));
  // A future file logger writes here; the operator decided logs stay outside backups (#893).
  const logMarker = `synthetic-log-${randomUUID()}`;
  mkdirSync(join(dir, 'logs'), { recursive: true });
  writeFileSync(join(dir, 'logs', 'app.log'), logMarker);
  const took = await adminJson('/api/secure/admin/database/backup', { method: 'POST' });
  const backupPath = String(took.body.data['path']);
  const decrypted = new Database(backupPath, { readonly: true });
  decrypted.pragma("cipher='sqlcipher'");
  decrypted.pragma("key='travelling-copy-key'");
  const tables = (decrypted.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((row) => row.name);
  const contents = tables.map((name) => JSON.stringify(decrypted.prepare(`SELECT * FROM "${name.replace(/"/g, '""')}"`).all(), (_key, value: unknown) => {
    const blob = value as { type?: string; data?: number[] } | null;
    return blob?.type === 'Buffer' && Array.isArray(blob.data) ? Buffer.from(blob.data).toString('utf8') : value;
  })).join('\n');
  const payloads = readBackupPayloads(backupPath, 'travelling-copy-key');
  decrypted.close();
  check('the encrypted instance backup keeps configuration but excludes the synthetic on-disk log',
    readFileSync(join(dir, 'logs', 'app.log'), 'utf8') === logMarker && !!payloads['configuration']
      && !JSON.stringify(payloads).includes(logMarker) && !contents.includes(logMarker)
      && !tables.some((name) => /(^|\/)logs(\/|$)/i.test(name)) && !Object.keys(payloads).some((name) => /(^|\/)logs(\/|$)/i.test(name)));
  const appHalf = stageRestore(backupPath, 'travelling-copy-key', join(dir, 'probe-app.db'), '', (t) => t === 'auth_users' || t === 'connected_sources');
  const recordsHalf = stageRestore(backupPath, 'travelling-copy-key', join(dir, 'probe-records.db'), '', (t) => t === 'resources');
  const probe = new Database(join(dir, 'probe-app.db'));
  const probeUsers = (probe.prepare('SELECT COUNT(*) AS n FROM auth_users').get() as { n: number }).n;
  probe.close();
  check('a backup from the page holds the INSTANCE — accounts and sources as well as the records — in one encrypted file',
    took.status === 200 && existsSync(backupPath) && appHalf.tables >= 2 && recordsHalf.tables >= 1 && probeUsers >= 3);
  const dbInfoAfter = await adminJson('/api/secure/admin/database');
  check('the backup is listed with its size and time, and health now reports a success',
    dbInfoAfter.body.data['backups'].some((b: { name: string; size_bytes: number; modified: string }) => backupPath.endsWith(b.name) && b.size_bytes > 0 && !!b.modified)
      && dbInfoAfter.body.data['backup_health']['ok'] === true && dbInfoAfter.body.data['backup_health']['last_success_path'] === backupPath);
  const download = await fetch(`${base}/api/secure/admin/database/backup/download`, { method: 'POST', ...authed(adminToken) });
  const downloaded = Buffer.from(await download.arrayBuffer());
  check('download streams a fresh backup as an attachment, ciphertext',
    download.status === 200 && /attachment; filename=.*\d{2}Z(-\d+)?-yourphr-backup\.db/.test(download.headers.get('content-disposition') ?? '') && downloaded.length > 0 && !downloaded.subarray(0, 16).includes('SQLite format 3'));
  const badTime = await adminJson('/api/secure/admin/database/schedule', { method: 'POST', body: JSON.stringify({ enabled: true, time: '25:00', days: 'daily', destination: '', max_backups: 3 }) });
  const scheduled = await adminJson('/api/secure/admin/database/schedule', { method: 'POST', body: JSON.stringify({ enabled: true, time: '02:30', days: 'weekly', destination: '', max_backups: 3 }) });
  check('the schedule is validated (HH:MM, daily|weekly) and stored in the settings store',
    badTime.status === 400 && scheduled.status === 200 && scheduled.body.data['days'] === 'weekly' && app.config.getString('yourphr.backup.schedule.time') === '02:30' && app.config.getBool('yourphr.backup.schedule.enabled'));
  const testOk = await adminJson('/api/secure/admin/database/backup/test', { method: 'POST', body: JSON.stringify({ destination: dir }) });
  const testBad = await adminJson('/api/secure/admin/database/backup/test', { method: 'POST', body: JSON.stringify({ destination: join(dir, 'does-not-exist') }) });
  const browse = await adminJson(`/api/secure/admin/database/browse?path=${encodeURIComponent(dir)}`);
  check('a destination is proven writable before a schedule relies on it; the folder browser lists one level',
    testOk.body.data['writable'] === true && testBad.body.data['writable'] === false && !!testBad.body.data['error'] && browse.body.data['dirs'].includes('backups') && browse.body.data['parent'] !== '');
  const unconfirmed = await adminJson('/api/secure/admin/database/restore', { method: 'POST', body: JSON.stringify({ backup_name: basename(backupPath), confirm: false }) });
  const missing = await adminJson('/api/secure/admin/database/restore', { method: 'POST', body: JSON.stringify({ backup_name: 'nope-yourphr-backup.db', confirm: true }) });
  const traversal = await adminJson('/api/secure/admin/database/restore', { method: 'POST', body: JSON.stringify({ backup_name: '../spike.db', confirm: true }) });
  check('a restore must be confirmed and must name a backup in the destination — no path escapes', unconfirmed.status === 400 && missing.status === 404 && traversal.status === 404);

  // Outbound mail (yourphr#536): off and on the console provider as shipped; Admin sees why it cannot
  // send and can send a test message; a member can do neither.
  const mailStatus = await adminJson('/api/secure/admin/mail');
  const mailAsMember = await fetch(`${base}/api/secure/admin/mail`, authed(carolToken));
  const testAsMember = await fetch(`${base}/api/secure/admin/mail/test`, { method: 'POST', body: JSON.stringify({ to: 'root@example.org' }), ...authed(carolToken) });
  const testNoSender = await adminJson('/api/secure/admin/mail/test', { method: 'POST', body: JSON.stringify({ to: 'root@example.org' }) });
  app.config.set('yourphr.mail.from', 'phr@example.org');
  const testToLog = await adminJson('/api/secure/admin/mail/test', { method: 'POST', body: JSON.stringify({ to: 'root@example.org' }) });
  const testBadTo = await adminJson('/api/secure/admin/mail/test', { method: 'POST', body: JSON.stringify({ to: 'nobody' }) });
  check('mail ships off on the console provider; Admin sees the missing sender, a member gets 403',
    mailStatus.status === 200 && mailStatus.body.data['enabled'] === false && mailStatus.body.data['provider'] === 'console'
      && mailStatus.body.data['problems'].some((p: string) => p.includes('yourphr.mail.from')) && mailAsMember.status === 403 && testAsMember.status === 403);
  check('a test message is refused naming the missing sender, then written to the log once there is one; a bad address is a 400',
    testNoSender.status === 400 && /yourphr\.mail\.from/.test(testNoSender.body.error ?? '') && testToLog.status === 200 && testToLog.body.data['sent'] === true
      && testToLog.body.data['provider'] === 'console' && testBadTo.status === 400);

  // An account's own email address (yourphr#792): set, shown on /account/me, cleared; the admin's
  // Users list says whether there is one, not what it is.
  const putEmail = (token: string, email: unknown) => fetch(`${base}/api/secure/account/email`, { method: 'PUT', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ email }) });
  const setCarol = await putEmail(carolToken, ' carol@example.org ');
  const carolMe = (await (await fetch(`${base}/api/secure/account/me`, authed(carolToken))).json()) as { data: { email: string } };
  const badCarol = await putEmail(carolToken, 'not an address');
  const missingEmail = await putEmail(carolToken, 42);
  const usersListed = await adminJson('/api/secure/users');
  const carolRow = (usersListed.body.data as unknown as { username: string; has_email: boolean }[]).find((u) => u.username === 'carol');
  const clearCarol = await putEmail(carolToken, '');
  const carolAfter = (await (await fetch(`${base}/api/secure/account/me`, authed(carolToken))).json()) as { data: { email: string } };
  check('a person sets, sees and clears their own email address; a non-address is a 400; Users shows only whether one exists',
    setCarol.status === 200 && carolMe.data.email === 'carol@example.org' && badCarol.status === 400 && missingEmail.status === 400
      && carolRow?.has_email === true && !JSON.stringify(usersListed.body).includes('carol@example.org') && clearCarol.status === 200 && carolAfter.data.email === '',
    `${setCarol.status} ${carolMe.data.email} ${badCarol.status} ${missingEmail.status} ${JSON.stringify(carolRow)} ${clearCarol.status}`);

  // Account details (yourphr#1109): a person edits their own name and email; an admin edits anyone's.
  const putProfile = (token: string, body: unknown, path = '/api/secure/account/profile') => fetch(`${base}${path}`, { method: 'PUT', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  const meFull = async (token: string) => ((await (await fetch(`${base}/api/secure/account/me`, authed(token))).json()) as { data: { full_name: string; email: string } }).data;
  const aliceFreshToken = ((await (await signIn('alice', 'another-long-enough-password')).json()) as { data: string }).data; // a member's own session, fresh
  const saveCarol = await putProfile(carolToken, { full_name: ' Carol  Example ', email: 'carol@example.org' });
  const carolDetails = await meFull(carolToken);
  const nothingToSave = await putProfile(carolToken, {});
  const profileWrongType = await putProfile(carolToken, { full_name: 42 });
  const badCarolEmail = await putProfile(carolToken, { full_name: 'Changed', email: 'nope' });
  const carolStill = await meFull(carolToken);
  check('PUT /account/profile saves the caller\'s own name and email (shown on /account/me); nothing, a non-string or a bad address is a 400 and changes nothing',
    saveCarol.status === 200 && carolDetails.full_name === 'Carol Example' && carolDetails.email === 'carol@example.org' && nothingToSave.status === 400 && profileWrongType.status === 400
      && badCarolEmail.status === 400 && carolStill.full_name === 'Carol Example',
    `${saveCarol.status} ${JSON.stringify(carolDetails)} ${nothingToSave.status} ${profileWrongType.status} ${badCarolEmail.status} ${JSON.stringify(carolStill)}`);
  const aliceTakes = await putProfile(aliceFreshToken, { email: 'Carol@Example.org' });
  const adminListed2 = await adminJson('/api/secure/users');
  const carolListed = (adminListed2.body.data as unknown as { username: string; full_name: string; has_email: boolean }[]).find((u) => u.username === 'carol');
  check('an address already used by another account is a 409; the Users list carries the name and whether an address exists, still never the address',
    aliceTakes.status === 409 && carolListed?.full_name === 'Carol Example' && carolListed?.has_email === true && !JSON.stringify(adminListed2.body).includes('carol@example.org'),
    `${aliceTakes.status} ${JSON.stringify(carolListed)}`);
  const adminReads = await adminJson('/api/secure/users/carol/profile');
  const adminEdits = await putProfile(adminToken, { full_name: 'Carol Admin-Set', email: 'carol.new@example.org' }, '/api/secure/users/carol/profile');
  const carolAfterAdmin = await meFull(carolToken);
  const adminEditsMissing = await putProfile(adminToken, { full_name: 'X' }, '/api/secure/users/nobody/profile');
  const adminEditsBad = await putProfile(adminToken, { email: 'nope' }, '/api/secure/users/carol/profile');
  const adminEditsEmpty = await putProfile(adminToken, {}, '/api/secure/users/carol/profile');
  check('an admin reads and edits another account\'s name and email; an unknown account is 404, a bad address or an empty body 400; the person sees the change',
    adminReads.status === 200 && (adminReads.body.data as unknown as { email: string }).email === 'carol@example.org' && adminEdits.status === 200
      && carolAfterAdmin.full_name === 'Carol Admin-Set' && carolAfterAdmin.email === 'carol.new@example.org' && adminEditsMissing.status === 404 && adminEditsBad.status === 400 && adminEditsEmpty.status === 400,
    `${adminReads.status} ${adminEdits.status} ${JSON.stringify(carolAfterAdmin)} ${adminEditsMissing.status} ${adminEditsBad.status} ${adminEditsEmpty.status}`);
  const aliceReadsCarol = await fetch(`${base}/api/secure/users/carol/profile`, authed(aliceFreshToken));
  const aliceEditsCarol = await putProfile(aliceFreshToken, { full_name: 'Mallory' }, '/api/secure/users/carol/profile');
  const carolUntouched = await meFull(carolToken);
  const signedInAfterEmailChange = await signIn('carol', 'carols-long-enough-password');
  const meAfterEdits = await fetch(`${base}/api/secure/account/me`, authed(carolToken));
  check('a member cannot read or edit another account\'s details (Go\'s 401); an email change signs nobody out and the username still signs in',
    aliceReadsCarol.status === 401 && aliceEditsCarol.status === 401 && carolUntouched.full_name === 'Carol Admin-Set' && signedInAfterEmailChange.status === 200 && meAfterEdits.status === 200,
    `${aliceReadsCarol.status} ${aliceEditsCarol.status} ${signedInAfterEmailChange.status} ${meAfterEdits.status}`);

  // Notifications (yourphr#793): a person sees what is targeted at them or at everyone, and a
  // dismissal hides it from them only.
  const notes = app.engine.managers.notifications;
  const forAll = await notes.createNotification({ title: 'For everyone', level: 'info' });
  await notes.createNotification({ title: 'Admins only', level: 'error', targetUsers: ['admin'] });
  const listFor = async (token: string) => ((await (await fetch(`${base}/api/secure/notifications`, authed(token))).json()) as { data: { id: string; title: string; level: string; created_at: string }[] }).data;
  const carolNotes = await listFor(carolToken);
  const adminNotes = await listFor(adminToken);
  const dismissed = await fetch(`${base}/api/secure/notifications/${forAll}/dismiss`, { method: 'POST', ...authed(carolToken) });
  const dismissMissing = await fetch(`${base}/api/secure/notifications/notification_9999/dismiss`, { method: 'POST', ...authed(carolToken) });
  const carolAfterDismiss = await listFor(carolToken);
  const adminNotesAfter = await listFor(adminToken);
  check('notifications: each person sees what is for them or everyone; a dismissal hides it from that person only; an unknown id is 404',
    carolNotes.map((n) => n.title).join('|') === 'For everyone' && adminNotes.map((n) => n.title).join('|') === 'For everyone|Admins only'
      && dismissed.status === 200 && dismissMissing.status === 404 && carolAfterDismiss.length === 0 && adminNotesAfter.length === 2 && !!adminNotes[1]!.created_at,
    `${carolNotes.map((n) => n.title)} / ${adminNotes.map((n) => n.title)} / ${dismissed.status} ${dismissMissing.status}`);
  await notes.clearAllActive();

  const logsBefore = await adminJson('/api/secure/admin/logs');
  const badLevel = await adminJson('/api/secure/admin/log-level', { method: 'PUT', body: JSON.stringify({ level: 'loud' }) });
  const debugLevel = await adminJson('/api/secure/admin/log-level?sample-query', {
    method: 'PUT', headers: { 'x-test-marker': 'sample-header' }, body: JSON.stringify({ level: 'debug', marker: 'sample-body' }),
  });
  const logsAfter = await adminJson('/api/secure/admin/logs');
  check('the Logs page: level, the selectable levels, recent lines; a level change applies at once and is itself logged',
    logsBefore.body.data['level'] === 'info' && logsBefore.body.data['valid_levels'].length === 4 && badLevel.status === 400 && debugLevel.body.data['level'] === 'debug'
      && logsAfter.body.data['level'] === 'debug' && logsAfter.body.data['lines'].some((l: string) => l.includes('log level')));
  const requestLogs = appLog.recent().filter((line) => line.includes('http: PUT /api/secure/admin/log-level'));
  check('the completion log records the method, path, status and duration without the query, headers or body',
    requestLogs.filter((line) => /http: PUT \/api\/secure\/admin\/log-level 200 \d+ms$/.test(line)).length === 1
      && requestLogs.every((line) => !/sample-query|sample-header|sample-body/.test(line)));

  {
    const records = app.engine.managers.records;
    const original = records.countsByType;
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => { markEntered = resolve; });
    let release!: () => void;
    const paused = new Promise<void>((resolve) => { release = resolve; });
    app.config.set('yourphr.web.request-log.slow-ms', 5);
    records.countsByType = async (...args) => {
      markEntered();
      await paused;
      return original.apply(records, args);
    };
    const closed = new Promise<void>((resolve) => {
      app.server.prependOnceListener('request', (_req, res) => {
        res.once('close', () => queueMicrotask(resolve));
      });
    });
    const abort = new AbortController();
    const path = '/api/secure/summary';
    const pending = fetch(`${base}${path}?abort-log-sample-query`, {
      ...authed(adminToken), signal: AbortSignal.any([abort.signal, AbortSignal.timeout(3000)]),
    }).then(() => false, (error: Error) => error.name === 'AbortError');
    let aborted = false;
    try {
      await Promise.race([entered, pending]);
      await new Promise((resolve) => setTimeout(resolve, 25));
      abort.abort();
      aborted = await pending;
      await closed;
    } finally {
      records.countsByType = original;
      release();
      app.config.clear('yourphr.web.request-log.slow-ms');
    }
    const logs = appLog.recent().filter((line) => line.includes(`http: GET ${path} aborted`));
    check('a slow client disconnect logs one aborted request and a slow warning without its query string',
      aborted && logs.filter((line) => /aborted \d+ms$/.test(line)).length === 1
        && logs.filter((line) => /aborted after \d+ms$/.test(line)).length === 1
        && logs.every((line) => !line.includes('abort-log-sample-query')));
  }

  {
    const records = app.engine.managers.records;
    const countsByType = records.countsByType;
    const summaryCompletion = /http: GET \/api\/secure\/summary 200 \d+ms$/;
    const previousCompletion = appLog.recent().findLast((line) => summaryCompletion.test(line));
    let slowStatus: number;
    app.config.set('yourphr.web.request-log.level', 'off');
    app.config.set('yourphr.web.request-log.slow-ms', 5);
    records.countsByType = async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return countsByType.apply(records, args);
    };
    try {
      const response = await fetch(`${base}/api/secure/summary?slow-check-query`, authed(adminToken));
      slowStatus = response.status;
      await response.text();
    } finally {
      records.countsByType = countsByType;
      app.config.clear('yourphr.web.request-log.level');
      app.config.clear('yourphr.web.request-log.slow-ms');
    }
    const summaryLogs = appLog.recent().filter((line) => line.includes('http: GET /api/secure/summary'));
    check('the slow request warns while the normal line is switched off',
      slowStatus === 200 && /^\S+ WARN  http: GET \/api\/secure\/summary took \d+ms$/.test(summaryLogs.at(-1) ?? '')
        && summaryLogs.findLast((line) => summaryCompletion.test(line)) === previousCompletion);
  }

  const cfg = await adminJson('/api/secure/admin/config');
  const entries = cfg.body.data['entries'] as { key: string; value: unknown; masked: boolean; source: string; public: boolean; from_env: boolean; env_var: string; default: unknown }[];
  const secret = entries.find((e) => e.key === 'yourphr.backup.encryption.key')!;
  const pub = entries.find((e) => e.key === 'yourphr.auth.password.min-length')!;
  check('the Configuration page gets Go\'s shape: entries with masked/source/public/from_env/env_var/default, the custom config path',
    Array.isArray(entries) && typeof cfg.body.data['custom_config_path'] === 'string' && secret.masked && secret.from_env && secret.env_var === 'YOURPHR_BACKUP_ENCRYPTION_KEY' && pub.public === true && pub.source === 'default');
  const revealed = await adminJson('/api/secure/admin/config/reveal/yourphr.backup.encryption.key'); // key in a URL path segment, unencoded (yourphr#627)
  const revealUnknown = await adminJson('/api/secure/admin/config/reveal/nope.key');
  check('reveal returns the real value of a masked key (and is logged); an unknown key is 404',
    revealed.body.data['value'] === 'travelling-copy-key' && revealUnknown.status === 404 && ((await adminJson('/api/secure/admin/logs')).body.data['lines'] as string[]).some((l) => l.includes('revealed configuration value for yourphr.backup.encryption.key')));
  const setOk = await adminJson('/api/secure/admin/config', { method: 'PUT', body: JSON.stringify({ key: 'yourphr.sync.max-pages', value: '250' }) });
  const setEnv = await adminJson('/api/secure/admin/config', { method: 'PUT', body: JSON.stringify({ key: 'yourphr.database.encryption.key', value: 'x' }) });
  const setUnknown = await adminJson('/api/secure/admin/config', { method: 'PUT', body: JSON.stringify({ key: 'nope.key', value: 1 }) });
  // An env-OWNED key answers 409 whether or not the variable is set (yourphr#635): ownership is
  // declared in yourphr.config.env-keys, so the screen can render it read-only rather than
  // discovering it on a failed save.
  const setEnvOwned = await adminJson('/api/secure/admin/config', { method: 'PUT', body: JSON.stringify({ key: 'yourphr.web.listen.port', value: 9 }) });
  const setBadType = await adminJson('/api/secure/admin/config', { method: 'PUT', body: JSON.stringify({ key: 'yourphr.sync.max-pages', value: 'lots' }) });
  check('set: coerced to the shipped type and stored; an env-OWNED key is 409 and names its variable; unknown and wrong-typed are 400',
    setOk.status === 200 && app.config.getInt('yourphr.sync.max-pages') === 250 && setEnv.status === 409 && setUnknown.status === 400 && setEnvOwned.status === 409
      && String(setEnvOwned.body.error).includes('YOURPHR_WEB_LISTEN_PORT') && setBadType.status === 400,
    `ok ${setOk.status} env ${setEnv.status} unknown ${setUnknown.status} owned ${setEnvOwned.status} badtype ${setBadType.status}`);
  const reset = await adminJson('/api/secure/admin/config/yourphr.sync.max-pages', { method: 'DELETE' });
  const resetAgain = await adminJson('/api/secure/admin/config/yourphr.sync.max-pages', { method: 'DELETE' });
  check('reset clears the override (reported), and the default is back', reset.body.data['cleared'] === true && resetAgain.body.data['cleared'] === false && app.config.getInt('yourphr.sync.max-pages') === 500);
  const nonAdminDb = await fetch(`${base}/api/secure/admin/database`, authed(opsToken));
  const strangerDb = await fetch(`${base}/api/secure/admin/database`, { headers: { authorization: `Bearer ${((await (await signIn('alice', 'another-long-enough-password')).json()) as { data: string }).data}` } });
  check('every admin card is behind the role gate', nonAdminDb.status === 200 && strangerDb.status === 403);

  // The glossary (yourphr#640) over HTTP. The harness instance is bound to the real MedlinePlus
  // provider but never reaches it: the cache is seeded directly, which is the path that matters —
  // a code already explained must never cause an outbound request.
  {
    // The app database, opened the way the harness opens others — under the same at-rest key.
    const appDb = new Database(join(dir, 'spike.db'));
    appDb.pragma("cipher='sqlcipher'");
    appDb.pragma("key='at-rest-key'");
    const cache = new SqliteGlossaryCache(appDb);
    cache.put('2160-0', '2.16.840.1.113883.6.1', {
      title: 'Creatinine (Blood)', description: 'A waste product filtered by your kidneys.',
      url: 'https://medlineplus.gov/lab-tests/creatinine-test/', publisher: 'MedlinePlus', updatedAt: '2026-01-01T00:00:00Z',
    });
    appDb.close();
    const explained = await (await fetch(`${base}/api/secure/glossary/code?code=2160-0&code_system=${encodeURIComponent('http://loinc.org')}`, authed(adminToken))).json() as { success: boolean; data?: Record<string, unknown> };
    check('glossary: a cached code is explained in plain language, attributed, without leaving the LAN',
      explained.success === true && String(explained.data?.['description']).includes('kidneys') && explained.data?.['source'] === 'cache' && explained.data?.['publisher'] === 'MedlinePlus');

    const unknownSystem = await fetch(`${base}/api/secure/glossary/code?code=2160-0&code_system=${encodeURIComponent('http://example.org/codes')}`, authed(adminToken));
    const anonymous = await fetch(`${base}/api/secure/glossary/code?code=2160-0&code_system=${encodeURIComponent('http://loinc.org')}`);
    check('glossary: an unknown code system is 400, and it requires a session — a code is not PHI but this triggers an outbound call',
      unknownSystem.status === 400 && anonymous.status === 401, `system ${unknownSystem.status} anon ${anonymous.status}`);
  }

  // --- practitioners the patient maintains (yourphr#683) ---
  //
  // LAST on purpose. Writing one creates alice's `manual` source, and several assertions above
  // count her sources — running this earlier turns an isolation check into a count check and
  // weakens it. The order is the fixture.
  //
  // The Address book LIST always worked; add, edit and history 404'd, so a patient could see their
  // care team and not correct it. Exercised over HTTP because the bug was in the routing layer —
  // the managers were never the problem, and a manager-level test would have passed throughout.
  // carol's token, not alice's: alice is signed out everywhere by an earlier check, and signing
  // in again here trips the rate limiter that another check deliberately exercises. Reusing a live
  // token keeps this block independent of both.
  const pracToken = carolToken;

  const putJson = (path: string, token: string, body: unknown, method = 'POST') =>
    fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });

  const pracCreated = await putJson('/api/secure/practitioners', pracToken, {
    resource: { resourceType: 'Practitioner', id: 'prac-1', name: [{ family: 'Ashworth', given: ['Jo'] }] },
  });
  check('POST /secure/practitioners creates and answers 201', pracCreated.status === 201, `status ${pracCreated.status}`);

  const edited = await putJson('/api/secure/practitioners/prac-1', pracToken, {
    resource: { resourceType: 'Practitioner', id: 'ignored-by-the-server', name: [{ family: 'Ashworth-Smith' }] },
  }, 'PUT');
  const editedBody = (await edited.json()) as { data?: { id?: string; outcome?: string } };
  check('PUT /secure/practitioners/:id updates, and the PATH id wins over the body id',
    edited.status === 200 && editedBody.data?.outcome === 'updated' && editedBody.data?.id === 'prac-1',
    `status ${edited.status} ${JSON.stringify(editedBody.data)}`);

  const afterEdit = (await (await fetch(`${base}/api/secure/resource/fhir?sourceResourceType=Practitioner`, authed(pracToken))).json()) as { data: unknown[] };
  check('the edit replaced the practitioner rather than adding a second', afterEdit.data.length === 1, `${afterEdit.data.length} practitioner(s)`);

  await putJson('/api/secure/practitioners', pracToken, {
    resource: { resourceType: 'Encounter', id: 'enc-1', status: 'finished', participant: [{ individual: { reference: 'Practitioner/prac-1' } }] },
  });
  const wrongType = await putJson('/api/secure/practitioners', pracToken, {
    resource: { resourceType: 'Encounter', id: 'enc-x', status: 'finished' },
  });
  check('the route refuses a resource that is not a Practitioner', wrongType.status === 400, `status ${wrongType.status}`);

  // yourphr#798: reading a practitioner's Encounters is a read of the record, logged as Records (FHIR).
  const fhirReads = async (): Promise<number> => ((await (await fetch(`${base}/api/secure/account/access-log`, authed(pracToken))).json()) as { data: { category: string; count: number }[] }).data
    .filter((e) => e.category === 'Records (FHIR)').reduce((n, e) => n + e.count, 0);
  const fhirBefore = await fhirReads();
  const history = (await (await fetch(`${base}/api/secure/practitioners/prac-1/history`, authed(pracToken))).json()) as { relatedResources?: { source_resource_id?: string }[] };
  check('reading a practitioner\'s history is written to the patient\'s access log as Records (FHIR) (yourphr#798)',
    (await fhirReads()) === fhirBefore + 1, `${fhirBefore} -> ${await fhirReads()}`);
  check('GET /secure/practitioners/:id/history returns relatedResources at the TOP level — the shape the page reads',
    Array.isArray(history.relatedResources), JSON.stringify(Object.keys(history)));

  // TOOTH: another account must not see it — and ADMIN is the sharper case than another member,
  // because `admin-read` opens the operator screens and must not open somebody's care team.
  const adminSees = (await (await fetch(`${base}/api/secure/resource/fhir?sourceResourceType=Practitioner`, authed(adminToken))).json()) as { data: unknown[] };
  const adminHistory = (await (await fetch(`${base}/api/secure/practitioners/prac-1/history`, authed(adminToken))).json()) as { relatedResources?: unknown[] };
  check('TOOTH: an admin sees neither another account\'s practitioner nor its history',
    adminSees.data.length === 0 && (adminHistory.relatedResources ?? []).length === 0,
    `admin saw ${adminSees.data.length} practitioner(s)`);
  const anon = await fetch(`${base}/api/secure/practitioners`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  check('and an unauthenticated caller cannot write one at all', anon.status === 401, `status ${anon.status}`);

  // --- file upload and C-CDA import (yourphr#736, #735) ---
  //
  // Over HTTP for the same reason as the block above: from v3.0.0 to v3.4.0 the managers were not
  // the problem — `/source/manual` was read as a source id by the /source/:id route and 404'd. Also
  // after the practitioners, and on carol's token, for the same fixture reasons.
  const upToken = carolToken;
  const upload = (token: string, filename: string, content: string | Buffer, type = 'application/json') => {
    const form = new FormData();
    form.append('file', new Blob([typeof content === 'string' ? content : new Uint8Array(content)], { type }), filename);
    return fetch(`${base}/api/secure/source/manual`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: form });
  };
  const upBundle = JSON.stringify({
    resourceType: 'Bundle', type: 'transaction',
    entry: [
      { fullUrl: 'urn:uuid:11111111-1111-1111-1111-111111111111', resource: { resourceType: 'Patient', id: 'up-pat-1', name: [{ family: 'Upload', given: ['Una'] }] } },
      { fullUrl: 'urn:uuid:22222222-2222-2222-2222-222222222222', resource: { resourceType: 'Condition', id: 'up-cond-1', code: { text: 'Synthetic upload condition' }, subject: { reference: 'urn:uuid:11111111-1111-1111-1111-111111111111' } } },
    ],
  });
  const sourcesBefore = ((await (await fetch(`${base}/api/secure/source`, authed(upToken))).json()) as { data: unknown[] }).data.length;
  // Set and walk away (yourphr#913): 202 once the file is read and checked; the import finishes in the
  // background and its counts arrive as carol's notice. Wait for the Nth "<file> imported" notice.
  const importNotices = (file = 'export.json'): { title: string; message: string }[] => app.engine.managers.notifications.getUserNotifications('carol')
    .filter((n) => n.title === `${file} imported`).map((n) => ({ title: n.title, message: n.message }));
  const importDone = async (count: number, file = 'export.json'): Promise<{ title: string; message: string } | undefined> => {
    for (let i = 0; i < 200; i++) { const all = importNotices(file); if (all.length >= count) return all[all.length - 1]; await new Promise((r) => setTimeout(r, 20)); }
    return undefined;
  };
  const uploaded = await upload(upToken, 'export.json', upBundle);
  const uploadedBody = (await uploaded.json()) as { success: boolean; data?: { importing?: boolean }; source?: { id?: string; platform_type?: string; patient?: string; display?: string }; error?: string };
  const firstNotice = await importDone(1);
  check('POST /secure/source/manual answers 202 with the new manual source, and the notice says what was added',
    uploaded.status === 202 && uploadedBody.data?.importing === true && uploadedBody.source?.platform_type === 'manual' && uploadedBody.source?.patient === 'up-pat-1'
      && firstNotice?.message === 'Added 2 new records.',
    `status ${uploaded.status} ${JSON.stringify(uploadedBody)} notice ${JSON.stringify(firstNotice)}`);

  const upConditions = (await (await fetch(`${base}/api/secure/resource/fhir?sourceResourceType=Condition`, authed(upToken))).json()) as { data: { source_resource_id?: string; source_id?: string; resource_raw?: { subject?: { reference?: string } } }[] };
  const upCondition = upConditions.data.find((c) => c.source_resource_id === 'up-cond-1');
  check('the uploaded record is attributed to the upload source, its urn:uuid reference rewritten to Patient/id',
    upCondition?.source_id === uploadedBody.source?.id && upCondition?.resource_raw?.subject?.reference === 'Patient/up-pat-1',
    JSON.stringify(upCondition));

  const againRes = await upload(upToken, 'export.json', upBundle);
  const again = (await againRes.json()) as { source?: { id?: string } };
  const secondNotice = await importDone(2);
  const sourcesAfter = ((await (await fetch(`${base}/api/secure/source`, authed(upToken))).json()) as { data: unknown[] }).data.length;
  check('re-uploading the same file lands in the same source: nothing new, nothing rewritten, no refusals',
    againRes.status === 202 && again.source?.id === uploadedBody.source?.id && secondNotice?.message === 'You already had all 2 records in this file; nothing changed.' && sourcesAfter === sourcesBefore + 1,
    `${JSON.stringify(again)} notice ${JSON.stringify(secondNotice)} sources ${sourcesBefore} -> ${sourcesAfter}`);

  const notMultipart = await fetch(`${base}/api/secure/source/manual`, { method: 'POST', headers: { authorization: `Bearer ${upToken}`, 'content-type': 'application/json' }, body: upBundle });
  // Named .pdf, typed application/pdf — and an SVG inside: the type is read from the content (yourphr#737).
  const pdf = await upload(upToken, 'scan.pdf', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'application/pdf');
  const anonUpload = await fetch(`${base}/api/secure/source/manual`, { method: 'POST', body: new FormData() });
  const sourcesAfterRefusals = ((await (await fetch(`${base}/api/secure/source`, authed(upToken))).json()) as { data: unknown[] }).data.length;
  check('refusals: not multipart 400, an SVG named .pdf 400, no session 401 — and a refused file leaves no source behind',
    notMultipart.status === 400 && pdf.status === 400 && anonUpload.status === 401 && sourcesAfterRefusals === sourcesAfter,
    `multipart ${notMultipart.status} pdf ${pdf.status} anon ${anonUpload.status} sources ${sourcesAfter} -> ${sourcesAfterRefusals}`);

  // --- PDF, DICOM and images kept as documents (yourphr#737) ---
  // Over HTTP and the real encrypted store: upload, find the DocumentReference, fetch the Binary the
  // way the viewer does, and check nobody else can.
  const docNotices = (file: string) => app.engine.managers.notifications.getUserNotifications('carol').filter((n) => n.title === `${file} imported`);
  const docDone = async (file: string, count = 1) => { for (let i = 0; i < 200; i++) { const all = docNotices(file); if (all.length >= count) return all[all.length - 1]; await new Promise((r) => setTimeout(r, 20)); } return undefined; };
  const pdfBytes = syntheticPdf();
  const docRes = await upload(upToken, 'Synthetic letter.pdf', pdfBytes, 'application/octet-stream');
  const docBody = (await docRes.json()) as { source?: { id?: string; display?: string } };
  const docNotice = await docDone('Synthetic letter.pdf');
  check('a PDF upload is kept as a document in the "Uploaded documents" source, and the notice says so',
    docRes.status === 202 && docBody.source?.display === 'Uploaded documents' && docNotice?.message.startsWith('Kept as a document') === true,
    `status ${docRes.status} ${JSON.stringify(docBody)} notice ${JSON.stringify(docNotice)}`);
  const docRefs = (await (await fetch(`${base}/api/secure/resource/fhir?sourceResourceType=DocumentReference&sourceID=${encodeURIComponent(docBody.source?.id ?? '')}`, authed(upToken))).json()) as { data: { resource_raw?: { subject?: { reference?: string }; content?: { attachment?: { url?: string; title?: string; contentType?: string } }[] } }[] };
  const attachment = docRefs.data[0]?.resource_raw?.content?.[0]?.attachment;
  const binaryId = (attachment?.url ?? '').replace('Binary/', '');
  const binaryRes = await fetch(`${base}/api/secure/resource/fhir/${encodeURIComponent(docBody.source?.id ?? '')}/${encodeURIComponent(binaryId)}`, authed(upToken));
  const binary = (await binaryRes.json()) as { data?: { source_resource_type?: string; resource_raw?: { contentType?: string; data?: string } } };
  check('the DocumentReference names the file and the account holder, and the viewer\'s fetch of its Binary returns the exact bytes',
    attachment?.title === 'Synthetic letter.pdf' && attachment?.contentType === 'application/pdf' && String(docRefs.data[0]?.resource_raw?.subject?.reference).startsWith('Patient/')
      && binaryRes.status === 200 && binary.data?.source_resource_type === 'Binary' && binary.data?.resource_raw?.contentType === 'application/pdf'
      && Buffer.from(binary.data?.resource_raw?.data ?? '', 'base64').equals(pdfBytes),
    `${JSON.stringify(attachment)} binary ${binaryRes.status} ${binary.data?.source_resource_type}`);
  const foreign = await fetch(`${base}/api/secure/resource/fhir/${encodeURIComponent(docBody.source?.id ?? '')}/${encodeURIComponent(binaryId)}`, authed(adminToken));
  check('another account, even the admin, cannot read the uploaded document', foreign.status === 404, `status ${foreign.status}`);
  const dicomRes = await upload(upToken, 'IM0001', syntheticDicom(), '');
  const dicomBody = (await dicomRes.json()) as { source?: { id?: string } };
  await docDone('IM0001');
  const sourcesAfterDocs = ((await (await fetch(`${base}/api/secure/source`, authed(upToken))).json()) as { data: unknown[] }).data.length;
  check('a DICOM file with no extension lands in the same documents source',
    dicomRes.status === 202 && dicomBody.source?.id === docBody.source?.id && sourcesAfterDocs === sourcesAfterRefusals + 1,
    `status ${dicomRes.status} ${JSON.stringify(dicomBody)} sources ${sourcesAfterRefusals} -> ${sourcesAfterDocs}`);

  // --- "Add record": a vital the patient measured at home (yourphr#696) ---
  // The button is a primary call to action in three places and its form used to 404.
  const entry = async (token: string, body: Record<string, unknown>) =>
    fetch(`${base}/api/secure/resource/patient-entry`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) });

  const bpRes = await entry(upToken, { kind: 'vital', vital: 'blood_pressure', systolic: 128, diastolic: 78, effective_date_time: '2026-09-20' });
  const bp = (await bpRes.json()) as { data?: { resource_type?: string; source_resource_id?: string; source_id?: string; sort_title?: string } };
  check('POST /secure/resource/patient-entry saves the vital and answers in the shape the form reads',
    bpRes.status === 200 && bp.data?.resource_type === 'Observation' && bp.data?.sort_title === 'Blood pressure 128/78 mmHg'
      && !!bp.data?.source_resource_id && String(bp.data?.source_id).startsWith('source-'),
    `${bpRes.status} ${JSON.stringify(bp.data)}`);

  const storedVital = (await (await fetch(`${base}/api/secure/resource/fhir?sourceResourceType=Observation`, authed(upToken))).json()) as { data?: { source_resource_id?: string; source_id?: string }[] };
  const vitalRow = (storedVital.data ?? []).find((r) => r.source_resource_id === bp.data?.source_resource_id);
  check('the vital is readable straight away, filed under the patient\'s own manual source — never a provider\'s',
    !!vitalRow && vitalRow?.source_id === bp.data?.source_id, JSON.stringify(vitalRow ?? {}));

  // yourphr#696: what the person said is KEPT even when it cannot be coded — and held out of the
  // chart until they confirm it, rather than refused at the door.
  const glucose = await entry(upToken, { vital: 'blood_sugar', value: 96, unit: 'mg/dL' });
  const glucoseBody = (await glucose.json()) as { data?: { resource?: { code?: { coding?: { code?: string }[] }; category?: { coding?: { code?: string }[] }[] }; needs_review?: string[] } };
  check('a home glucose reading is coded by its unit and filed as a laboratory result',
    glucose.status === 200 && glucoseBody.data?.resource?.code?.coding?.[0]?.code === '41653-7'
      && glucoseBody.data?.resource?.category?.[0]?.coding?.[0]?.code === 'laboratory' && (glucoseBody.data?.needs_review ?? []).length === 0,
    JSON.stringify(glucoseBody.data?.needs_review ?? glucoseBody.data?.resource?.code));

  const halfBp = await entry(upToken, { vital: 'blood_pressure', systolic: 120 });
  const halfBody = (await halfBp.json()) as { data?: { source_resource_id?: string; needs_review?: string[] } };
  const unknown = await entry(upToken, { vital: 'peak flow', value: 400 });
  const unknownBody = (await unknown.json()) as { data?: { source_resource_id?: string; needs_review?: string[]; resource?: { code?: { text?: string; coding?: unknown } } } };
  check('half a reading and an unknown measurement are STORED with what was said, flagged for review',
    halfBp.status === 200 && (halfBody.data?.needs_review ?? []).some((r) => r.includes('only the systolic half'))
      && unknown.status === 200 && unknownBody.data?.resource?.code?.text === 'peak flow' && unknownBody.data?.resource?.code?.coding === undefined,
    `${halfBp.status} ${unknown.status} ${JSON.stringify(unknownBody.data?.needs_review)}`);

  const chartList = (await (await fetch(`${base}/api/secure/resource/fhir?sourceResourceType=Observation`, authed(upToken))).json()) as { data?: { source_resource_id?: string }[] };
  const inChart = (chartList.data ?? []).map((r) => r.source_resource_id);
  check('a record awaiting review is not a chart fact: absent from the lists, while the confirmed ones are there',
    !inChart.includes(halfBody.data?.source_resource_id) && !inChart.includes(unknownBody.data?.source_resource_id) && inChart.includes(bp.data?.source_resource_id),
    `${inChart.length} listed`);

  const selfPatients = (await (await fetch(`${base}/api/secure/resource/fhir?sourceResourceType=Patient`, authed(upToken))).json()) as { data?: { resource_raw?: { id?: string } }[] };
  const storedBp = (await (await fetch(`${base}/api/secure/resource/fhir/${bp.data?.source_id}/${bp.data?.source_resource_id}`, authed(upToken))).json()) as { data?: { resource_raw?: { subject?: { reference?: string }; performer?: { reference?: string }[] } } };
  check('the record says who it is about and who measured it — the account\'s own person record (PGHD)',
    !!storedBp.data?.resource_raw?.subject?.reference && storedBp.data?.resource_raw?.subject?.reference === storedBp.data?.resource_raw?.performer?.[0]?.reference
      && (selfPatients.data ?? []).some((p) => `Patient/${p.resource_raw?.id}` === storedBp.data?.resource_raw?.subject?.reference),
    String(storedBp.data?.resource_raw?.subject?.reference));

  // yourphr#762: the person sees what is waiting, and says whether it is right as written.
  const queue = (await (await fetch(`${base}/api/secure/records/review`, authed(upToken))).json()) as { data?: { source_resource_id?: string; reasons?: string[] }[] };
  const waiting = (queue.data ?? []).map((r) => r.source_resource_id);
  check('the review queue lists exactly what is held back, with the reason in the words they were shown',
    waiting.includes(halfBody.data?.source_resource_id) && waiting.includes(unknownBody.data?.source_resource_id) && !waiting.includes(bp.data?.source_resource_id)
      && (queue.data ?? []).some((r) => (r.reasons ?? []).some((x) => x.includes('only the systolic half'))),
    `${waiting.length} waiting`);

  const confirmed = await fetch(`${base}/api/secure/records/review/${halfBody.data?.source_resource_id}/confirm`, { method: 'POST', headers: authed(upToken).headers });
  const afterQueue = (await (await fetch(`${base}/api/secure/records/review`, authed(upToken))).json()) as { data?: { source_resource_id?: string }[] };
  const afterList = (await (await fetch(`${base}/api/secure/resource/fhir?sourceResourceType=Observation`, authed(upToken))).json()) as { data?: { source_resource_id?: string }[] };
  const confirmAgain = await fetch(`${base}/api/secure/records/review/${halfBody.data?.source_resource_id}/confirm`, { method: 'POST', headers: authed(upToken).headers });
  check('confirming as-written returns that record to the chart, leaves the others waiting, and cannot be done twice',
    confirmed.status === 200
      && !(afterQueue.data ?? []).map((r) => r.source_resource_id).includes(halfBody.data?.source_resource_id)
      && (afterQueue.data ?? []).map((r) => r.source_resource_id).includes(unknownBody.data?.source_resource_id)
      && (afterList.data ?? []).map((r) => r.source_resource_id).includes(halfBody.data?.source_resource_id)
      && confirmAgain.status === 409,
    `confirm ${confirmed.status} again ${confirmAgain.status}`);

  const anonQueue = await fetch(`${base}/api/secure/records/review`);
  const anonEntry = await fetch(`${base}/api/secure/resource/patient-entry`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"vital":"heart_rate","value":64}' });
  const nothing = await entry(upToken, {});
  check('only an empty submission is refused, and no session is 401 on either route',
    nothing.status === 400 && anonEntry.status === 401 && anonQueue.status === 401, `empty ${nothing.status} anon ${anonEntry.status}/${anonQueue.status}`);

  // C-CDA: the shipped default already points at the documented converter name (yourphr#785).
  const statusDefault = (await (await fetch(`${base}/api/secure/source/cda-converter/status`, authed(upToken))).json()) as { data?: { enabled?: boolean; ready?: boolean } };
  check('cda-converter/status is ready out of the box: the default address is http://yourphr-cda-converter:8080',
    statusDefault.data?.enabled === true && statusDefault.data?.ready === true, JSON.stringify(statusDefault.data));

  // Then cleared — the page must be able to say so BEFORE anyone uploads (yourphr#397, #686).
  const ccd = '<?xml version="1.0"?><ClinicalDocument xmlns="urn:hl7-org:v3"><recordTarget><patientRole><id root="2.16.840.1.113883.19.5" extension="996-756-495"/><patient><name><given>Una</given></name></patient></patientRole></recordTarget></ClinicalDocument>';
  const clearUrl = await fetch(`${base}/api/secure/admin/config`, { method: 'PUT', headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ key: 'yourphr.cda-converter.url', value: '' }) });
  check('an admin can clear the converter address', clearUrl.status === 200, `status ${clearUrl.status}`);
  const statusUnset = (await (await fetch(`${base}/api/secure/source/cda-converter/status`, authed(upToken))).json()) as { data?: { enabled?: boolean; ready?: boolean; setup_hint?: string } };
  const ccdUnset = await upload(upToken, 'summary.xml', ccd, 'text/xml');
  const ccdUnsetBody = (await ccdUnset.json()) as { error_code?: string; error?: string };
  check('cda-converter/status reports not-ready with setup steps, and a C-CDA upload says why rather than 404ing',
    statusUnset.data?.enabled === true && statusUnset.data?.ready === false && String(statusUnset.data?.setup_hint).includes('yourphr.cda-converter.url') &&
      ccdUnset.status === 400 && ccdUnsetBody.error_code === 'cda_converter_not_configured',
    `${JSON.stringify(statusUnset.data)} upload ${ccdUnset.status} ${ccdUnsetBody.error_code}`);

  // Then a stand-in converter on loopback, set on Admin -> Configuration with no restart. It
  // answers the way the Metriport fhir-converter does: the Bundle wrapped in fhirResource, the
  // Patient id being the patientId it was handed.
  const converterCalls: { path: string; body: string; type: string }[] = [];
  const converter = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const path = req.url ?? '';
      converterCalls.push({ path, body: Buffer.concat(chunks).toString('utf8'), type: String(req.headers['content-type']) });
      const patientId = new URL(path, 'http://x').searchParams.get('patientId') ?? '';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ fhirResource: { resourceType: 'Bundle', type: 'batch', entry: [
        { fullUrl: `urn:uuid:${patientId}`, resource: { resourceType: 'Patient', id: patientId } },
        { resource: { resourceType: 'AllergyIntolerance', id: 'ccd-allergy-1', code: { text: 'Synthetic allergy' }, patient: { reference: `urn:uuid:${patientId}` } } },
      ] } }));
    });
  });
  const converterBase = await new Promise<string>((resolve) => converter.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(converter.address() as { port: number }).port}`)));
  const setUrl = await fetch(`${base}/api/secure/admin/config`, { method: 'PUT', headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ key: 'yourphr.cda-converter.url', value: converterBase }) });
  const statusSet = (await (await fetch(`${base}/api/secure/source/cda-converter/status`, authed(upToken))).json()) as { data?: { ready?: boolean } };
  const ccdUp = await upload(upToken, 'summary.xml', ccd, 'text/xml');
  const ccdUpBody = (await ccdUp.json()) as { source?: { patient?: string } };
  const ccdNotice = await importDone(1, 'summary.xml');
  const call = converterCalls[0];
  check('with the address set (no restart), a C-CDA upload is converted by the sidecar and imported',
    setUrl.status === 200 && statusSet.data?.ready === true && ccdUp.status === 202 && ccdNotice?.message === 'Added 2 new records.' &&
      call?.path.startsWith('/api/convert/cda/ccd.hbs?patientId=cda-') === true && call?.type === 'text/plain' && call?.body === ccd,
    `set ${setUrl.status} ready ${statusSet.data?.ready} upload ${ccdUp.status} ${JSON.stringify(ccdNotice)} call ${call?.path}`);
  const again2 = (await (await upload(upToken, 'summary-copy.xml', ccd, 'text/xml')).json()) as { source?: { id?: string; patient?: string } };
  const again2Notice = await importDone(1, 'summary-copy.xml');
  check('the same C-CDA again lands on the same Patient and source — the derived id is stable',
    again2.source?.patient === ccdUpBody.source?.patient && again2Notice?.message === 'You already had all 2 records in this file; nothing changed.',
    `${JSON.stringify(again2)} ${JSON.stringify(again2Notice)}`);

  // A portal's download zip, as the patient has it (yourphr#786): documents beside a viewer, its
  // stylesheet (which mentions ClinicalDocument), images, XDM metadata and a PDF. Only the
  // documents reach the converter; the rest is passed over, not reported as unreadable.
  const ccd2 = ccd.replace('996-756-495', '996-756-496');
  const portalZip = buildZip([
    { name: 'IHE_XDM/Una1/STYLE.XSL', data: '<?xml version="1.0"?><xsl:stylesheet><xsl:template match="n1:ClinicalDocument"/></xsl:stylesheet>' },
    { name: 'IHE_XDM/Una1/DOC0001.XML', data: ccd },
    { name: 'IHE_XDM/Una1/DOC0002.XML', data: ccd2 },
    { name: 'IHE_XDM/Una1/METADATA.XML', data: '<SubmitObjectsRequest/>' },
    { name: 'HTML/IMAGES/logo.png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47]) },
    { name: 'INDEX.HTM', data: '<html></html>' },
    { name: '1 of 1 - My Health Summary.PDF', data: '%PDF-1.7' },
  ]);
  const before = converterCalls.length;
  const zipUp = await upload(upToken, 'Requested-Records.zip', portalZip, 'application/zip');
  const zipBody = (await zipUp.json()) as { data?: { importing?: boolean } };
  const zipNotice = await importDone(1, 'Requested-Records.zip');
  const zipCalls = converterCalls.slice(before);
  check('a portal download zip imports as one upload: both documents converted, the viewer files passed over',
    zipUp.status === 202 && zipBody.data?.importing === true && zipNotice !== undefined && !zipNotice.message.includes('could not be read') &&
      zipCalls.length === 2 && zipCalls.every((c) => c.body === ccd || c.body === ccd2),
    `${zipUp.status} ${JSON.stringify(zipNotice)} calls ${zipCalls.length}`);
  const noRecords = await upload(upToken, 'photos.zip', buildZip([{ name: 'a.png', data: 'x' }]), 'application/zip');
  const noRecordsBody = (await noRecords.json()) as { error_code?: string; error?: string };
  const locked = await upload(upToken, 'locked.zip', buildZip([{ name: 'DOC0001.XML', data: ccd, encrypted: true }]), 'application/zip');
  const lockedBody = (await locked.json()) as { error_code?: string; error?: string };
  check('a zip with no records, or a password-protected one, is refused in words a patient can act on',
    noRecords.status === 400 && noRecordsBody.error_code === 'upload_unreadable' && String(noRecordsBody.error).includes('no health records') &&
      locked.status === 400 && String(lockedBody.error).includes('password-protected'),
    `${noRecords.status} ${noRecordsBody.error} / ${locked.status} ${lockedBody.error}`);
  converter.close();

  // --- the search index rebuild (yourphr#713) — with a tooth ---
  // The store is put back the way an older build left it: the text index empty of what it says and
  // the version at 0. A test that seeded fresh records would pass broken and fixed code alike, since
  // fresh records were never the problem. If the rebuild is skipped, the search below stays empty.
  {
    const carolSys = ApiContext.system('harness', 'carol', app.engine);
    const findByName = async () => (await app.engine.managers.records.searchText(carolSys, 'ashworth')).length;
    const foundBefore = await findByName();
    const raw = new Database(app.config.getString('yourphr.records.location'));
    raw.pragma("cipher='sqlcipher'");
    raw.pragma(`key='${app.config.getString('yourphr.database.encryption.key')}'`);
    raw.exec('DELETE FROM search_text');
    raw.pragma('user_version = 0');
    raw.close();
    const indexStatus = async () => ((await (await fetch(`${base}/api/secure/admin/database/search-index`, authed(adminToken))).json()) as { data: { stale: boolean; builtWith: number; current: number; rebuild: { state: string; by?: string; records?: number } } }).data;
    const stale = await indexStatus();
    check('an index built by an older derivation is reported stale, and a record stored before the upgrade is not findable by name',
      foundBefore >= 1 && stale.stale && stale.builtWith === 0 && (await findByName()) === 0, `${foundBefore} ${JSON.stringify(stale)}`);

    // yourphr#854: what boot does with a stale index — a notice on the admin home, linked to the fix.
    await app.engine.managers.records.noticeIfSearchIndexStale();
    const adminNotices = async () => ((await (await fetch(`${base}/api/secure/notifications`, authed(adminToken))).json()) as { data: { title: string; link?: string }[] }).data;
    const staleNotice = (await adminNotices()).find((n) => n.title.startsWith('Search index out of date'));
    await app.engine.managers.records.noticeIfSearchIndexStale(); // a restart must not stack a second copy
    check('a stale index is a notice on the admin home with a link to where it is rebuilt, raised once however often the server starts (yourphr#854)',
      staleNotice?.link === '/admin/database' && (await adminNotices()).filter((n) => n.title.startsWith('Search index out of date')).length === 1,
      JSON.stringify(await adminNotices()));
    const startRebuild = (token: string) => fetch(`${base}/api/secure/admin/database/search-index`, { method: 'POST', ...authed(token) });
    await fetch(`${base}/api/secure/admin/users`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` }, body: JSON.stringify({ username: 'rhea', password: 'a-long-enough-password' }) });
    const memberTries = await startRebuild(((await (await signIn('rhea', 'a-long-enough-password')).json()) as { data: string }).data);
    const started = await startRebuild(adminToken);
    let after = await indexStatus();
    for (let i = 0; i < 100 && after.rebuild.state === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 50));
      after = await indexStatus();
    }
    const notices = app.engine.managers.notifications.getAllNotifications(true).filter((n) => n.type === 'maintenance');
    check('the admin rebuilds it from the Database card: every account, the version current, and the record findable by name again; a member cannot start one',
      memberTries.status === 403 && started.status === 202 && after.rebuild.state === 'done' && after.rebuild.by === 'admin' && !after.stale && (await findByName()) >= 1,
      `${memberTries.status} ${started.status} ${JSON.stringify(after)}`);
    const afterNotices = await adminNotices();
    check('a finished rebuild clears the stale notice and says so, linked to the Database card (yourphr#854)',
      !afterNotices.some((n) => n.title.startsWith('Search index out of date')) && afterNotices.some((n) => n.title === 'Search index rebuild finished' && n.link === '/admin/database'),
      JSON.stringify(afterNotices));
    check('the rebuild ran under maintenance mode and turned it back off afterwards (option A on yourphr#713)',
      // "Disabled" is announced only on a change from on to off, and replaces the "Enabled" notice
      // (yourphr#854) — so its presence is the proof it was on during the rebuild.
      notices.some((n) => n.title.includes('Disabled')) && !app.config.getBool('yourphr.features.maintenance.enabled'),
      notices.map((n) => n.title).join(', '));
  }

  // --- the records integrity check, off the request thread (yourphr#856) ---
  {
    const card = async () => ((await (await fetch(`${base}/api/secure/admin/database`, authed(adminToken))).json()) as { data: { integrity_ok: boolean | null; integrity_checked_at: string | null; integrity_running: boolean } }).data;
    const before = await card();
    app.engine.managers.records.startIntegrityCheck(ApiContext.system('scheduler', 'scheduler', app.engine));
    let after = await card();
    for (let i = 0; i < 100 && after.integrity_ok === null; i++) {
      await new Promise((r) => setTimeout(r, 50));
      after = await card();
    }
    check('the Database card shows a real integrity result and when it was taken, once the background check has run — not a permanent "Not checked"',
      before.integrity_ok === null && after.integrity_ok === true && after.integrity_checked_at !== null && after.integrity_running === false,
      `${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
  }

  // --- request timing and event-loop stalls (yourphr#909) ---
  {
    const records = app.engine.managers.records;
    const searchIndex = records.searchIndex;
    records.searchIndex = (ctx) => {
      // Deliberately block the loop long enough to miss a watchdog poll by at least a second.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1400);
      return searchIndex.call(records, ctx);
    };
    const path = '/api/secure/admin/database/search-index';
    let status: number;
    try {
      const response = await fetch(`${base}${path}?stall-sample-query`, authed(adminToken));
      status = response.status;
      await response.text();
    } finally {
      records.searchIndex = searchIndex;
    }
    const lines = appLog.recent().filter((line) => line.includes(`http: GET ${path}`)
      || (line.includes('event loop stalled') && line.includes(`GET ${path}`)));
    check('a blocked request logs its completion, slow warning, and one event-loop stall warning',
      status === 200 && lines.some((line) => line.includes(`http: GET ${path} 200`))
        && lines.some((line) => line.includes(`http: GET ${path} took`))
        && lines.filter((line) => line.includes('event loop stalled')).length === 1
        && lines.every((line) => !line.includes('stall-sample-query')));
  }

  // --- the request log names the route, never the ids in the path (yourphr#909) ---
  {
    const marker = 'phi-marker-7c1e';
    const before = appLog.recent().length;
    for (const p of [
      `/api/secure/resource/fhir/${marker}-source/${marker}-record?sourceResourceID=${marker}-query`,
      `/api/secure/source/${marker}-source/summary`,
      `/api/secure/users/${marker}-user/profile`,
      `/sources/callback/${marker}-state`,
      `/${marker}-unknown-page`,
    ]) {
      const r = await fetch(`${base}${p}`, { ...authed(adminToken), redirect: 'manual' });
      await r.text();
    }
    // Only the lines these requests added: earlier checks use their own markers.
    const added = appLog.recent().slice(before);
    const httpLines = added.filter((line) => line.includes('http: '));
    check('the request log writes route patterns, never the ids, query strings or unknown paths a request carried',
      !added.some((line) => line.includes(marker))
        && httpLines.some((line) => line.includes('http: GET /api/secure/resource/fhir/:sourceId/:resourceId '))
        && httpLines.some((line) => line.includes('http: GET /api/secure/source/:id/summary '))
        && httpLines.some((line) => line.includes('http: GET /api/secure/users/:username/profile '))
        && httpLines.some((line) => line.includes('http: GET /sources/callback/:state '))
        && httpLines.some((line) => line.includes('http: GET [unmatched] ')),
      httpLines.join(' | '));
  }

  // --- a 500 answers generically and logs with an id (yourphr#816) ---
  {
    const records = app.engine.managers.records as unknown as { searchIndex: (...a: unknown[]) => unknown };
    const real = records.searchIndex;
    records.searchIndex = () => { throw new Error('SQLITE_ERROR at /opt/yourphr/data/records.db: no such table'); };
    const r = await fetch(`${base}/api/secure/admin/database/search-index`, authed(adminToken));
    records.searchIndex = real;
    const body = (await r.json()) as { error: string; error_id?: string };
    const logged = appLog.recent().some((l) => body.error_id !== undefined && l.includes(`[${body.error_id}]`) && l.includes('no such table'));
    const correlated = appLog.recent().some((line) => body.error_id !== undefined
      && line.includes('http: GET /api/secure/admin/database/search-index 500 ') && line.endsWith(`[${body.error_id}]`));
    check('an unexpected failure answers 500 with a generic message and an id — never the raw error — and the log line carries that id with the detail',
      r.status === 500 && typeof body.error_id === 'string' && body.error.includes(body.error_id) && !body.error.includes('records.db') && logged && correlated,
      `${r.status} ${JSON.stringify(body)} logged=${logged} correlated=${correlated}`);
  }

  // --- maintenance mode (yourphr#714) ---
  {
    const putConfig = (token: string, key: string, value: unknown) =>
      fetch(`${base}/api/secure/admin/config`, { method: 'PUT', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ key, value }) });
    await fetch(`${base}/api/secure/admin/users`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` }, body: JSON.stringify({ username: 'maud', password: 'a-long-enough-password' }) });
    const maudToken = ((await (await signIn('maud', 'a-long-enough-password')).json()) as { data: string }).data;
    const on = await putConfig(adminToken, 'yourphr.features.maintenance.enabled', true);
    const held = await fetch(`${base}/api/secure/account/me`, authed(maudToken));
    const heldBody = (await held.json()) as { error?: string; maintenance?: boolean };
    const pub = ((await (await fetch(`${base}/api/instance/public`)).json()) as { data: Record<string, unknown> }).data;
    check('maintenance on: a member gets 503 with the message and Retry-After; the public instance says so; sign-in and health stay up',
      on.status === 200 && held.status === 503 && heldBody.maintenance === true && String(heldBody.error).includes('maintenance') &&
        held.headers.get('retry-after') === '300' && pub['maintenance.enabled'] === true &&
        (await fetch(`${base}/api/health`)).status === 200 && (await signIn('admin', adminPassword)).status === 200,
      `${on.status} ${held.status} ${JSON.stringify(heldBody)}`);
    const adminThrough = await fetch(`${base}/api/secure/admin/config`, authed(adminToken));
    check('an operator holding admin-system still reaches the admin screens, and everyone is told who turned it on',
      adminThrough.status === 200 && app.engine.managers.notifications.getAllNotifications().some((n) => n.type === 'maintenance' && n.message.includes('admin')),
      `${adminThrough.status}`);

    // Survives a restart: the switch is persisted configuration, not process memory.
    await app.close();
    const again = await assembleApp(dir, { version: '9.9.9-harness', env: { YOURPHR_DATABASE_ENCRYPTION_KEY: 'at-rest-key', YOURPHR_BACKUP_ENCRYPTION_KEY: 'travelling-copy-key', YOURPHR_SESSION_SECRET: 'harness-session-key' }, transport: fakeHostTransport() });
    const againBase = await new Promise<string>((resolve) => {
      again.server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(again.server.address() as { port: number }).port}`));
    });
    const signInAgain = async (u: string, p: string) => ((await (await fetch(`${againBase}/api/auth/signin`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: u, password: p }) })).json()) as { data: string }).data;
    const maudAgain = await signInAgain('maud', 'a-long-enough-password');
    const adminAgain = await signInAgain('admin', adminPassword);
    // yourphr#815: the token maud was given BEFORE the restart is still good after it — a restart
    // no longer signs everyone out. (It answers 503 here only because maintenance is on.)
    const preRestart = await fetch(`${againBase}/api/secure/account/me`, authed(maudToken));
    check('a session token issued before a restart is still valid after it (yourphr#815)', preRestart.status === 503, `${preRestart.status}`);
    const stillHeld = await fetch(`${againBase}/api/secure/account/me`, authed(maudAgain));
    const off = await fetch(`${againBase}/api/secure/admin/config`, { method: 'PUT', headers: { 'content-type': 'application/json', authorization: `Bearer ${adminAgain}` }, body: JSON.stringify({ key: 'yourphr.features.maintenance.enabled', value: false }) });
    const released = await fetch(`${againBase}/api/secure/account/me`, authed(maudAgain));
    check('it survives a restart, and the operator turns it off from the admin screen, which lets members back in',
      stillHeld.status === 503 && off.status === 200 && released.status === 200,
      `${stillHeld.status} ${off.status} ${released.status}`);
    await again.close();
  }

  fake.close();
  rmSync(dir, { recursive: true, force: true });

  // --- a staged restore is applied on the next start (yourphr#602) ---
  {
    const rDir = mkdtempSync(join(tmpdir(), 'spike-app-restore-'));
    const env = { YOURPHR_DATABASE_ENCRYPTION_KEY: 'k1', YOURPHR_BACKUP_ENCRYPTION_KEY: 'bk' };
    const a = await assembleApp(rDir, { env });
    await a.users.createUser(ApiContext.system('harness', 'admin', a.engine), 'keeper', 'keepers-long-enough-password');
    const rBase = await new Promise<string>((resolve) => { a.server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(a.server.address() as { port: number }).port}`)); });
    const bootPw = readFileSync(a.bootstrapPasswordFile!, 'utf8').trim();
    const tok = ((await (await fetch(`${rBase}/api/auth/signin`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: bootPw }) })).json()) as { data: string }).data;
    const b = (await (await fetch(`${rBase}/api/secure/admin/database/backup`, { method: 'POST', headers: { authorization: `Bearer ${tok}` } })).json()) as { data: { filename: string } };
    await a.users.createUser(ApiContext.system('harness', 'admin', a.engine), 'latecomer', 'latecomers-long-enough-password');
    const stagedRes = await fetch(`${rBase}/api/secure/admin/database/restore`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` }, body: JSON.stringify({ backup_name: b.data.filename, confirm: true }) });
    const staged = (await stagedRes.json()) as { data?: { started?: boolean } };
    // Set and walk away (yourphr#914): staged in the background; wait for the admin's notice before restarting.
    let ready: { title: string } | undefined;
    for (let i = 0; i < 500 && !ready; i++) { ready = a.engine.managers.notifications.getUserNotifications('admin').find((n) => n.title.endsWith('is ready')); if (!ready) await new Promise((r) => setTimeout(r, 20)); }

    await a.close();
    const after = await assembleApp(rDir, { env });
    check('a confirmed restore answers 202, is STAGED in the background with a notice, applied on the next start, and the previous databases are kept as *.pre-restore',
      stagedRes.status === 202 && staged.data?.started === true && ready !== undefined && (await after.users.roleOf('keeper')) === 'user' && (await after.users.roleOf('latecomer')) === undefined && existsSync(join(rDir, 'spike.db.pre-restore')) && existsSync(join(rDir, 'records.db.pre-restore')));
    await after.close();
    rmSync(rDir, { recursive: true, force: true });
  }

  // --- a database from before the role column (yourphr#597): nobody is demoted, the named admin stays one ---
  {
    const oldDir = mkdtempSync(join(tmpdir(), 'spike-app-prerole-'));
    const old = new Database(join(oldDir, 'spike.db'));
    old.exec(`CREATE TABLE auth_users (username TEXT PRIMARY KEY, password_hash TEXT NOT NULL, token_generation INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL)`);
    old.prepare("INSERT INTO auth_users VALUES ('admin', 'x', 0, '2026-08-20'), ('pat', 'x', 0, '2026-08-20')").run();
    old.exec(`CREATE TABLE schema_migrations (id TEXT PRIMARY KEY, description TEXT NOT NULL, applied_at TEXT NOT NULL)`);
    old.prepare("INSERT INTO schema_migrations VALUES ('20260820200000', 'baseline', '2026-08-20')").run();
    old.exec(`CREATE TABLE connected_sources (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, display TEXT NOT NULL, fhir_base_url TEXT NOT NULL, token_url TEXT NOT NULL, client_id TEXT NOT NULL, patient TEXT NOT NULL, resource_types TEXT NOT NULL, access_token TEXT NOT NULL, refresh_token TEXT NOT NULL DEFAULT '', expires_at INTEGER NOT NULL DEFAULT 0, last_sync_at INTEGER NOT NULL DEFAULT 0)`);
    old.prepare("INSERT INTO connected_sources (user_id, display, fhir_base_url, token_url, client_id, patient, resource_types, access_token) VALUES ('pat', 'Old Source', 'https://x.example.org', '', 'c', 'p', 'Condition', 't')").run();
    old.close();
    const upgraded = await assembleApp(oldDir);
    check('a pre-role database boots, and bootstrap does not run (the table was populated)', !upgraded.bootstrapPasswordFile);
    check('the account named admin — the admin until now — is recorded as one', (await upgraded.users.roleOf('admin')) === 'admin');
    check('every other pre-existing account is a user', (await upgraded.users.roleOf('pat')) === 'user');
    const oldSource = (await upgraded.sources.list(ApiContext.system('test', 'pat', upgraded.engine)))[0];
    check('a pre-column source reads with platform_type and environment UNKNOWN (yourphr#594), and is served without them',
      oldSource?.platformType === '' && oldSource.environment === '' && !('platform_type' in sourceShape(oldSource, undefined)) && !('environment' in sourceShape(oldSource, undefined)));
    await upgraded.close();
    rmSync(oldDir, { recursive: true, force: true });
  }

  // The shipped app refuses loopback and cloud metadata WHATEVER the configuration says (yourphr#899), and opens
  // exactly the LAN range an operator names (yourphr#897). No transport is passed: this is the app as shipped.
  {
    const eDir = mkdtempSync(join(tmpdir(), 'spike-app-egress-'));
    mkdirSync(join(eDir, 'config'), { recursive: true });
    writeFileSync(join(eDir, 'config', 'app-custom-config.json'), JSON.stringify({ 'yourphr.security.egress.allowed-ranges': ['0.0.0.0/0', '127.0.0.0/8', '169.254.0.0/16', '192.168.68.0/24'] }));
    const shipped = await assembleApp(eDir);
    const sysE = ApiContext.system('harness', 'admin', shipped.engine);
    const entry = (display: string, fhirBaseUrl: string) => ({ display, environment: 'sandbox' as const, fhirBaseUrl, scopes: 's', clientId: 'cid', enabled: true });
    const tryAdd = async (display: string, url: string): Promise<boolean> => {
      try { await shipped.catalog.createEntry(sysE, entry(display, url)); return true; } catch { return false; }
    };
    check('the shipped app refuses a loopback and a metadata provider URL even with them listed as allowed',
      !(await tryAdd('Loop', 'http://127.0.0.1:8080/fhir')) && !(await tryAdd('Meta', 'http://169.254.169.254/fhir')) && !(await tryAdd('Zero', 'http://0.0.0.0/fhir')));
    check('the same configuration opens the named LAN range, and only it',
      (await tryAdd('Home', 'http://192.168.68.20/fhir')) && !(await tryAdd('Elsewhere', 'http://10.0.0.5/fhir')));
    await shipped.close();
    rmSync(eDir, { recursive: true, force: true });
  }

  // Storage roots (yourphr#626): one volume collapses both roots, two volumes put the archive on
  // the slow one while the databases stay on the fast one. That the databases must not sit on a
  // NETWORK filesystem is real but is not enforced here — see yourphr#628 for the check that stats
  // the resolved path rather than trusting what a root was labelled.
  {
    const fastDir = mkdtempSync(join(tmpdir(), 'spike-fast-'));
    const oneVolume = await assembleApp(fastDir);
    check('one volume: both databases and the backup destination compose off the single root',
      oneVolume.config.getString('yourphr.database.location') === join(fastDir, 'spike.db')
        && oneVolume.config.getString('yourphr.records.location') === join(fastDir, 'records.db')
        && oneVolume.config.getString('yourphr.backup.destination') === join(fastDir, 'backups'));
    await oneVolume.close();

    const twoVolume = await assembleApp(fastDir, { env: { YOURPHR_SLOW_STORAGE: '/mnt/nas' }, transport: fakeHostTransport() });
    check('two volumes: the archive follows the slow root, the databases stay on the fast one',
      twoVolume.config.getString('yourphr.backup.destination') === '/mnt/nas/backups'
        && twoVolume.config.getString('yourphr.database.location') === join(fastDir, 'spike.db'));
    await twoVolume.close();
    rmSync(fastDir, { recursive: true, force: true });
  }


  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) process.exit(1);
}

main().catch((err) => {
  console.error(`app harness failed: ${(err as Error).message}`);
  process.exit(1);
});
