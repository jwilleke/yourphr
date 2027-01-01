import {Component, OnInit, ChangeDetectionStrategy} from '@angular/core';
import {CommonModule} from '@angular/common';
import {FormsModule} from '@angular/forms';
import {RouterModule} from '@angular/router';
import {FastenApiService} from '../../services/fasten-api.service';
import {ProviderCatalogEntry, ProviderCatalogEntryRequest} from '../../models/fasten/provider-catalog';
import {LoadingSpinnerComponent} from '../../components/loading-spinner/loading-spinner.component';
import {AdminBackLinkComponent} from '../../components/admin-back-link/admin-back-link.component';
import {extractErrorFromResponse} from '../../../lib/utils/error_extract';

// Admin Provider Catalog (#310): the admin-only CRUD UI for the connectable-provider catalog that
// patients pick from (#306). The client_secret is write-only — it is never returned by the backend
// and never shown here; the list only reports whether one is stored. Reached from the Admin
// Dashboard; the route is gated by IsAdminAuthGuard and every backend endpoint self-gates on admin.
@Component({
  standalone: true,
  imports: [CommonModule, FormsModule, RouterModule, LoadingSpinnerComponent, AdminBackLinkComponent],
  selector: 'app-provider-catalog-admin',
  changeDetection: ChangeDetectionStrategy.Eager,
  templateUrl: './provider-catalog-admin.component.html',
})
export class ProviderCatalogAdminComponent implements OnInit {
  entries: ProviderCatalogEntry[] = [];
  loading = true;
  errorMsg = '';
  successMsg = '';

  // Inline create/edit form state. editingId === null => creating a new entry.
  showForm = false;
  editingId: string | null = null;
  form: ProviderCatalogEntryRequest = this.blankForm();

  // The JWK Set URL to give an EHR for a private_key_jwt entry (#1050) — served by this app itself.
  // Shown as this page's origin; behind a login proxy that path must be reachable without sign-in.
  // A sandbox (non-production) entry gets the non-production URL: Epic requires a different JWK Set URL for each.
  get jwksUrl(): string {
    return `${window.location.origin}${this.form.environment === 'sandbox' ? '/.well-known/jwks-nonprod.json' : '/.well-known/jwks.json'}`;
  }

  get usesJwks(): boolean {
    return this.form.token_endpoint_auth_method === 'private_key_jwt';
  }

  get clientSecretStatus(): string {
    if (!this.editingId) return 'No secret stored';
    const entry = this.entries.find(e => e.id === this.editingId) ?? this.editingEntry;
    if (!entry) return 'No secret stored';
    const status = entry.client_secret_status;
    if (status?.source === 'environment') return 'From the environment: $' + status.variable + (status.set ? ' (set)' : ' (not set)');
    if (status?.source === 'stored' || (!status && entry.has_client_secret)) return 'Secret stored';
    return 'No secret stored';
  }

  private editingEntry: ProviderCatalogEntry | null = null;

  constructor(private fastenApi: FastenApiService) {}

  ngOnInit(): void {
    this.load();
  }

  // environmentGroups splits the catalog into Production (patient-facing) and Sandbox (admin testing)
  // so the admin sees them separately. An empty/unknown environment counts as production.
  get environmentGroups() {
    return [
      {
        label: 'Production', env: 'production',
        hint: 'Patient-facing — these appear on the Sources page.',
        entries: this.entries.filter(e => (e.environment || 'production') !== 'sandbox'),
      },
      {
        label: 'Sandbox', env: 'sandbox',
        hint: 'Admin-only test providers — these appear on the Sandbox page.',
        entries: this.entries.filter(e => e.environment === 'sandbox'),
      },
    ];
  }

  private blankForm(): ProviderCatalogEntryRequest {
    return {display: '', environment: 'production', api_endpoint_base_url: '', scopes: '', client_id: '', client_secret: '', token_endpoint_auth_method: 'client_secret_basic', platform_type: 'ehr', brand_logo_url: '', enabled: false, authorize_url_override: ''};
  }

  load(): void {
    this.loading = true;
    this.fastenApi.listProviderCatalogEntries().subscribe(
      (entries) => { this.entries = entries || []; },
      (err) => { this.errorMsg = 'Could not load the provider catalog: ' + (extractErrorFromResponse(err) || 'Unknown Error'); this.loading = false; },
      () => { this.loading = false; },
    );
  }

  newEntry(): void {
    this.editingId = null;
    this.form = this.blankForm();
    this.errorMsg = '';
    this.successMsg = '';
    this.showForm = true;
  }

  editEntry(entry: ProviderCatalogEntry): void {
    this.editingId = entry.id || null;
    this.editingEntry = entry;
    // client_secret is intentionally blank — it is never returned; leaving it empty preserves the stored one.
    this.form = {
      display: entry.display,
      environment: entry.environment || 'production',
      api_endpoint_base_url: entry.api_endpoint_base_url,
      scopes: entry.scopes,
      client_id: entry.client_id,
      client_secret: '',
      // 'none' and 'client_secret_basic' are the same rule on the server (secret if stored), shown as one choice.
      token_endpoint_auth_method: entry.token_endpoint_auth_method === 'private_key_jwt' || entry.token_endpoint_auth_method === 'client_secret_required' ? entry.token_endpoint_auth_method : 'client_secret_basic',
      platform_type: entry.platform_type || 'ehr',
      brand_logo_url: entry.brand_logo_url || '',
      enabled: entry.enabled,
      authorize_url_override: entry.authorize_url_override || '',
    };
    this.errorMsg = '';
    this.successMsg = '';
    this.showForm = true;
  }

  cancel(): void {
    this.showForm = false;
    this.editingId = null;
  }

  save(): void {
    this.errorMsg = '';
    this.successMsg = '';
    if (!this.form.display.trim() || !this.form.api_endpoint_base_url.trim() || !this.form.client_id.trim()) {
      this.errorMsg = 'Display name, FHIR base URL, and Client ID are required.';
      return;
    }
    const obs = this.editingId
      ? this.fastenApi.updateProviderCatalogEntry(this.editingId, this.form)
      : this.fastenApi.createProviderCatalogEntry(this.form);
    obs.subscribe(
      () => {
        this.successMsg = this.editingId ? 'Provider updated.' : 'Provider added.';
        this.showForm = false;
        this.editingId = null;
        this.load();
      },
      (err) => { this.errorMsg = 'Save failed: ' + (extractErrorFromResponse(err) || 'Unknown Error'); },
    );
  }

  remove(entry: ProviderCatalogEntry): void {
    if (!entry.id) { return; }
    if (!confirm(`Delete "${entry.display}"? Already-connected sources are unaffected.`)) { return; }
    this.errorMsg = '';
    this.successMsg = '';
    this.fastenApi.deleteProviderCatalogEntry(entry.id).subscribe(
      () => { this.successMsg = 'Provider deleted.'; this.load(); },
      (err) => { this.errorMsg = 'Delete failed: ' + (extractErrorFromResponse(err) || 'Unknown Error'); },
    );
  }
}
