import {ComponentFixture, TestBed} from '@angular/core/testing';
import {RouterTestingModule} from '@angular/router/testing';
import {of, throwError} from 'rxjs';

import {AdminDashboardComponent} from './admin-dashboard.component';
import {FastenApiService} from '../../services/fasten-api.service';
import {RelayConfig, RelayStatus} from '../../models/fasten/relay-config';
import {InstanceSettings} from '../../models/fasten/instance-settings';

// A fully-configured relay: both URLs set explicitly, secret present.
const READY_RELAY: RelayConfig = {
  callback_url: 'https://relay.example.org/callback',
  configured: true,
  ready: true,
  public_url: {value: 'https://relay.example.org', source: 'configured', config_key: 'yourphr.relay.public-url'},
  poll_url: {value: 'http://yourphr-relay.yourphr.svc:8080', source: 'configured', config_key: 'yourphr.relay.url'},
  secret: {value: '', source: 'configured', config_key: 'yourphr.relay.secret', env_var: 'YOURPHR_RELAY_SECRET'},
};

// Nothing configured: everything fell back to the project default and no secret is set.
const DEFAULTED_RELAY: RelayConfig = {
  callback_url: 'https://relay.nerdsbythehour.com/callback',
  configured: false,
  ready: false,
  public_url: {value: 'https://relay.nerdsbythehour.com', source: 'default', config_key: 'yourphr.relay.public-url'},
  poll_url: {value: 'https://relay.nerdsbythehour.com', source: 'default', config_key: 'yourphr.relay.url'},
  secret: {value: '', source: 'unset', config_key: 'yourphr.relay.secret', env_var: 'YOURPHR_RELAY_SECRET'},
};

const EMPTY_INSTANCE: InstanceSettings = {name: '', contact_email: '', contact_url: ''};
const SAMPLE_INSTANCE: InstanceSettings = {
  name: 'Hosted Ops',
  contact_email: 'ops@example.org',
  contact_url: 'https://example.org/help',
};

function setup(
  relay: any,
  opts: {
    relayFail?: boolean;
    relayStatus?: RelayStatus;
    relayStatusFail?: boolean;
    instance?: InstanceSettings;
    instanceFail?: boolean;
    backupHealth?: {ok: boolean; summary: string; last_error?: string; schedule_enabled?: boolean; consecutive_failures?: number; failing_stale?: boolean};
    dbFail?: boolean;
  } = {},
): ComponentFixture<AdminDashboardComponent> {
  TestBed.resetTestingModule();
  const instance = opts.instance ?? EMPTY_INSTANCE;
  const health = opts.backupHealth ?? {
    ok: true,
    schedule_enabled: false,
    consecutive_failures: 0,
    failing_stale: false,
    summary: 'Scheduled backups disabled',
  };
  TestBed.configureTestingModule({
    imports: [AdminDashboardComponent, RouterTestingModule],
    providers: [{
      provide: FastenApiService,
      useValue: {
        getRelayConfig: () => opts.relayFail ? throwError(() => new Error('boom')) : of(relay),
        getRelayStatus: () => opts.relayStatusFail
          ? throwError(() => new Error('boom'))
          : of(opts.relayStatus ?? {smart_providers: 0, ready: relay?.ready ?? false, health: null, warning: null}),
        getInstanceSettings: () => opts.instanceFail ? throwError(() => new Error('boom')) : of(instance),
        setInstanceSettings: (s: InstanceSettings) => of(s),
        getMailStatus: () => of({enabled: true, provider: 'smtp', from: 'phr@example.org', destination: 'relay.example.org:587 (STARTTLS required)', problems: []}),
        sendTestMail: () => of({sent: true, provider: 'smtp', destination: 'relay.example.org:587 (STARTTLS required)'}),
        getDatabaseInfo: () => opts.dbFail
          ? throwError(() => new Error('boom'))
          : of({backup_health: health}),
        getNotifications: () => of([]),
        dismissNotification: () => of(true),
        dismissAllNotifications: () => of(0),
        getAdminMetrics: () => of({
          scrape_enabled: false,
          scrape_path: '/metrics',
          scrape_note: 'test',
          process: {jobs_total: {}, resources_total: {}, duration_count: 0, duration_sum_seconds: 0},
          recent_jobs: [],
        }),
      },
    }],
  });
  const fixture = TestBed.createComponent(AdminDashboardComponent);
  fixture.detectChanges();
  // Second pass so @if cards (Instance form after load) bind ngModel values into inputs.
  fixture.detectChanges();
  return fixture;
}

// Clicks the relay card header to toggle it. The card is collapsed by default, so any test that
// asserts on its CONTENT has to open it first.
function expandRelay(fixture: ComponentFixture<AdminDashboardComponent>): void {
  const header = fixture.nativeElement.querySelector('[aria-controls="relay-card-body"]');
  expect(header).withContext('relay card header should be present').not.toBeNull();
  header.click();
  fixture.detectChanges();
}

describe('AdminDashboardComponent', () => {
  it('should create', () => {
    expect(setup(READY_RELAY).componentInstance).toBeTruthy();
  });

  // Regression guard: the cards are routerLinks; without RouterModule they render as dead <a> with no
  // href (the bug Jim hit). Assert each admin card link resolves to a real href.
  it('renders working router links for every admin card', () => {
    const fixture = setup(READY_RELAY);
    const hrefs = Array.from(fixture.nativeElement.querySelectorAll('a[href]')).map((a: any) => a.getAttribute('href'));
    expect(hrefs).not.toContain('/admin/sandbox'); // yourphr#919: a test account's Sources page now
    expect(hrefs).toContain('/admin/users');
    expect(hrefs).toContain('/admin/provider-catalog');
    expect(hrefs).toContain('/admin/logs');
    expect(hrefs).toContain('/admin/database');
  });

  it('shows backup health badge on the Database card', () => {
    const fixture = setup(READY_RELAY, {
      backupHealth: {
        ok: false,
        schedule_enabled: true,
        consecutive_failures: 3,
        failing_stale: true,
        summary: 'Scheduled backup failing',
        last_error: 'destination outside allowed roots',
      },
    });
    const text = fixture.nativeElement.textContent;
    expect(text).toContain('Scheduled backup failing');
    expect(fixture.componentInstance.backupHealth?.ok).toBeFalse();
  });

  it('shows the Instance card with loaded operator contact', () => {
    const fixture = setup(READY_RELAY, {instance: SAMPLE_INSTANCE});
    const text = fixture.nativeElement.textContent;
    expect(text).toContain('Instance');
    expect(text).toContain('Operator name');
    expect(fixture.componentInstance.instance.name).toBe('Hosted Ops');
    expect(fixture.componentInstance.instance.contact_email).toBe('ops@example.org');
    expect(fixture.nativeElement.querySelector('#operatorEmail')).withContext('email input').not.toBeNull();
  });

  it('saves instance settings from the card', () => {
    const fixture = setup(READY_RELAY, {instance: SAMPLE_INSTANCE});
    const api = TestBed.inject(FastenApiService) as any;
    spyOn(api, 'setInstanceSettings').and.returnValue(of({
      name: 'New Name',
      contact_email: 'new@example.org',
      contact_url: '',
    }));
    fixture.componentInstance.instance.name = 'New Name';
    fixture.componentInstance.instance.contact_email = 'new@example.org';
    fixture.componentInstance.instance.contact_url = '';
    fixture.componentInstance.saveInstance();
    // markForCheck(): the fields above and saveInstance()'s result are set straight on the
    // instance, outside change detection. Angular 22's detectChanges() no longer marks the fixture
    // dirty implicitly, so the first pass renders the old name and the verification pass reports
    // NG0100 (yourphr#482).
    fixture.changeDetectorRef.markForCheck();
    fixture.detectChanges();
    expect(api.setInstanceSettings).toHaveBeenCalled();
    expect(fixture.componentInstance.instanceSaved).toBeTrue();
    expect(fixture.componentInstance.instance.name).toBe('New Name');
  });

  // #402: the callback URL is what the operator must register with each FHIR vendor, so it has to
  // be visible verbatim.
  it('shows the effective callback URL once expanded', () => {
    const fixture = setup(READY_RELAY);
    expandRelay(fixture);
    expect(fixture.nativeElement.textContent).toContain('https://relay.example.org/callback');
  });

  // The whole point of #402: a value that silently fell back must NOT look like a configured one.
  it('flags defaulted values as not using your configuration', () => {
    const fixture = setup(DEFAULTED_RELAY);
    expandRelay(fixture);
    const text = fixture.nativeElement.textContent;
    expect(text).toContain('built-in default');
    expect(text).toContain('NOT in use');
  });

  // The status badge must be readable WITHOUT expanding — collapsing must never hide the one
  // signal that tells you something is wrong.
  it('shows the Not ready badge while still collapsed', () => {
    const fixture = setup(DEFAULTED_RELAY);
    expect(fixture.componentInstance.relayExpanded).toBeFalse();
    expect(fixture.nativeElement.textContent).toContain('Not ready');
  });

  it('names the variable to set when no relay secret is configured', () => {
    const fixture = setup(DEFAULTED_RELAY);
    expandRelay(fixture);
    expect(fixture.nativeElement.textContent).toContain('YOURPHR_RELAY_SECRET');
  });

  // #870: the card sent operators to set YOURPHR_RELAY_URL / YOURPHR_RELAY_PUBLIC_URL, which v3 does not
  // read. The addresses are settings, so the card names the setting; only the secret names a variable.
  it('names the Configuration setting, not an environment variable, for the two relay addresses', () => {
    const fixture = setup(READY_RELAY);
    expandRelay(fixture);
    const text = fixture.nativeElement.textContent;
    expect(text).toContain('yourphr.relay.public-url');
    expect(text).toContain('yourphr.relay.url');
    expect(text).toContain('Admin → Configuration');
    expect(text).toContain('YOURPHR_RELAY_SECRET');
    expect(text).not.toContain('YOURPHR_RELAY_URL');
    expect(text).not.toContain('YOURPHR_RELAY_PUBLIC_URL');
  });

  it('collapses by default and toggles open and shut', () => {
    const fixture = setup(READY_RELAY);
    // Collapsed: the detail table is not in the DOM at all.
    expect(fixture.nativeElement.querySelector('#relay-card-body')).toBeNull();

    expandRelay(fixture);
    expect(fixture.nativeElement.querySelector('#relay-card-body')).not.toBeNull();

    expandRelay(fixture); // toggle shut again
    expect(fixture.nativeElement.querySelector('#relay-card-body')).toBeNull();
  });

  // The secret must never be rendered, even though the backend reports its presence.
  it('never renders a secret value, even when expanded', () => {
    const withSecret = {...READY_RELAY, secret: {...READY_RELAY.secret, value: 'super-secret-value'}};
    const fixture = setup(withSecret);
    expandRelay(fixture);
    expect(fixture.nativeElement.textContent).not.toContain('super-secret-value');
  });

  // A relay-config failure must not take the whole admin dashboard down with it.
  it('still renders the admin cards when the relay lookup fails', () => {
    const fixture = setup(null, {relayFail: true});
    expandRelay(fixture);
    const text = fixture.nativeElement.textContent;
    expect(text).toContain('Could not load the relay configuration');
    const hrefs = Array.from(fixture.nativeElement.querySelectorAll('a[href]')).map((a: any) => a.getAttribute('href'));
    expect(hrefs).toContain('/admin/database');
  });
  // #870: the relay warning shows whether or not the card is expanded.
  describe('relay readiness warning (#870)', () => {
    it('warns, naming the settings, when providers are enabled but no relay is configured', () => {
      const fixture = setup(DEFAULTED_RELAY, {relayStatus: {
        smart_providers: 2, ready: false, health: null,
        warning: {code: 'relay_not_configured', message: 'm', missing: ['yourphr.relay.public-url', 'yourphr.relay.url', 'YOURPHR_RELAY_SECRET']},
      }});
      const warning = fixture.nativeElement.querySelector('#relay-warning');
      expect(warning).withContext('visible while the card is collapsed').not.toBeNull();
      expect(warning.querySelector('.alert-danger')).not.toBeNull();
      expect(warning.textContent).toContain('No SMART relay is configured');
      expect(warning.textContent).toContain('2 provider(s)');
      expect(warning.textContent).toContain('yourphr.relay.public-url');
      expect(warning.textContent).toContain('yourphr.relay.url');
      expect(warning.textContent).toContain('YOURPHR_RELAY_SECRET');
    });

    it('warns and badges Unreachable when the relay is configured but its health check fails', () => {
      const fixture = setup(READY_RELAY, {relayStatus: {
        smart_providers: 1, ready: true,
        health: {ok: false, url: 'http://yourphr-relay.yourphr.svc:8080', error: 'connect ECONNREFUSED'},
        warning: {code: 'relay_unreachable', message: 'm'},
      }});
      const warning = fixture.nativeElement.querySelector('#relay-warning');
      expect(warning.querySelector('.alert-warning')).not.toBeNull();
      expect(warning.textContent).toContain('The SMART relay is not answering');
      expect(warning.textContent).toContain('http://yourphr-relay.yourphr.svc:8080');
      expect(warning.textContent).toContain('connect ECONNREFUSED');
      expect(fixture.nativeElement.querySelector('[aria-controls="relay-card-body"] .badge').textContent).toContain('Unreachable');
    });

    it('shows nothing when the relay is healthy', () => {
      const fixture = setup(READY_RELAY, {relayStatus: {smart_providers: 1, ready: true, health: {ok: true, url: 'x', status: 200}, warning: null}});
      expect(fixture.nativeElement.querySelector('#relay-warning')).toBeNull();
      expect(fixture.nativeElement.querySelector('[aria-controls="relay-card-body"] .badge').textContent).toContain('Ready');
    });

    it('shows nothing, and keeps the dashboard, when the status lookup fails', () => {
      const fixture = setup(READY_RELAY, {relayStatusFail: true});
      expect(fixture.nativeElement.querySelector('#relay-warning')).toBeNull();
      expect(fixture.nativeElement.textContent).toContain('SMART OAuth Relay');
    });
  });
});
