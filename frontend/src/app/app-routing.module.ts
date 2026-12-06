import { CommonModule } from "@angular/common";
import { NgModule } from "@angular/core";
import { BrowserModule } from "@angular/platform-browser";
import { RouterModule, Routes } from "@angular/router";
import { environment } from '../environments/environment';
import { IsAdminAuthGuard } from './auth-guards/is-admin-auth-guard';
import { IsAuthenticatedAuthGuard } from './auth-guards/is-authenticated-auth-guard';
import { EncryptionStatusGuard } from './auth-guards/encryption-status.guard';
import { AuthSigninComponent } from './pages/auth-signin/auth-signin.component';
import { DemoEntryComponent } from './pages/demo-entry/demo-entry.component';
import { MaintenanceComponent } from './pages/maintenance/maintenance.component';
import { AuthSignupWizardComponent } from './pages/auth-signup-wizard/auth-signup-wizard.component';
import { AuthSignupComponent } from './pages/auth-signup/auth-signup.component';
import { BackgroundJobsComponent } from './pages/background-jobs/background-jobs.component';
import { DashboardComponent } from './pages/dashboard/dashboard.component';
import { DesktopCallbackComponent } from './pages/desktop-callback/desktop-callback.component';
import { ExploreComponent } from './pages/explore/explore.component';
import { MedicalHistoryComponent } from './pages/medical-history/medical-history.component';
import { CurrentMedicationsComponent } from './pages/current-medications/current-medications.component';
import { AllergiesComponent } from './pages/allergies/allergies.component';
import { ImmunizationsComponent } from './pages/immunizations/immunizations.component';
import { MedicalConcernsComponent } from './pages/medical-concerns/medical-concerns.component';
import { AccountProfileComponent } from './pages/account-profile/account-profile.component';
import { AttributionsComponent } from './pages/attributions/attributions.component';
import { ContactComponent } from './pages/contact/contact.component';
import { LegalDocumentComponent } from './pages/legal-document/legal-document.component';
import { ProceduresComponent } from './pages/procedures/procedures.component';
import { AdminDashboardComponent } from './pages/admin-dashboard/admin-dashboard.component';
import { AdminDatabaseComponent } from './pages/admin-database/admin-database.component';
import { AdminConfigComponent } from './pages/admin-config/admin-config.component';
import { ProviderCatalogAdminComponent } from './pages/provider-catalog-admin/provider-catalog-admin.component';
import { ServerLogsComponent } from './pages/server-logs/server-logs.component';
import { MedicalSourcesComponent } from './pages/medical-sources/medical-sources.component';
import { PatientProfileComponent } from './pages/patient-profile/patient-profile.component';
import { SocialHistoryComponent } from './pages/social-history/social-history.component';
import { ReportLabsComponent } from './pages/report-labs/report-labs.component';
import { PatientEntryComponent } from './pages/patient-entry/patient-entry.component';
import { RecordsReviewComponent } from './pages/records-review/records-review.component';
import { ResourceDetailComponent } from './pages/resource-detail/resource-detail.component';
import { SourceDetailComponent } from './pages/source-detail/source-detail.component';
import { UserCreateComponent } from './pages/user-create/user-create.component';
import { UserListComponent } from './pages/user-list/user-list.component';
import { PractitionerListComponent } from './pages/practitioner-list/practitioner-list.component';
import { PractitionerCreateComponent } from './pages/practitioner-create/practitioner-create.component';
import { PractitionerViewComponent } from './pages/practitioner-view/practitioner-view.component';
import { PractitionerEditPageComponent } from './pages/practitioner-edit/practitioner-edit.component';
import { PractitionerHistoryComponent } from "./pages/practitioner-history/practitioner-history.component";
import { SettingsComponent } from './pages/settings/settings.component';
import { GetEncryptionKeyWizardComponent } from './pages/get-encryption-key-wizard/get-encryption-key-wizard.component';
import { SetupEncryptionKeyComponent } from './pages/setup-encryption-key/setup-encryption-key.component';
import { HealthComponent } from './pages/health/health.component';

const routes: Routes = [
  { path: 'auth/signup/wizard', component: AuthSignupWizardComponent },

  // Deep-link demo entrances (#517). No auth guard: signing in is what they DO. Inert on an
  // ordinary install — the endpoints refuse unless demo mode is on, and the visitor lands on the
  // sign-in page.
  { path: 'demo', component: DemoEntryComponent, data: { asAdmin: false } },
  { path: 'demo-admin', component: DemoEntryComponent, data: { asAdmin: true } },

  // Maintenance mode (#714): no guard — the server's 503 is what brings anyone here.
  { path: 'maintenance', component: MaintenanceComponent },

  { path: 'auth/signin', component: AuthSigninComponent, canActivate: [ EncryptionStatusGuard ] },
  { path: 'auth/signin/callback/:idp_type', component: AuthSigninComponent },
  { path: 'auth/signup', component: AuthSignupComponent, canActivate: [ EncryptionStatusGuard ] },
  { path: 'auth/signup/callback/:idp_type', component: AuthSignupComponent },

  { path: 'encryption-key/wizard', component: GetEncryptionKeyWizardComponent },
  { path: 'encryption-key/wizard-restore', component: SetupEncryptionKeyComponent },

  { path: '', redirectTo: '/dashboard', pathMatch: 'full' },
  { path: 'dashboard', component: DashboardComponent, canActivate: [ IsAuthenticatedAuthGuard ] },

  //explore page will replace source/* pages
  { path: 'explore', component: ExploreComponent, canActivate: [ IsAuthenticatedAuthGuard ] },
  { path: 'explore/:source_id', component: SourceDetailComponent, canActivate: [ IsAuthenticatedAuthGuard ] },
  { path: 'explore/:source_id/resource/:resource_id', component: ResourceDetailComponent, canActivate: [ IsAuthenticatedAuthGuard ] },
  { path: 'explore/:source_id/resource/:resource_type/:resource_id', component: ResourceDetailComponent, canActivate: [ IsAuthenticatedAuthGuard ] },

  { path: 'sources', component: MedicalSourcesComponent, canActivate: [ IsAuthenticatedAuthGuard ] },
  { path: 'sources/callback/:state', component: MedicalSourcesComponent, canActivate: [ IsAuthenticatedAuthGuard ] },
  // Patient-generated data (#313) — home vitals, allergies and medications, which do save
  { path: 'resource/add', component: PatientEntryComponent, canActivate: [ IsAuthenticatedAuthGuard ] },
  // What you wrote that is kept but not yet part of your chart (#762).
  { path: 'records/review', component: RecordsReviewComponent, canActivate: [ IsAuthenticatedAuthGuard ] },

  { path: 'desktop/callback/:state', component: DesktopCallbackComponent, canActivate: [ IsAuthenticatedAuthGuard ] },

  { path: 'background-jobs', component: BackgroundJobsComponent, canActivate: [ IsAuthenticatedAuthGuard ] },
  { path: 'patient-profile', component: PatientProfileComponent, canActivate: [ IsAuthenticatedAuthGuard ] },
  { path: 'medical-history', component: MedicalHistoryComponent, canActivate: [ IsAuthenticatedAuthGuard ] },
  { path: 'account-profile', component: AccountProfileComponent, canActivate: [ IsAuthenticatedAuthGuard ] },
  // Third-party API/product notices (CMS Blue Button first) — docs/Attributions.md (#428)
  { path: 'attributions', component: AttributionsComponent, canActivate: [ IsAuthenticatedAuthGuard ] },
  // Contact details for this instance, from the Admin Instance card via /api/instance/public (#454).
  // Deliberately NOT auth-guarded: the footer renders on the sign-in page, and someone who cannot
  // get into their account is exactly who needs to reach the operator. The endpoint is public too.
  { path: 'contact', component: ContactComponent },
  // This instance's legal documents (#463). Unguarded for the same reason as /contact, plus one
  // more: someone deciding whether to sign up must be able to read the terms first.
  { path: 'privacy', component: LegalDocumentComponent, data: { kind: 'privacy' } },
  { path: 'terms', component: LegalDocumentComponent, data: { kind: 'terms' } },
  { path: 'medications', component: CurrentMedicationsComponent, canActivate: [ IsAuthenticatedAuthGuard ] },
  { path: 'allergies', component: AllergiesComponent, canActivate: [ IsAuthenticatedAuthGuard ] },
  { path: 'immunizations', component: ImmunizationsComponent, canActivate: [ IsAuthenticatedAuthGuard ] },
  { path: 'medical-concerns', component: MedicalConcernsComponent, canActivate: [ IsAuthenticatedAuthGuard ] },
  // Clinical & Social History Findings — US Core SDOH (#1113).
  { path: 'social-history', component: SocialHistoryComponent, canActivate: [ IsAuthenticatedAuthGuard ] },
  { path: 'procedures', component: ProceduresComponent, canActivate: [ IsAuthenticatedAuthGuard ] },
  { path: 'admin', component: AdminDashboardComponent, canActivate: [ IsAuthenticatedAuthGuard, IsAdminAuthGuard ] },
  { path: 'admin/provider-catalog', component: ProviderCatalogAdminComponent, canActivate: [ IsAuthenticatedAuthGuard, IsAdminAuthGuard ] },
  { path: 'admin/logs', component: ServerLogsComponent, canActivate: [ IsAuthenticatedAuthGuard, IsAdminAuthGuard ] },
  { path: 'admin/database', component: AdminDatabaseComponent, canActivate: [ IsAuthenticatedAuthGuard, IsAdminAuthGuard ] },
  // Every setting, what it is set to, and whether the operator set it (#458).
  { path: 'admin/config', component: AdminConfigComponent, canActivate: [ IsAuthenticatedAuthGuard, IsAdminAuthGuard ] },
  { path: 'labs', component: ReportLabsComponent, canActivate: [ IsAuthenticatedAuthGuard ] },
  { path: 'labs/report/:source_id/:resource_type/:resource_id', component: ReportLabsComponent, canActivate: [ IsAuthenticatedAuthGuard ] },
  { path: 'health', component: HealthComponent, canActivate: [ IsAuthenticatedAuthGuard ] },

  // Admin-only UI lives under /admin (#904, a rule). The old paths redirect so bookmarks keep working.
  { path: 'admin/users', component: UserListComponent, canActivate: [ IsAuthenticatedAuthGuard, IsAdminAuthGuard ] },
  { path: 'admin/users/new', component: UserCreateComponent, canActivate: [ IsAuthenticatedAuthGuard, IsAdminAuthGuard ] },
  { path: 'users', redirectTo: 'admin/users', pathMatch: 'full' },
  { path: 'users/new', redirectTo: 'admin/users/new', pathMatch: 'full' },
  // yourphr#919: sandbox testing is a test account's Sources page now, not an admin page.
  { path: 'admin/sandbox', redirectTo: 'sources', pathMatch: 'full' },
  { path: 'sandbox', redirectTo: 'sources', pathMatch: 'full' },

  { path: 'practitioners', component: PractitionerListComponent, canActivate: [ IsAuthenticatedAuthGuard ] },
  { path: 'practitioners/new', component: PractitionerCreateComponent, canActivate: [ IsAuthenticatedAuthGuard ] },
  { path: 'practitioners/view/:id', component: PractitionerViewComponent, canActivate: [ IsAuthenticatedAuthGuard ] },
  { path: 'practitioners/edit/:id', component: PractitionerEditPageComponent, canActivate: [ IsAuthenticatedAuthGuard ] },
  { path: 'practitioner-history/:id', component: PractitionerHistoryComponent, canActivate: [ IsAuthenticatedAuthGuard ] },

  { path: 'settings', component: SettingsComponent, canActivate: [ IsAuthenticatedAuthGuard] },

  // { path: 'general-pages', loadChildren: () => import('./general-pages/general-pages.module').then(m => m.GeneralPagesModule) },
  // { path: 'ui-elements', loadChildren: () => import('./ui-elements/ui-elements.module').then(m => m.UiElementsModule) },
  // { path: 'form', loadChildren: () => import('./form/form.module').then(m => m.FormModule) },
  // { path: 'charts', loadChildren: () => import('./charts/charts.module').then(m => m.ChartsDemoModule) },
  // { path: 'tables', loadChildren: () => import('./tables/tables.module').then(m => m.TablesModule) },
  { path: '**', redirectTo: 'dashboard' },
];

@NgModule({
  imports: [
    RouterModule.forRoot(routes,  {useHash: environment.environment_desktop}),
    CommonModule,
    BrowserModule,
  ],
  exports: [RouterModule]
})
export class AppRoutingModule {}
