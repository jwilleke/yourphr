import {TestBed} from '@angular/core/testing';
import {Router} from '@angular/router';
import {IsAdminAuthGuard} from './is-admin-auth-guard';
import {AuthService, SessionCheck} from '../services/auth.service';
import {ToastService} from '../services/toast.service';

// #782: an unreachable server and a non-admin used to look identical — a silent redirect.
describe('IsAdminAuthGuard', () => {
  let guard: IsAdminAuthGuard;
  let auth: jasmine.SpyObj<AuthService>;
  let router: jasmine.SpyObj<Router>;
  let toast: ToastService;

  function answer(check: SessionCheck) {
    auth.CheckSession.and.returnValue(Promise.resolve(check));
  }

  beforeEach(() => {
    auth = jasmine.createSpyObj('AuthService', ['CheckSession']);
    router = jasmine.createSpyObj('Router', ['navigate']);
    TestBed.configureTestingModule({
      providers: [
        IsAdminAuthGuard,
        ToastService,
        {provide: AuthService, useValue: auth},
        {provide: Router, useValue: router},
      ],
    });
    guard = TestBed.inject(IsAdminAuthGuard);
    toast = TestBed.inject(ToastService);
  });

  it('lets an admin through', async () => {
    answer({state: 'ok', user: {sub: 'admin', role: 'admin'} as any});
    expect(await guard.canActivate()).toBeTrue();
  });

  it('sends a signed-in non-admin to the dashboard', async () => {
    answer({state: 'ok', user: {sub: 'alice', role: 'user'} as any});
    expect(await guard.canActivate()).toBeFalse();
    expect(router.navigate).toHaveBeenCalledWith(['/dashboard']);
    expect(toast.toasts.length).toBe(0);
  });

  it('does not treat "could not ask" as "not allowed"', async () => {
    answer({state: 'unreachable'});
    expect(await guard.canActivate()).toBeFalse();
    expect(router.navigate).not.toHaveBeenCalled();
    expect(toast.toasts.length).toBe(1);
    expect(toast.toasts[0].message).toContain("isn't answering");
  });
});
