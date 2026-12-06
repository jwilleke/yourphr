import {Component, OnInit, TemplateRef, ChangeDetectionStrategy} from '@angular/core';
import {NgbModal} from '@ng-bootstrap/ng-bootstrap';
import {Router} from '@angular/router';
import {AuthService} from '../../services/auth.service';
import {FastenApiService} from '../../services/fasten-api.service';
import {AccountUser} from '../../models/fasten/account-user';
import {AccessEvent} from '../../models/fasten/access-event';
import {AccountSession} from '../../models/fasten/account-session';
import {LegalConsentStatus} from '../../models/fasten/legal-consent';
import {DateFormatPreferenceService} from '../../services/date-format-preference.service';
import {DATE_FORMAT_OPTIONS, DEFAULT_DATE_FORMAT, formatSourceDate} from '../../../lib/utils/source-date-format';

// Account Profile — the system *user account* (login/identity/lifecycle), distinct from the medical
// "Patient Profile" (the FHIR Patient record). Includes PP/ToS consent grant/revoke (#427).
@Component({
  selector: 'app-account-profile',
  templateUrl: './account-profile.component.html',
  styleUrls: ['./account-profile.component.scss'],
  changeDetection: ChangeDetectionStrategy.Eager,
  standalone: false,
})
export class AccountProfileComponent implements OnInit {
  loading = {page: false, delete: false};
  user: AccountUser = {};

  // Edit-details form state (yourphr#1109): the person's own name and email.
  editingDetails = false;
  details = {full_name: '', email: ''};
  detailsSaving = false;
  detailsError = '';
  detailsSaved = false;

  // Change-password form state.
  pw = {current: '', next: '', confirm: ''};
  pwError = '';
  pwSuccess = false;
  pwSubmitting = false;

  // Access log (#563): the complete, unedited record of who accessed this account's records.
  accessLog: AccessEvent[] = [];
  accessLogLoading = false;
  accessLogError = '';
  /** Trimming (yourphr#507): asked once before it happens, then what it did. */
  confirmingTrim = false;
  trimming = false;
  trimResult = '';

  // Signed-in sessions (yourphr#814): the server keeps one record per session, so each can be ended alone.
  sessions: AccountSession[] = [];
  sessionsLoading = false;
  sessionsError = '';
  /** The id of the session being ended, so only its button spins. */
  endingSessionId = '';

  // Legal consent (#427)
  legalConsent: LegalConsentStatus | null = null;
  legalConsentLoading = false;
  legalConsentError = '';
  legalConsentMsg = '';
  legalConsentBusy = false;
  /** Active opt-in must be unchecked by default before grant. */
  legalOptInChecked = false;

  // Display preferences: the Date Format, kept on the account (PUT /secure/account/preferences).
  readonly dateFormatOptions = DATE_FORMAT_OPTIONS;
  /** What the source can send — each previewed in the chosen format, at its own precision. */
  readonly dateFormatSamples = [
    {label: 'Date', value: '2026-11-29'},
    {label: 'Date and time', value: '2026-11-29T09:56:00-05:00'},
    {label: 'Month only', value: '2026-11'},
    {label: 'Year only', value: '2026'},
  ];
  dateFormat = DEFAULT_DATE_FORMAT;
  dateFormatSaving = false;
  dateFormatMsg = '';
  dateFormatError = '';

  constructor(
    private fastenApi: FastenApiService,
    private modalService: NgbModal,
    private authService: AuthService,
    private router: Router,
    private dateFormatPreference: DateFormatPreferenceService,
  ) {}

  ngOnInit(): void {
    this.loading.page = true;
    this.fastenApi.getCurrentUser().subscribe({
      next: (u) => {
        this.user = u || {};
        this.dateFormat = this.user.preferences?.date_format || DEFAULT_DATE_FORMAT;
        this.dateFormatPreference.set(this.user.preferences?.date_format || '');
        this.loading.page = false;
      },
      error: () => {
        this.loading.page = false;
      },
    });
    this.loadLegalConsent();
    this.loadAccessLog();
    this.loadSessions();
  }

  startEditDetails(): void {
    this.details = {full_name: this.user.full_name || '', email: this.user.email || ''};
    this.detailsError = '';
    this.detailsSaved = false;
    this.editingDetails = true;
  }

  cancelEditDetails(): void {
    this.editingDetails = false;
    this.detailsError = '';
  }

  // Saves only what changed, so an untouched field is never rewritten. The server has the last word
  // on the email (format, and that no other account already uses it); its message is shown as given.
  saveDetails(): void {
    const patch: {full_name?: string; email?: string} = {};
    const name = this.details.full_name.trim();
    const email = this.details.email.trim();
    if (name !== (this.user.full_name || '')) { patch.full_name = name; }
    if (email !== (this.user.email || '')) { patch.email = email; }
    if (Object.keys(patch).length === 0) {
      this.editingDetails = false;
      return;
    }
    this.detailsSaving = true;
    this.detailsError = '';
    this.fastenApi.updateAccountProfile(patch).subscribe({
      next: (saved) => {
        this.user = {...this.user, full_name: saved.full_name, email: saved.email};
        this.detailsSaving = false;
        this.editingDetails = false;
        this.detailsSaved = true;
      },
      error: (err) => {
        this.detailsSaving = false;
        this.detailsError = err?.error?.error || 'Could not save your details. Please try again.';
      },
    });
  }

  loadSessions(): void {
    this.sessionsLoading = true;
    this.sessionsError = '';
    this.fastenApi.getSessions().subscribe({
      next: (sessions) => {
        this.sessions = sessions || [];
        this.sessionsLoading = false;
      },
      error: () => {
        this.sessionsError = 'Could not load your signed-in sessions.';
        this.sessionsLoading = false;
      },
    });
  }

  // Ends one session on the server. Ending the one this browser is using is a sign-out, so it goes the
  // same way as "Sign out everywhere": clear the local token and show the sign-in page. Ending another
  // leaves this browser signed in and refreshes the list.
  endSession(session: AccountSession): void {
    this.sessionsError = '';
    this.endingSessionId = session.id;
    this.fastenApi.endSession(session.id).subscribe({
      next: () => {
        this.endingSessionId = '';
        if (session.current) {
          this.authService.Logout().finally(() => this.router.navigateByUrl('/auth/signin'));
          return;
        }
        this.loadSessions();
      },
      error: (err) => {
        this.endingSessionId = '';
        this.sessionsError = err?.error?.error || 'Could not end that session. Please try again.';
      },
    });
  }

  /** A sample source value as cards would show it with the format picked in the select (not yet saved). */
  previewDate(value: string): string {
    return formatSourceDate(value, this.dateFormat);
  }

  /** Last sign-in in the person's Date Format preference; ISO default; "Never" when unset (yourphr#1110). */
  formatLastSignIn(value?: string | null): string {
    if (!value) { return 'Never'; }
    return formatSourceDate(value, this.dateFormat);
  }

  saveDateFormat(): void {
    this.dateFormatMsg = '';
    this.dateFormatError = '';
    this.dateFormatSaving = true;
    this.fastenApi.setDateFormatPreference(this.dateFormat).subscribe({
      next: (stored) => {
        this.dateFormatSaving = false;
        this.dateFormatPreference.set(stored);
        this.user = {...this.user, preferences: {...(this.user.preferences || {}), date_format: stored}};
        this.dateFormatMsg = 'Date format saved.';
      },
      error: (err) => {
        this.dateFormatSaving = false;
        this.dateFormatError = err?.error?.error || 'Could not save the date format.';
      },
    });
  }

  loadAccessLog(): void {
    this.accessLogLoading = true;
    this.accessLogError = '';
    this.fastenApi.getAccessLog().subscribe({
      next: (events) => {
        this.accessLog = events || [];
        this.accessLogLoading = false;
      },
      error: () => {
        this.accessLogError = 'Could not load the access log.';
        this.accessLogLoading = false;
      },
    });
  }

  trimAccessLog(): void {
    this.trimming = true;
    this.fastenApi.trimAccessLog().subscribe({
      next: (r) => {
        this.trimming = false;
        this.confirmingTrim = false;
        this.trimResult = r.removed === 0
          ? `Nothing older than ${r.before} to remove.`
          : `Removed ${r.removed} ${r.removed === 1 ? 'entry' : 'entries'} from before ${r.before}.`;
        this.loadAccessLog();
      },
      error: () => {
        this.trimming = false;
        this.confirmingTrim = false;
        this.trimResult = 'Could not trim the access log.';
      },
    });
  }

  loadLegalConsent(): void {
    this.legalConsentLoading = true;
    this.legalConsentError = '';
    this.fastenApi.getLegalConsent().subscribe({
      next: (s) => {
        this.legalConsent = s;
        this.legalOptInChecked = false;
        this.legalConsentLoading = false;
      },
      error: () => {
        this.legalConsentError = 'Could not load privacy consent status.';
        this.legalConsentLoading = false;
      },
    });
  }

  grantLegalConsent(): void {
    this.legalConsentError = '';
    this.legalConsentMsg = '';
    if (!this.legalOptInChecked) {
      this.legalConsentError = 'Check the box to confirm you have read and agree before continuing.';
      return;
    }
    this.legalConsentBusy = true;
    this.fastenApi.grantLegalConsent().subscribe({
      next: (s) => {
        this.legalConsent = s;
        this.legalOptInChecked = false;
        this.legalConsentMsg = 'Consent saved. You can connect medical sources when a provider is available.';
        this.legalConsentBusy = false;
      },
      error: (err) => {
        this.legalConsentError = err?.error?.error || 'Could not save consent.';
        this.legalConsentBusy = false;
      },
    });
  }

  revokeLegalConsent(): void {
    this.legalConsentError = '';
    this.legalConsentMsg = '';
    this.legalConsentBusy = true;
    this.fastenApi.revokeLegalConsent().subscribe({
      next: (s) => {
        this.legalConsent = {
          accepted: false,
          accepted_at: '',
          privacy_policy_url: s.privacy_policy_url || this.legalConsent?.privacy_policy_url || '/privacy',
          terms_of_service_url: s.terms_of_service_url || this.legalConsent?.terms_of_service_url || '/terms',
        };
        const n = s.medicare_sources_disconnected ?? 0;
        this.legalConsentMsg = n > 0
          ? `Consent revoked. Disconnected ${n} Medicare source(s) (tokens cleared; imported records kept). New Medicare connections are blocked until you agree again.`
          : 'Consent revoked. New Medicare connections are blocked until you agree again.';
        this.legalOptInChecked = false;
        this.legalConsentBusy = false;
      },
      error: (err) => {
        this.legalConsentError = err?.error?.error || 'Could not revoke consent.';
        this.legalConsentBusy = false;
      },
    });
  }

  // Initials avatar fallback (no uploaded photo yet — Phase 3).
  get initials(): string {
    const src = (this.user.full_name || this.user.username || '').trim();
    const parts = src.split(/\s+/).filter(Boolean);
    if (parts.length === 0) return '?';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  }

  signOutSubmitting = false;
  signOutError = '';

  changePassword(): void {
    this.pwError = '';
    this.pwSuccess = false;
    if (!this.pw.current || !this.pw.next) {
      this.pwError = 'Please fill in all fields.';
      return;
    }
    if (this.pw.next !== this.pw.confirm) {
      this.pwError = 'The new passwords do not match.';
      return;
    }
    this.pwSubmitting = true;
    this.fastenApi.changePassword(this.pw.current, this.pw.next).subscribe({
      next: () => {
        this.pwSubmitting = false;
        this.pwSuccess = true;
        this.pw = {current: '', next: '', confirm: ''};
      },
      error: (err) => {
        this.pwSubmitting = false;
        this.pwError = err?.error?.error || 'Could not change your password. Please try again.';
      },
    });
  }

  // #508. Ends every session for this account, this browser included — so the only sensible thing
  // afterwards is to send the user to the sign-in page.
  signOutEverywhere(): void {
    this.signOutError = '';
    this.signOutSubmitting = true;
    this.fastenApi.signOutEverywhere().subscribe({
      next: () => {
        this.signOutSubmitting = false;
        // Clear the local token too: the server has already invalidated it, and leaving it in place
        // means the next request 401s instead of showing the sign-in page.
        this.authService.Logout().finally(() => this.router.navigateByUrl('/auth/signin'));
      },
      error: (err) => {
        this.signOutSubmitting = false;
        this.signOutError = err?.error?.error || 'Could not sign out your other sessions. Please try again.';
      },
    });
  }

  openDeleteModal(content: TemplateRef<any>): void {
    this.modalService.open(content, {ariaLabelledBy: 'delete-account-title'});
  }

  deleteAccount(): void {
    this.loading.delete = true;
    this.fastenApi.deleteAccount().subscribe({
      next: () => {
        this.loading.delete = false;
      },
      error: () => {
        this.loading.delete = false;
      },
    });
  }
}
