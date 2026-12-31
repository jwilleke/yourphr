/**
 * The route pattern a request is logged under (yourphr#909).
 *
 * The request log, the slow-request warning, the event-loop stall warning and the 500 line name the
 * ROUTE, never the raw path: `/api/secure/resource/fhir/:sourceId/:resourceId`, not the source and
 * record ids a person asked for. Raw paths carry record, source, user, device and session ids, and
 * the browser's own routes carry them too (`/explore/:source_id/resource/:resource_id`), plus the
 * OAuth `state` on the callback pages. A log that outlives the pod (the file logger of yourphr#893)
 * would otherwise keep a list of which records were read.
 *
 * The route table below mirrors the matchers in src/server.ts (`url.pathname === '…'`,
 * `url.pathname.match(/…/)`, `….exec(url.pathname)`) and the Angular routes in
 * frontend/src/app/app-routing.module.ts. A unit test reads both files and fails when a route is
 * added there without a pattern here, so the table cannot drift silently. A path that matches
 * nothing — a scanner's probe, a typo — is logged as `[unmatched]`, never echoed.
 */

/** Server routes with no variable segment. */
const SERVER_ROUTES = [
  '/.well-known/jwks.json',
  '/.well-known/jwks-nonprod.json',
  '/api/auth/demo-signin',
  '/api/auth/demo-signin/admin',
  '/api/auth/logout',
  '/api/auth/passkey/options',
  '/api/auth/passkey/verify',
  '/api/auth/signin',
  '/api/auth/signup',
  '/api/device/claim',
  '/api/device/token',
  '/api/health',
  '/api/instance/public',
  '/api/secure/account/access-log',
  '/api/secure/account/access-log/trim',
  '/api/secure/account/agent-tokens',
  '/api/secure/account/devices',
  '/api/secure/account/email',
  '/api/secure/account/legal-consent',
  '/api/secure/account/legal-consent/grant',
  '/api/secure/account/legal-consent/revoke',
  '/api/secure/account/me',
  '/api/secure/account/passkeys',
  '/api/secure/account/passkeys/confirm-options',
  '/api/secure/account/passkeys/register-options',
  '/api/secure/account/password',
  '/api/secure/account/preferences',
  '/api/secure/account/profile',
  '/api/secure/account/sessions',
  '/api/secure/account/sign-in-methods',
  '/api/secure/account/sign-out-everywhere',
  '/api/secure/admin/backup',
  '/api/secure/admin/catalog',
  '/api/secure/admin/config',
  '/api/secure/admin/database',
  '/api/secure/admin/database/backup',
  '/api/secure/admin/database/backup/download',
  '/api/secure/admin/database/backup/test',
  '/api/secure/admin/database/browse',
  '/api/secure/admin/database/restore',
  '/api/secure/admin/database/schedule',
  '/api/secure/admin/database/search-index',
  '/api/secure/admin/instance',
  '/api/secure/admin/log-level',
  '/api/secure/admin/logs',
  '/api/secure/admin/mail',
  '/api/secure/admin/mail/test',
  '/api/secure/admin/metrics',
  '/api/secure/admin/relay-status',
  '/api/secure/admin/users',
  '/api/secure/allergies/classified',
  '/api/secure/conditions/reconciled',
  '/api/secure/devices',
  '/api/secure/events/stream',
  '/api/secure/glossary/code',
  '/api/secure/health/bundle',
  '/api/secure/health/metrics',
  '/api/secure/health/samples',
  '/api/secure/health/series',
  '/api/secure/health/sync-state',
  '/api/secure/immunizations/classified',
  '/api/secure/instance',
  '/api/secure/jobs',
  '/api/secure/jobs/error',
  '/api/secure/lookups/npi',
  '/api/secure/medications/reconciled',
  '/api/secure/notifications',
  '/api/secure/notifications/dismiss-all',
  '/api/secure/practitioners',
  '/api/secure/provider-catalog',
  '/api/secure/provider-catalog/connectable',
  '/api/secure/query',
  '/api/secure/records/identities',
  '/api/secure/records/review',
  '/api/secure/resource/fhir',
  '/api/secure/resource/patient-entry',
  '/api/secure/resources/recent',
  '/api/secure/resources/search',
  '/api/secure/search',
  '/api/secure/social-history/findings',
  '/api/secure/source',
  '/api/secure/source/cda-converter/status',
  '/api/secure/source/manual',
  '/api/secure/source/relay-config',
  '/api/secure/summary',
  '/api/secure/summary/ips',
  '/api/secure/user/favorites',
  '/api/secure/users',
  '/api/version',
  '/healthz',
] as const;

/**
 * Server routes with a variable segment: the matcher's regex and the pattern logged for it. A
 * segment the regex fixes to a word (`sync`, `dismiss`) stays that word; a `([^/]+)` becomes a
 * named placeholder.
 */
const SERVER_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/^\/api\/legal\/([^/]+)$/, '/api/legal/:document'],
  [/^\/api\/secure\/notifications\/([^/]+)\/dismiss$/, '/api/secure/notifications/:id/dismiss'],
  [/^\/api\/secure\/account\/passkeys\/([^/]+)$/, '/api/secure/account/passkeys/:id'],
  [/^\/api\/secure\/account\/sessions\/([^/]+)$/, '/api/secure/account/sessions/:id'],
  [/^\/api\/secure\/account\/devices\/([^/]+)\/(extend|resume|revoke)$/, '/api/secure/account/devices/:id/$2'],
  [/^\/api\/secure\/account\/agent-tokens\/([^/]+)\/(renew|revoke)$/, '/api/secure/account/agent-tokens/:id/$2'],
  [/^\/api\/secure\/health\/observation\/([^/]+)$/, '/api/secure/health/observation/:id'],
  [/^\/api\/secure\/users\/([^/]+)\/(password|test|profile)$/, '/api/secure/users/:username/$2'],
  [/^\/api\/secure\/provider-catalog\/([^/]+)\/(authorize|connect)$/, '/api/secure/provider-catalog/:id/$2'],
  [/^\/api\/secure\/provider-catalog\/([^/]+)$/, '/api/secure/provider-catalog/:id'],
  [/^\/api\/secure\/source\/([^/]+)$/, '/api/secure/source/:id'],
  [/^\/api\/secure\/source\/([^/]+)\/(summary|sync|disconnect|remove-data|export|reconnect|debug-probe|debug-documents)$/, '/api/secure/source/:id/$2'],
  [/^\/api\/secure\/resource\/provenance\/([^/]+)\/([^/]+)$/, '/api/secure/resource/provenance/:sourceId/:resourceId'],
  [/^\/api\/secure\/admin\/config\/reveal\/([^/]+)$/, '/api/secure/admin/config/reveal/:key'],
  [/^\/api\/secure\/admin\/config\/([^/]+)$/, '/api/secure/admin/config/:key'],
  [/^\/api\/secure\/resource\/graph\/([^/]+)$/, '/api/secure/resource/graph/:graphType'],
  [/^\/api\/secure\/records\/identities\/([^/]+)$/, '/api/secure/records/identities/:id'],
  [/^\/api\/secure\/records\/review\/([^/]+)\/confirm$/, '/api/secure/records/review/:id/confirm'],
  [/^\/api\/secure\/records\/review\/([^/]+)$/, '/api/secure/records/review/:id'],
  [/^\/api\/secure\/practitioners\/([^/]+)\/history$/, '/api/secure/practitioners/:id/history'],
  [/^\/api\/secure\/practitioners\/([^/]+)$/, '/api/secure/practitioners/:id'],
  [/^\/api\/secure\/resource\/patient-entry\/([^/]+)\/([^/]+)$/, '/api/secure/resource/patient-entry/:resourceType/:id'],
  [/^\/api\/secure\/resource\/fhir\/([^/]+)\/([^/]+)$/, '/api/secure/resource/fhir/:sourceId/:resourceId'],
];

/**
 * Browser routes the Angular app owns. The server answers them with index.html (the SPA fallback),
 * so they reach the request log as page loads. `:` segments are the ids the page reads from the URL.
 */
const APP_ROUTES = [
  '',
  'account-profile',
  'admin',
  'admin/config',
  'admin/database',
  'admin/logs',
  'admin/provider-catalog',
  'admin/sandbox',
  'admin/users',
  'admin/users/new',
  'allergies',
  'attributions',
  'auth/signin',
  'auth/signup',
  'auth/signup/wizard',
  'background-jobs',
  'contact',
  'dashboard',
  'demo',
  'demo-admin',
  'encryption-key/wizard',
  'encryption-key/wizard-restore',
  'explore',
  'health',
  'immunizations',
  'labs',
  'maintenance',
  'medical-concerns',
  'medical-history',
  'medications',
  'patient-profile',
  'practitioners',
  'practitioners/new',
  'privacy',
  'procedures',
  'records/review',
  'resource/add',
  'sandbox',
  'settings',
  'social-history',
  'sources',
  'terms',
  'users',
  'users/new',
] as const;

const APP_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/^\/auth\/signin\/callback\/([^/]+)$/, '/auth/signin/callback/:idp_type'],
  [/^\/auth\/signup\/callback\/([^/]+)$/, '/auth/signup/callback/:idp_type'],
  [/^\/desktop\/callback\/([^/]+)$/, '/desktop/callback/:state'],
  [/^\/explore\/([^/]+)$/, '/explore/:source_id'],
  [/^\/explore\/([^/]+)\/resource\/([^/]+)$/, '/explore/:source_id/resource/:resource_id'],
  [/^\/explore\/([^/]+)\/resource\/([^/]+)\/([^/]+)$/, '/explore/:source_id/resource/:resource_type/:resource_id'],
  [/^\/labs\/report\/([^/]+)\/([^/]+)\/([^/]+)$/, '/labs/report/:source_id/:resource_type/:resource_id'],
  [/^\/practitioner-history\/([^/]+)$/, '/practitioner-history/:id'],
  [/^\/practitioners\/edit\/([^/]+)$/, '/practitioners/edit/:id'],
  [/^\/practitioners\/view\/([^/]+)$/, '/practitioners/view/:id'],
  [/^\/sources\/callback\/([^/]+)$/, '/sources/callback/:state'],
];

/**
 * The built Angular bundle: scripts, styles, fonts, images. Those names are build output, but a
 * request for any other file is whatever the caller put in the URL, so every asset is logged as
 * `/[asset]` rather than by name.
 */
const ASSET = /\.(?:js|mjs|css|map|ico|png|jpe?g|gif|svg|webp|avif|woff2?|ttf|otf|eot|json|webmanifest|txt|wasm)$/i;

const EXACT = new Set<string>([...SERVER_ROUTES, ...APP_ROUTES.map((r) => `/${r}`)]);

export const UNMATCHED = '[unmatched]';

/**
 * The pattern to log for a request path (already without its query string). Never returns a
 * variable segment of the input.
 */
export function routePattern(pathname: string): string {
  // The Go stack served the app under /web/ (yourphr#706); the server redirects those to the root.
  let path = pathname;
  if (path === '/web') path = '/';
  else if (path.startsWith('/web/')) path = path.slice('/web'.length);

  if (EXACT.has(path)) return path;
  for (const [re, pattern] of SERVER_PATTERNS) {
    const m = re.exec(path);
    if (m) return pattern.replace(/\$(\d)/g, (_, n: string) => m[Number(n)] ?? '');
  }
  for (const [re, pattern] of APP_PATTERNS) if (re.test(path)) return pattern;
  if (!path.startsWith('/api/') && ASSET.test(path)) return '/[asset]';
  return UNMATCHED;
}

/** Exposed for the drift test: every pattern this module can log. */
export const ROUTE_PATTERNS = {
  exact: [...EXACT],
  server: SERVER_PATTERNS,
  app: APP_PATTERNS,
};
