import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ProviderCatalogAdminComponent } from './provider-catalog-admin.component';
import { HttpClient, provideHttpClient, withInterceptorsFromDi, withXhr } from '@angular/common/http';
import { provideHttpClientTesting, HttpTestingController } from '@angular/common/http/testing';
import { RouterTestingModule } from '@angular/router/testing';
import { HTTP_CLIENT_TOKEN } from '../../dependency-injection';

describe('ProviderCatalogAdminComponent', () => {
  let component: ProviderCatalogAdminComponent;
  let fixture: ComponentFixture<ProviderCatalogAdminComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [ProviderCatalogAdminComponent, RouterTestingModule],
      providers: [
        { provide: HTTP_CLIENT_TOKEN, useClass: HttpClient },
        provideHttpClient(withXhr(), withInterceptorsFromDi()),
        provideHttpClientTesting(),
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(ProviderCatalogAdminComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  // Loads the admin catalog on init and renders a row per entry. The secret is never returned —
  // the row reflects has_client_secret only.
  it('loads catalog entries on init and renders them', () => {
    const httpMock = TestBed.inject(HttpTestingController);
    const req = httpMock.expectOne((r) => r.url.endsWith('/secure/provider-catalog') && r.method === 'GET');
    req.flush({ success: true, data: [
      { id: 'a', display: 'Epic (Sandbox)', api_endpoint_base_url: 'https://fhir.epic.com', scopes: 'openid', client_id: 'cid', has_client_secret: false, enabled: false },
    ]});
    // markForCheck(): flush() delivers the response OUTSIDE change detection, and Angular 22's
    // detectChanges() no longer marks the fixture dirty implicitly, so the first pass would
    // render the stale value and the verification pass reports NG0100 (yourphr#482).
    fixture.changeDetectorRef.markForCheck();
    fixture.detectChanges();
    // A SECOND pass: the row views are created by this first one, so their own bindings are
    // evaluated after the parent was already checked — which Angular 22 reports as NG0100 with
    // "the view has been created after its parent ... has been dirty checked". The second pass
    // checks the now-existing rows in a settled tree.
    fixture.detectChanges();

    expect(component.entries.length).toBe(1);
    const html: string = fixture.nativeElement.textContent;
    expect(html).toContain('Epic (Sandbox)');
    expect(html).toContain('https://fhir.epic.com');
  });

  // Required-field validation blocks save (no HTTP call) when the form is empty.
  it('blocks save when required fields are missing', () => {
    const httpMock = TestBed.inject(HttpTestingController);
    httpMock.expectOne((r) => r.url.endsWith('/secure/provider-catalog')).flush({ success: true, data: [] });
    component.newEntry();
    component.save();
    expect(component.errorMsg).toContain('required');
    httpMock.expectNone((r) => r.method === 'POST');
  });

  // #1050: an entry that authenticates with the instance's key shows the JWK Set URL to give the EHR
  // and no secret field — the private key is server configuration and never appears on this page.
  it('a JWKS (private_key_jwt) entry shows the JWK Set URL instead of a secret field', () => {
    const httpMock = TestBed.inject(HttpTestingController);
    httpMock.expectOne((r) => r.url.endsWith('/secure/provider-catalog')).flush({ success: true, data: [] });
    component.editEntry({ id: '1', display: 'Epic Org', api_endpoint_base_url: 'https://fhir.example.org/r4', scopes: 's', client_id: 'cid', token_endpoint_auth_method: 'private_key_jwt', enabled: true });
    fixture.changeDetectorRef.markForCheck();
    fixture.detectChanges();
    expect(component.usesJwks).toBeTrue();
    expect(component.form.token_endpoint_auth_method).toBe('private_key_jwt');
    expect(fixture.nativeElement.textContent).toContain('/.well-known/jwks.json');
    expect(fixture.nativeElement.querySelector('#pc-client-secret')).toBeNull();
  });

  // Epic requires a different JWK Set URL for non-production and production (#1050).
  it('a Sandbox JWKS entry shows the non-production JWK Set URL, a Production one the production URL', () => {
    const httpMock = TestBed.inject(HttpTestingController);
    httpMock.expectOne((r) => r.url.endsWith('/secure/provider-catalog')).flush({ success: true, data: [] });
    component.editEntry({ id: '1', display: 'Epic Org', environment: 'sandbox', api_endpoint_base_url: 'https://fhir.example.org/r4', scopes: 's', client_id: 'cid', token_endpoint_auth_method: 'private_key_jwt', enabled: true });
    expect(component.jwksUrl.endsWith('/.well-known/jwks-nonprod.json')).toBeTrue();
    component.form.environment = 'production';
    expect(component.jwksUrl.endsWith('/.well-known/jwks.json')).toBeTrue();
  });
  it('shows where the client secret comes from and keeps a required-secret setting when editing', () => {
    const httpMock = TestBed.inject(HttpTestingController);
    httpMock.expectOne((r) => r.url.endsWith('/secure/provider-catalog')).flush({ success: true, data: [] });
    const base = { id: '1', display: 'Test Hospital', api_endpoint_base_url: 'https://fhir.example.org/r4', scopes: 's', client_id: 'cid', enabled: true };
    const status = () => (fixture.nativeElement as HTMLElement).querySelector('[data-testid="client-secret-status"]')?.textContent?.trim();
    const render = () => { fixture.changeDetectorRef.markForCheck(); fixture.detectChanges(); };

    component.newEntry();
    render();
    expect(status()).toBe('No secret stored');

    component.editEntry({ ...base, has_client_secret: false, client_secret_status: { source: 'none' }, token_endpoint_auth_method: 'client_secret_required' });
    render();
    expect(status()).toBe('No secret stored');
    expect(component.form.token_endpoint_auth_method).toBe('client_secret_required');

    component.editEntry({ ...base, has_client_secret: true, client_secret_status: { source: 'stored' } });
    render();
    expect(status()).toBe('Secret stored');

    component.editEntry({ ...base, has_client_secret: true, client_secret_status: { source: 'environment', variable: 'YOURPHR_TEST_CLIENT_SECRET', set: true } });
    render();
    expect(status()).toBe('From the environment: $YOURPHR_TEST_CLIENT_SECRET (set)');
    expect(component.form.client_secret).toBe('');

    component.editEntry({ ...base, has_client_secret: true, client_secret_status: { source: 'environment', variable: 'YOURPHR_TEST_CLIENT_SECRET', set: false } });
    render();
    expect(status()).toBe('From the environment: $YOURPHR_TEST_CLIENT_SECRET (not set)');
  });
});
