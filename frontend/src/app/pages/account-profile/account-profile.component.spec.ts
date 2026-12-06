import {ComponentFixture, TestBed} from '@angular/core/testing';
import {CommonModule} from '@angular/common';
import {FormsModule} from '@angular/forms';
import {of, throwError} from 'rxjs';
import {RouterTestingModule} from '@angular/router/testing';

import {AccountProfileComponent} from './account-profile.component';
import {FastenApiService} from '../../services/fasten-api.service';
import {AuthService} from '../../services/auth.service';
import {DateFormatPreferenceService} from '../../services/date-format-preference.service';
import {ReportHeaderComponent} from 'src/app/components/report-header/report-header.component';

describe('AccountProfileComponent', () => {
  let component: AccountProfileComponent;
  let fixture: ComponentFixture<AccountProfileComponent>;
  let api: jasmine.SpyObj<FastenApiService>;
  let auth: jasmine.SpyObj<AuthService>;

  beforeEach(async () => {
    api = jasmine.createSpyObj('FastenApiService', [
      'getCurrentUser', 'deleteAccount', 'getSummary', 'getResources', 'changePassword',
      'getLegalConsent', 'grantLegalConsent', 'revokeLegalConsent', 'signOutEverywhere',
      'getAccessLog', 'trimAccessLog', 'setDateFormatPreference', 'getSessions', 'endSession', 'updateAccountProfile',
    ]);
    api.signOutEverywhere.and.returnValue(of(true));
    api.getAccessLog.and.returnValue(of([]));
    api.getSessions.and.returnValue(of([
      {id: 'sid-this', created_at: '2026-12-04T10:00:00.000Z', last_seen_at: '2026-12-04T11:00:00.000Z', expires_at: '2026-12-04T22:00:00.000Z', current: true},
      {id: 'sid-other', created_at: '2026-12-03T10:00:00.000Z', last_seen_at: '2026-12-03T11:00:00.000Z', expires_at: '2026-12-04T22:00:00.000Z', current: false},
    ]));
    api.endSession.and.returnValue(of(true));
    // "Sign out everywhere" (#508) clears the local token after the server revokes it, so the
    // component now depends on AuthService. Stubbed rather than real — the real one wants an HTTP
    // client token that this TestBed does not provide.
    auth = jasmine.createSpyObj('AuthService', ['Logout']);
    auth.Logout.and.returnValue(Promise.resolve());
    api.getCurrentUser.and.returnValue(of({username: 'jim', full_name: 'Jim Willeke', email: 'jim@example.com', role: 'admin'}));
    api.deleteAccount.and.returnValue(of(true));
    api.changePassword.and.returnValue(of(true));
    api.getLegalConsent.and.returnValue(of({
      accepted: false,
      privacy_policy_url: 'https://yourphr.org/privacy.html',
      terms_of_service_url: 'https://yourphr.org/terms.html',
    }));
    api.grantLegalConsent.and.returnValue(of({
      accepted: true,
      accepted_at: '2026-07-31T12:00:00Z',
      privacy_policy_url: 'https://yourphr.org/privacy.html',
      terms_of_service_url: 'https://yourphr.org/terms.html',
    }));
    api.revokeLegalConsent.and.returnValue(of({
      accepted: false,
      privacy_policy_url: 'https://yourphr.org/privacy.html',
      terms_of_service_url: 'https://yourphr.org/terms.html',
      medicare_sources_disconnected: 0,
    }));
    // ReportHeaderComponent (rendered via <report-header>) calls these on init.
    api.getSummary.and.returnValue(of({sources: []} as any));
    api.getResources.and.returnValue(of([]));

    await TestBed.configureTestingModule({
      declarations: [AccountProfileComponent, ReportHeaderComponent],
      imports: [CommonModule, FormsModule, RouterTestingModule],
      providers: [
        {provide: FastenApiService, useValue: api},
        {provide: AuthService, useValue: auth},
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(AccountProfileComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('creates and loads the current user', () => {
    expect(component).toBeTruthy();
    expect(api.getCurrentUser).toHaveBeenCalled();
    expect(component.user.username).toBe('jim');
    expect(component.loading.page).toBeFalse();
  });

  // yourphr#1110: missing last_login is "Never"; a stored ISO timestamp follows the Date Format preference.
  it('shows Never when the account has no last sign-in', () => {
    const text = (fixture.nativeElement as HTMLElement).textContent || '';
    expect(text).toContain('Never');
  });

  it('shows last sign-in in the Date Format preference and the sign-in count', () => {
    api.getCurrentUser.and.returnValue(of({
      username: 'jim', full_name: 'Jim Willeke', email: 'jim@example.com', role: 'admin',
      last_login: '2026-08-12T10:00:00Z', login_count: 47, preferences: {date_format: ''},
    }));
    component.ngOnInit();
    fixture.detectChanges();
    const text = (fixture.nativeElement as HTMLElement).textContent || '';
    expect(text).toContain('2026-08-12T10:00:00Z');
    expect(text).toContain('47');
    expect(text).not.toContain('Never');
  });

  describe('Date Format preference', () => {
    const previews = () => Array.from(fixture.nativeElement.querySelectorAll('#dateFormatPreview .date-preview') as NodeListOf<HTMLElement>).map((e) => e.textContent!.trim());

    it('defaults to ISO yyyy-MM-dd when the account has never chosen, and previews dates exactly as sent', () => {
      expect(component.dateFormat).toBe('yyyy-MM-dd');
      expect(fixture.nativeElement.querySelector('#dateFormat')).toBeTruthy();
      expect(previews()).toEqual(['2026-11-29', '2026-11-29T09:56:00-05:00', '2026-11', '2026']);
    });

    it('offers the ngdpbase choices', () => {
      expect(component.dateFormatOptions.map((o) => o.value)).toEqual(['auto', 'MM/dd/yyyy', 'dd/MM/yyyy', 'dd.MM.yyyy', 'yyyy/MM/dd', 'yyyy-MM-dd', 'yyyy-MM-dd HH:mm']);
    });

    it('live-previews a choice without inventing precision: year and month stay as sent, the time keeps its offset', () => {
      component.dateFormat = 'MM/dd/yyyy';
      fixture.detectChanges();
      expect(previews()).toEqual(['11/29/2026', '11/29/2026 09:56:00-05:00', '2026-11', '2026']);
    });

    it('saves to the account and applies it to cards', () => {
      api.setDateFormatPreference.and.returnValue(of('dd.MM.yyyy'));
      const prefs = TestBed.inject(DateFormatPreferenceService);
      component.dateFormat = 'dd.MM.yyyy';
      component.saveDateFormat();
      expect(api.setDateFormatPreference).toHaveBeenCalledWith('dd.MM.yyyy');
      expect(prefs.current).toBe('dd.MM.yyyy');
      expect(component.dateFormatMsg).toContain('saved');
    });

    it('shows the server refusal and keeps the stored value', () => {
      api.setDateFormatPreference.and.returnValue(throwError(() => ({error: {error: 'not a date format'}})));
      const prefs = TestBed.inject(DateFormatPreferenceService);
      component.dateFormat = 'MM/dd/yyyy';
      component.saveDateFormat();
      expect(component.dateFormatError).toBe('not a date format');
      expect(prefs.current).toBe('');
    });

    it("reads the account's stored choice", async () => {
      api.getCurrentUser.and.returnValue(of({username: 'jim', preferences: {date_format: 'dd/MM/yyyy'}}));
      component.ngOnInit();
      expect(component.dateFormat).toBe('dd/MM/yyyy');
      expect(TestBed.inject(DateFormatPreferenceService).current).toBe('dd/MM/yyyy');
    });
  });

  it('computes initials from the full name', () => {
    expect(component.initials).toBe('JW');
  });

  // #508: the server has already invalidated this browser's token, so the component must clear the
  // local copy and get out of the way — otherwise the next request 401s instead of showing sign-in.
  it('signs out locally after revoking every session', async () => {
    component.signOutEverywhere();
    await Promise.resolve();

    expect(api.signOutEverywhere).toHaveBeenCalled();
    expect(auth.Logout).toHaveBeenCalled();
  });

  it('reports a failure to revoke rather than pretending it worked', () => {
    api.signOutEverywhere.and.returnValue(throwError(() => ({error: {error: 'could not sign out other sessions'}})));

    component.signOutEverywhere();

    expect(component.signOutError).toContain('could not sign out');
    expect(auth.Logout).not.toHaveBeenCalled();
  });

  // yourphr#814: one session can be ended without touching the others.
  it('lists the signed-in sessions and marks this browser', () => {
    expect(api.getSessions).toHaveBeenCalled();
    expect(component.sessions.map((s) => s.id)).toEqual(['sid-this', 'sid-other']);
    expect(component.sessions[0].current).toBeTrue();
  });

  it('shows one row per session, with "Sign out" on this browser and "End session" on the rest', () => {
    fixture.detectChanges();
    const rows = (fixture.nativeElement as HTMLElement).querySelectorAll('[data-testid="sessions-list"] li');
    expect(rows.length).toBe(2);
    expect(rows[0].textContent).toContain('This browser');
    expect(rows[0].querySelector('button')?.textContent?.trim()).toBe('Sign out');
    expect(rows[1].querySelector('button')?.textContent?.trim()).toBe('End session');
  });

  it('ends another session and keeps this browser signed in', () => {
    api.getSessions.calls.reset();
    component.endSession(component.sessions[1]);

    expect(api.endSession).toHaveBeenCalledWith('sid-other');
    expect(api.getSessions).toHaveBeenCalledTimes(1);
    expect(auth.Logout).not.toHaveBeenCalled();
  });

  it('signs this browser out when the current session is the one ended', async () => {
    component.endSession(component.sessions[0]);
    await Promise.resolve();

    expect(api.endSession).toHaveBeenCalledWith('sid-this');
    expect(auth.Logout).toHaveBeenCalled();
  });

  it('reports a failure to end a session rather than pretending it worked', () => {
    api.endSession.and.returnValue(throwError(() => ({error: {error: 'no such session'}})));

    component.endSession(component.sessions[1]);

    expect(component.sessionsError).toContain('no such session');
    expect(component.endingSessionId).toBe('');
    expect(auth.Logout).not.toHaveBeenCalled();
  });

  it('says so when the sessions cannot be loaded', () => {
    api.getSessions.and.returnValue(throwError(() => new Error('boom')));

    component.loadSessions();

    expect(component.sessionsError).toContain('Could not load');
  });

  it('falls back to the first two letters when there is only one name part', () => {
    component.user = {username: 'jim'};
    expect(component.initials).toBe('JI');
  });

  it('delegates account deletion to the API', () => {
    component.deleteAccount();
    expect(api.deleteAccount).toHaveBeenCalled();
  });

  it('loads legal consent status', () => {
    expect(api.getLegalConsent).toHaveBeenCalled();
    expect(component.legalConsent?.accepted).toBeFalse();
  });

  it('refuses grant without the opt-in checkbox', () => {
    component.legalOptInChecked = false;
    component.grantLegalConsent();
    expect(api.grantLegalConsent).not.toHaveBeenCalled();
  });

  it('grants consent when the opt-in checkbox is checked', () => {
    component.legalOptInChecked = true;
    component.grantLegalConsent();
    expect(api.grantLegalConsent).toHaveBeenCalled();
    expect(component.legalConsent?.accepted).toBeTrue();
  });

  it('revokes consent via the API', () => {
    component.legalConsent = {accepted: true, accepted_at: '2026-07-31T12:00:00Z', privacy_policy_url: 'https://yourphr.org/privacy.html', terms_of_service_url: 'https://yourphr.org/terms.html'};
    component.revokeLegalConsent();
    expect(api.revokeLegalConsent).toHaveBeenCalled();
    expect(component.legalConsent?.accepted).toBeFalse();
  });

  it('rejects a password change when the new passwords do not match (no API call)', () => {
    component.pw = {current: 'old', next: 'new12345', confirm: 'different'};
    component.changePassword();
    expect(api.changePassword).not.toHaveBeenCalled();
    expect(component.pwError).toContain('do not match');
  });

  it('changes the password and clears the form on success', () => {
    component.pw = {current: 'old', next: 'new12345', confirm: 'new12345'};
    component.changePassword();
    expect(api.changePassword).toHaveBeenCalledWith('old', 'new12345');
    expect(component.pwSuccess).toBeTrue();
    expect(component.pw.current).toBe('');
  });

  it('surfaces the server error message on failure', () => {
    api.changePassword.and.returnValue(throwError(() => ({error: {error: 'current password is incorrect'}})));
    component.pw = {current: 'wrong', next: 'new12345', confirm: 'new12345'};
    component.changePassword();
    expect(component.pwError).toBe('current password is incorrect');
    expect(component.pwSuccess).toBeFalse();
  });

  // yourphr#507: the person trims their own log; it asks first, then says what it did.
  it('trims older access-log entries only after the person confirms, and says how many went', () => {
    api.trimAccessLog.and.returnValue(of({removed: 3, before: '2026-07-03'}));
    component.trimAccessLog();
    expect(api.trimAccessLog).toHaveBeenCalled();
    expect(component.trimResult).toBe('Removed 3 entries from before 2026-07-03.');
    expect(component.confirmingTrim).toBeFalse();
    expect(api.getAccessLog).toHaveBeenCalled(); // the table reloads
  });

  it('says so when there was nothing old enough to trim', () => {
    api.trimAccessLog.and.returnValue(of({removed: 0, before: '2026-07-03'}));
    component.trimAccessLog();
    expect(component.trimResult).toBe('Nothing older than 2026-07-03 to remove.');
  });

  // yourphr#1109: the person edits their own name and email here.
  describe('editing your own details', () => {
    it('opens the form with the current name and email, and Edit is offered', () => {
      const root: HTMLElement = fixture.nativeElement;
      expect(root.querySelector('[data-testid="account-details-edit"]')).toBeTruthy();
      component.startEditDetails();
      fixture.detectChanges();
      expect(component.details).toEqual({full_name: 'Jim Willeke', email: 'jim@example.com'});
      expect(root.querySelector('[data-testid="account-details-form"]')).toBeTruthy();
      expect(root.querySelector('[data-testid="account-details-edit"]')).toBeNull();
    });

    it('sends only what changed, shows the stored result and closes the form', () => {
      api.updateAccountProfile.and.returnValue(of({full_name: 'Jim W.', email: 'jim@example.com'}));
      component.startEditDetails();
      component.details.full_name = '  Jim W. ';
      component.saveDetails();
      expect(api.updateAccountProfile).toHaveBeenCalledOnceWith({full_name: 'Jim W.'});
      expect(component.user.full_name).toBe('Jim W.');
      expect(component.user.email).toBe('jim@example.com');
      expect(component.editingDetails).toBeFalse();
      expect(component.detailsSaved).toBeTrue();
    });

    it('can clear the email: an empty string is sent, not skipped', () => {
      api.updateAccountProfile.and.returnValue(of({full_name: 'Jim Willeke', email: ''}));
      component.startEditDetails();
      component.details.email = '';
      component.saveDetails();
      expect(api.updateAccountProfile).toHaveBeenCalledOnceWith({email: ''});
      expect(component.user.email).toBe('');
    });

    it('makes no request when nothing changed', () => {
      component.startEditDetails();
      component.saveDetails();
      expect(api.updateAccountProfile).not.toHaveBeenCalled();
      expect(component.editingDetails).toBeFalse();
    });

    it("shows the server's reason (a taken address) and keeps the form open with the draft", () => {
      api.updateAccountProfile.and.returnValue(throwError(() => ({error: {error: 'that email address is already used by another account'}})));
      component.startEditDetails();
      component.details.email = 'taken@example.org';
      component.saveDetails();
      fixture.detectChanges();
      expect(component.detailsError).toBe('that email address is already used by another account');
      expect(component.editingDetails).toBeTrue();
      expect(component.details.email).toBe('taken@example.org');
      expect(component.user.email).toBe('jim@example.com'); // nothing shown as saved
      expect((fixture.nativeElement as HTMLElement).querySelector('[data-testid="account-details-error"]')?.textContent).toContain('already used');
    });

    it('offers no Edit on the shared public demo account', () => {
      api.getCurrentUser.and.returnValue(of({username: 'demo', role: 'user', demo_account: true}));
      component.ngOnInit();
      fixture.detectChanges();
      expect((fixture.nativeElement as HTMLElement).querySelector('[data-testid="account-details-edit"]')).toBeNull();
    });
  });
});
