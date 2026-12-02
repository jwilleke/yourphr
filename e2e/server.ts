/**
 * The E2E backend (yourphr#610): one spike, booted the way the image boots it, serving the BUILT
 * Angular app, with a synthetic household and the fake FHIR provider. No PHI anywhere: the data
 * directory is a fresh temp dir, the accounts are invented, the records are the fake's.
 *
 * Playwright starts this as its webServer; it prints the admin bootstrap password into
 * e2e/.admin-pass (0600, gitignored) for the admin journeys.
 *
 *   SPIKE_E2E_WEB_DIR   the built Angular bundle (default /tmp/spike-web — what the audit uses)
 *   SPIKE_E2E_PORT      default 18111
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assembleApp } from '../src/app.js';
import { ApiContext } from '../src/framework/ApiContext.js';
import { startFakeProvider, listenFake } from '../scripts/lib/fake-provider.js';
import { fakeHostTransport } from '../scripts/lib/fake-hosts.js';
import { ADMIN_PASS_FILE, E2E_DIR, E2E_NOTE_PASS, E2E_NOTE_USER, E2E_PASS, E2E_PORT, E2E_PW_PASS, E2E_PW_USER, E2E_RESET_PASS, E2E_RESET_USER, E2E_TEST_PASS, E2E_TEST_USER, E2E_USER } from './constants.js';

const webDir = process.env['SPIKE_E2E_WEB_DIR'] ?? '/tmp/spike-web';
if (!existsSync(join(webDir, 'index.html'))) {
  console.error(`[e2e] no built Angular app at ${webDir} (index.html missing). Set SPIKE_E2E_WEB_DIR to the bundle — the image holds it at /opt/yourphr/web.`);
  process.exit(78);
}

const dir = mkdtempSync(join(tmpdir(), 'spike-e2e-'));
// Agent tokens are off by default and the Settings screen hides itself when they are (yourphr#719).
// Written BEFORE the app assembles: AgentTokensManager reads its policy once, at initialize, so a
// set() afterwards would leave the screen offering a mint the manager refuses.
mkdirSync(join(dir, 'config'), { recursive: true });
// No converter address (yourphr#785): the shipped default now points at yourphr-cda-converter, and this
// instance has none, so 07-upload's "a server with no converter says so" journey clears it, as
// app-tests does, to keep covering the not-configured path the page must explain before an upload.
// Passkeys (yourphr#876) are tied to the base URL's host, and WebAuthn refuses an IP address, so the
// instance names itself localhost; journey 22 drives the browser there rather than at 127.0.0.1.
writeFileSync(join(dir, 'config', 'app-custom-config.json'), JSON.stringify({ 'yourphr.auth.agent-token.enabled': true, 'yourphr.cda-converter.url': '', 'yourphr.application.base-url': `http://localhost:${E2E_PORT}` }, null, 2));
const fake = startFakeProvider('tok');
const fakeBase = await listenFake(fake);

const app = await assembleApp(dir, {
  env: {
    YOURPHR_DATABASE_ENCRYPTION_KEY: 'e2e-at-rest-key',
    YOURPHR_BACKUP_ENCRYPTION_KEY: 'e2e-backup-key',
    // Connected devices (yourphr#808): on here so journey 21 can drive the Settings screen and the device API.
    YOURPHR_DEVICES_ENABLED: 'true',
    // Signs the passkey rows (yourphr#876); a real instance generates its own into .env at start.
    YOURPHR_CREDENTIALS_KEY: 'e2e-credentials-key',
  },
  webDir,
  version: 'e2e',
  // The fake provider is a `.test` name reached through a transport passed in code (yourphr#899); no switch on the guard.
  transport: fakeHostTransport(),
  seeds: [{ display: 'Fake Regional Health', environment: 'sandbox', fhirBaseUrl: fakeBase, scopes: 'patient/Condition.read patient/MedicationStatement.read', clientId: 'fake-cid', enabled: true }],
});
writeFileSync(ADMIN_PASS_FILE, readFileSync(app.bootstrapPasswordFile!, 'utf8'), { mode: 0o600 });

// The household: a member with a connected, synced source; one who will change a password; one
// whose password the admin resets.
const seed = ApiContext.system('e2e-seed', 'admin', app.engine);
await app.users.createUser(seed, E2E_USER, E2E_PASS);
await app.users.createUser(seed, E2E_PW_USER, E2E_PW_PASS);
await app.users.createUser(seed, E2E_RESET_USER, E2E_RESET_PASS);
await app.users.createUser(seed, E2E_NOTE_USER, E2E_NOTE_PASS);
await app.users.createUser(seed, E2E_TEST_USER, E2E_TEST_PASS, 'user', { isTest: true });
await app.users.setConsent(ApiContext.system('e2e-seed', E2E_TEST_USER, app.engine), new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'));
await app.engine.managers.notifications.createNotification({ title: 'No backup in over 26 hours', message: 'Synthetic notice for the banner journey.', level: 'error', targetUsers: [E2E_NOTE_USER] });
await app.users.setConsent(ApiContext.system('e2e-seed', E2E_USER, app.engine), new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'));
await app.sources.add(ApiContext.system('e2e-seed', E2E_USER, app.engine), {
  userId: E2E_USER, display: 'Fake Regional Health', fhirBaseUrl: fakeBase, tokenUrl: `${fakeBase}/token`, clientId: 'fake-cid',
  patient: 'pa', resourceTypes: ['Condition', 'MedicationStatement', 'Patient'], accessToken: 'tok', refreshToken: '', expiresAt: 99_999_999,
  platformType: 'ehr', environment: 'production', // a production source for the member's Explore page; the catalog seed stays a sandbox entry, for the test account
});
await app.syncNow(1_000_000);

// A practitioner the member typed in themselves (yourphr#683), so the Address book has one that is
// theirs to delete (yourphr#771). A provider's would be refused, which is the point of the rule.
await app.engine.managers.records.savePatientRecord(ApiContext.system('e2e-seed', E2E_USER, app.engine), {
  resourceType: 'Practitioner',
  id: 'e2e-practitioner-1',
  name: [{ text: 'Dr Ada Handentered' }],
} as never);
// A practitioner with one encounter that names them (yourphr#690), so the practitioner's history
// page has something to show — the empty state alone proves nothing about the page.
await app.engine.managers.records.savePatientRecord(ApiContext.system('e2e-seed', E2E_USER, app.engine), {
  resourceType: 'Practitioner',
  id: 'e2e-practitioner-2',
  name: [{ text: 'Dr Linus Seeded' }],
} as never);
await app.engine.managers.records.savePatientRecord(ApiContext.system('e2e-seed', E2E_USER, app.engine), {
  resourceType: 'Encounter',
  id: 'e2e-encounter-1',
  status: 'finished',
  class: { system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode', code: 'AMB', display: 'ambulatory' },
  type: [{ text: 'Synthetic annual check-up' }],
  period: { start: '2026-03-14T09:00:00Z', end: '2026-03-14T09:30:00Z' },
  participant: [{ individual: { reference: 'Practitioner/e2e-practitioner-2', display: 'Dr Linus Seeded' } }],
} as never);
// One allergy and one immunization with real codes (yourphr#690), so the allergies and immunizations
// pages are asserted legible — a person reads "Peanut" and "Influenza", not a SNOMED or CVX number.
await app.engine.managers.records.savePatientRecord(ApiContext.system('e2e-seed', E2E_USER, app.engine), {
  resourceType: 'AllergyIntolerance',
  id: 'e2e-allergy-1',
  clinicalStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical', code: 'active' }] },
  verificationStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-verification', code: 'confirmed' }] },
  category: ['food'],
  criticality: 'high',
  code: { coding: [{ system: 'http://snomed.info/sct', code: '256349002', display: 'Peanut' }], text: 'Peanut' },
  recordedDate: '2025-06-01',
  reaction: [{ manifestation: [{ coding: [{ system: 'http://snomed.info/sct', code: '247472004', display: 'Hives' }], text: 'Hives' }] }],
} as never);
await app.engine.managers.records.savePatientRecord(ApiContext.system('e2e-seed', E2E_USER, app.engine), {
  resourceType: 'Immunization',
  id: 'e2e-immunization-1',
  status: 'completed',
  vaccineCode: { coding: [{ system: 'http://hl7.org/fhir/sid/cvx', code: '140', display: 'Influenza, seasonal, injectable, preservative free' }] },
  occurrenceDateTime: '2025-10-01',
} as never);
// A DICOM image and a PDF (yourphr#690), from the frontend's own synthetic fixtures — the RUBO viewer
// demo image and a sample PDF — so a record whose content is a document is asserted to render.
for (const fixture of ['exampleDicom', 'examplePdf']) {
  const binary = JSON.parse(readFileSync(join(E2E_DIR, '..', 'frontend', 'src', 'lib', 'fixtures', 'r4', 'resources', 'binary', `${fixture}.json`), 'utf8')) as Record<string, unknown>;
  await app.engine.managers.records.savePatientRecord(ApiContext.system('e2e-seed', E2E_USER, app.engine), { ...binary, id: `e2e-${fixture.toLowerCase()}` } as never);
}
app.config.set('yourphr.backup.destination', join(dir, 'backups'));

await new Promise<void>((resolve) => app.server.listen(E2E_PORT, '127.0.0.1', resolve));
console.log(`[e2e] spike listening on http://127.0.0.1:${E2E_PORT}; data in ${dir}; web ${webDir}`);

const stop = async (): Promise<void> => { fake.close(); await app.close(); process.exit(0); };
process.on('SIGTERM', () => { void stop(); });
process.on('SIGINT', () => { void stop(); });
