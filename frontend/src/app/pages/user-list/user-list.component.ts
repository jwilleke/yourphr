import { Component, OnInit, TemplateRef, ChangeDetectionStrategy } from '@angular/core';
import { NgbModal } from '@ng-bootstrap/ng-bootstrap';
import { ActivatedRoute, Router } from '@angular/router';
import { User } from '../../models/fasten/user';
import { FastenApiService } from '../../services/fasten-api.service';
import { AccountDetails } from '../../models/fasten/account-details';
import { DateFormatPreferenceService } from '../../services/date-format-preference.service';

@Component({
    selector: 'app-user-list',
    templateUrl: './user-list.component.html',
    styleUrls: ['./user-list.component.scss'],
    changeDetection: ChangeDetectionStrategy.Eager,
    standalone: false
})
export class UserListComponent implements OnInit {
  users: User[] = [];
  loading = false;

  // #511. The generated password is held only long enough to show it — never persisted here, and
  // never fetched again, because the server does not keep the plaintext either.
  resettingUserId: string | null = null;
  resetResult: {username: string, password: string} | null = null;
  copied = false;
  errorMsg = '';
  notice = '';

  // #513. Filtering is client-side over the already-loaded list: this is a family instance, and a
  // server-side query for a household's worth of users would be machinery with nothing to do.
  search = '';
  quickFilter: 'total' | 'admin' = 'total';
  filteredUsers: User[] = [];

  get adminCount(): number {
    return this.users.filter(u => u.role === 'admin').length;
  }

  applyFilters(): void {
    const needle = this.search.trim().toLowerCase();
    this.filteredUsers = this.users.filter(user => {
      if (this.quickFilter === 'admin' && user.role !== 'admin') { return false; }
      if (!needle) { return true; }
      // Name, username and email — the three things an admin actually knows about the person they
      // are looking for.
      return [user.full_name, user.username, user.email]
        .some(field => (field || '').toLowerCase().includes(needle));
    });
  }

  setQuickFilter(filter: 'total' | 'admin'): void {
    // Clicking the active card clears it, so the cards behave like toggles rather than a one-way
    // trip that needs the Clear button to escape.
    this.quickFilter = this.quickFilter === filter ? 'total' : filter;
    this.applyFilters();
  }

  clearFilters(): void {
    this.search = '';
    this.quickFilter = 'total';
    this.applyFilters();
  }

  constructor(
    private fastenApi: FastenApiService,
    private router: Router,
    private route: ActivatedRoute,
    private modalService: NgbModal,
    private dateFormatPreference: DateFormatPreferenceService,
  ) { }

  /** Last sign-in in the admin's Date Format preference; ISO default; "Never" when unset (yourphr#1110). */
  formatLastSignIn(value?: string | null): string {
    if (!value) { return 'Never'; }
    return this.dateFormatPreference.format(value);
  }

  resetPassword(user: User, modal: TemplateRef<any>): void {
    this.errorMsg = '';
    this.copied = false;
    this.resettingUserId = user.id;
    this.fastenApi.adminResetUserPassword(user.id).subscribe({
      next: (result) => {
        this.resettingUserId = null;
        this.resetResult = result;
        this.notice = `Password reset for ${result.username}. Their other sessions have been signed out.`;
        this.modalService.open(modal, {ariaLabelledBy: 'reset-password-title'})
          // Drop the value as soon as the dialog goes away, however it was closed, so it does not
          // linger in component state behind whatever the admin does next.
          .result.finally(() => this.resetResult = null);
      },
      error: (err) => {
        this.resettingUserId = null;
        this.errorMsg = err?.error?.error || 'Could not reset that password. Please try again.';
      },
    });
  }

  // yourphr#919. Which providers the account sees follows the flag; its existing sources do not
  // move, and the server's boot check names any left in the wrong kind of account.
  markingUserId: string | null = null;

  toggleTestAccount(user: User): void {
    this.errorMsg = '';
    const next = !user.is_test;
    this.markingUserId = user.id;
    this.fastenApi.setUserTestAccount(user.username, next).subscribe({
      next: () => {
        this.markingUserId = null;
        user.is_test = next;
        this.notice = next
          ? `${user.username} is now a test account: sandbox providers only.`
          : `${user.username} is now a real account: real providers only.`;
      },
      error: (err) => {
        this.markingUserId = null;
        this.errorMsg = err?.error?.error || 'Could not change that account. Please try again.';
      },
    });
  }

  // yourphr#1109. An admin edits a person's name and email. The list carries only whether an address
  // exists, so the dialog reads the one account's details when it opens — and saves only what changed.
  editingUser: User | null = null;
  editDraft: AccountDetails = {full_name: '', email: ''};
  editOriginal: AccountDetails = {full_name: '', email: ''};
  editLoading = false;
  editSaving = false;
  editError = '';

  editUser(user: User, modal: TemplateRef<any>): void {
    this.errorMsg = '';
    this.notice = '';
    this.editError = '';
    this.editingUser = user;
    this.editLoading = true;
    this.editDraft = {full_name: user.full_name || '', email: ''};
    this.editOriginal = {...this.editDraft};
    this.modalService.open(modal, {ariaLabelledBy: 'edit-user-title'})
      .result.then(() => undefined, () => undefined).finally(() => this.editingUser = null);
    this.fastenApi.getUserDetails(user.username).subscribe({
      next: (details) => {
        this.editDraft = {full_name: details.full_name || '', email: details.email || ''};
        this.editOriginal = {...this.editDraft};
        this.editLoading = false;
      },
      error: (err) => {
        this.editLoading = false;
        this.editError = err?.error?.error || 'Could not load that account. Please close this and try again.';
      },
    });
  }

  saveUserDetails(modal: {close: () => void}): void {
    const user = this.editingUser;
    if (!user) { return; }
    const patch: Partial<AccountDetails> = {};
    const name = this.editDraft.full_name.trim();
    const email = this.editDraft.email.trim();
    if (name !== this.editOriginal.full_name) { patch.full_name = name; }
    if (email !== this.editOriginal.email) { patch.email = email; }
    if (Object.keys(patch).length === 0) {
      modal.close();
      return;
    }
    this.editSaving = true;
    this.editError = '';
    this.fastenApi.updateUserDetails(user.username, patch).subscribe({
      next: (saved) => {
        this.editSaving = false;
        user.full_name = saved.full_name;
        user.has_email = saved.email !== '';
        this.applyFilters();
        this.notice = `Details saved for ${user.username}.`;
        modal.close();
      },
      error: (err) => {
        this.editSaving = false;
        this.editError = err?.error?.error || 'Could not save those details. Please try again.';
      },
    });
  }

  copyPassword(): void {
    if (!this.resetResult?.password) { return; }
    navigator.clipboard?.writeText(this.resetResult.password).then(() => this.copied = true).catch(() => this.copied = false);
  }

  ngOnInit(): void {
    this.loadUsers();
  }

  loadUsers(): void {
    this.loading = true;
    this.fastenApi.getAllUsers().subscribe((users: User[]) => {
      this.users = users;
      this.applyFilters();
      this.loading = false;
    },
      error => {
        console.error('Error loading users:', error);
        this.loading = false;
      });
  }
}
