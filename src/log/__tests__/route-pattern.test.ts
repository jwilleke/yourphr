/**
 * The request log names the route, never the ids in the path (yourphr#909).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ROUTE_PATTERNS, UNMATCHED, routePattern } from '../route-pattern.js';

describe('routePattern', () => {
  it.each([
    // API routes with ids
    ['/api/secure/resource/fhir/src-7f3a/obs-91be', '/api/secure/resource/fhir/:sourceId/:resourceId'],
    ['/api/secure/resource/provenance/src-7f3a/obs-91be', '/api/secure/resource/provenance/:sourceId/:resourceId'],
    ['/api/secure/source/3f1c9a2e/sync', '/api/secure/source/:id/sync'],
    ['/api/secure/source/3f1c9a2e', '/api/secure/source/:id'],
    ['/api/secure/source/3f1c9a2e/export', '/api/secure/source/:id/export'],
    ['/api/secure/users/jane.doe/profile', '/api/secure/users/:username/profile'],
    ['/api/secure/users/jane.doe/password', '/api/secure/users/:username/password'],
    ['/api/secure/account/sessions/sess_abc123', '/api/secure/account/sessions/:id'],
    ['/api/secure/account/devices/dev_42/revoke', '/api/secure/account/devices/:id/revoke'],
    ['/api/secure/account/agent-tokens/tok_42/renew', '/api/secure/account/agent-tokens/:id/renew'],
    ['/api/secure/practitioners/prac-1/history', '/api/secure/practitioners/:id/history'],
    ['/api/secure/records/review/rev-9/confirm', '/api/secure/records/review/:id/confirm'],
    ['/api/secure/notifications/notification_5/dismiss', '/api/secure/notifications/:id/dismiss'],
    ['/api/secure/health/observation/o-1', '/api/secure/health/observation/:id'],
    ['/api/secure/admin/config/reveal/yourphr.mail.smtp.pass', '/api/secure/admin/config/reveal/:key'],
    ['/api/legal/privacy', '/api/legal/:document'],
    // literal routes that a pattern route would otherwise swallow
    ['/api/secure/source/manual', '/api/secure/source/manual'],
    ['/api/secure/source/relay-config', '/api/secure/source/relay-config'],
    ['/api/secure/source/cda-converter/status', '/api/secure/source/cda-converter/status'],
    ['/api/secure/provider-catalog/connectable', '/api/secure/provider-catalog/connectable'],
    ['/api/secure/summary', '/api/secure/summary'],
    ['/api/secure/events/stream', '/api/secure/events/stream'],
    ['/.well-known/jwks.json', '/.well-known/jwks.json'],
    // browser routes the SPA fallback answers, including the OAuth state
    ['/sources/callback/STATE-secret-value', '/sources/callback/:state'],
    ['/desktop/callback/STATE-secret-value', '/desktop/callback/:state'],
    ['/explore/src-7f3a/resource/Observation/obs-91be', '/explore/:source_id/resource/:resource_type/:resource_id'],
    ['/labs/report/src-7f3a/DiagnosticReport/rep-1', '/labs/report/:source_id/:resource_type/:resource_id'],
    ['/dashboard', '/dashboard'],
    ['/', '/'],
    ['/web/explore/src-7f3a', '/explore/:source_id'],
    // static files and anything unknown
    ['/main.526130c23edf92c7.js', '/[asset]'],
    ['/assets/icons/jane-doe-scan.png', '/[asset]'],
    ['/jane-doe-colonoscopy', UNMATCHED],
    ['/api/secure/jane-doe/records', UNMATCHED],
    ['/wp-login.php', UNMATCHED],
    ['[invalid path]', UNMATCHED],
  ])('%s -> %s', (path, pattern) => {
    expect(routePattern(path)).toBe(pattern);
  });
});

/**
 * Drift: every route the server matches, and every browser route, has a pattern in route-pattern.ts.
 * Without this, a route added later would be logged as [unmatched] and a stall would not name it.
 */
describe('route-pattern.ts covers the routes the server and the web app have', () => {
  const server = readFileSync('src/server.ts', 'utf8');
  const app = readFileSync('frontend/src/app/app-routing.module.ts', 'utf8')
    .split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');

  /** Sample paths for a route regex: `([^/]+)` -> `x`, alternations and optional groups expanded. */
  function expand(re: string): string[] {
    let body = re.replace(/^\^/, '').replace(/\$$/, '').replace(/\\\//g, '/');
    body = body.replace(/\(\[\^\/\]\+\)/g, 'x');
    const results: string[] = [];
    const walk = (s: string): void => {
      const opt = /\(\?:([^()]*(?:\([^()]*\))?[^()]*)\)\?/.exec(s);
      if (opt) {
        walk(s.slice(0, opt.index) + s.slice(opt.index + opt[0].length));
        walk(s.slice(0, opt.index) + opt[1] + s.slice(opt.index + opt[0].length));
        return;
      }
      const alt = /\(([^()?]+\|[^()]+)\)/.exec(s);
      if (alt) {
        for (const choice of alt[1]!.split('|')) walk(s.slice(0, alt.index) + choice + s.slice(alt.index + alt[0].length));
        return;
      }
      results.push(s);
    };
    walk(body);
    return results;
  }

  it('covers every literal server path', () => {
    const literals = [...server.matchAll(/url\.pathname\s*===\s*'(\/[^']*)'/g)].map((m) => m[1]!);
    expect(literals.length).toBeGreaterThan(80);
    // /web is the old Go prefix; the server redirects it to / (yourphr#706).
    expect(literals.filter((p) => p !== '/web' && routePattern(p) !== p)).toEqual([]);
  });

  it('covers every server pattern route, and never echoes its variable segments', () => {
    const regexes = new Set<string>();
    for (const line of server.split('\n')) {
      const m = /(\/\^\\\/[^\s]*?\/)(?:\)|\.exec\(url\.pathname\))/.exec(line);
      if (m && line.includes('pathname')) regexes.add(m[1]!);
    }
    expect(regexes.size).toBeGreaterThanOrEqual(20);
    const missing: string[] = [];
    for (const source of regexes) {
      const re = new RegExp(source.slice(1, source.lastIndexOf('/')));
      for (const sample of expand(source.slice(1, source.lastIndexOf('/')))) {
        const probe = sample.replace(/(^|\/)x(?=\/|$)/g, '$1SECRET-ID-77');
        const logged = routePattern(probe);
        if (logged === UNMATCHED || logged.includes('SECRET-ID-77') || !re.test(probe)) missing.push(`${probe} -> ${logged}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('covers every browser route', () => {
    const routes = [...app.matchAll(/path: '([^']*)'/g)].map((m) => m[1]!).filter((r) => r !== '**');
    expect(routes.length).toBeGreaterThan(30);
    const missing = routes
      .map((r) => `/${r}`.replace(/:[A-Za-z_]+/g, 'SECRET-ID-77'))
      .filter((p) => {
        const logged = routePattern(p);
        return logged === UNMATCHED || logged.includes('SECRET-ID-77');
      });
    expect(missing).toEqual([]);
  });
});
