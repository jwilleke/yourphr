import {TestBed} from '@angular/core/testing';
import {Router} from '@angular/router';
import {IsAuthenticatedAuthGuard} from './is-authenticated-auth-guard';
import {AuthService, SessionCheck} from '../services/auth.service';
import {ToastService} from '../services/toast.service';

// #782: a guard that cannot reach the server must say so, not redirect as if nobody were signed in.
describe('IsAuthenticatedAuthGuard', () => {
  let guard: IsAuthenticatedAuthGuard;
  let auth: jasmine.SpyObj<AuthService>;
  let router: jasmine.SpyObj<Router>;
  let toast: ToastService;

  function answer(check: SessionCheck) {
    auth.CheckSession.and.returnValue(Promise.resolve(check));
  }

  beforeEach(() => {
    auth = jasmine.createSpyObj('AuthService', ['CheckSession']);
    router = jasmine.createSpyObj('Router', ['navigate']);
    router.navigate.and.returnValue(Promise.resolve(true));
    TestBed.configureTestingModule({
      providers: [
        IsAuthenticatedAuthGuard,
        ToastService,
        {provide: AuthService, useValue: auth},
        {provide: Router, useValue: router},
      ],
    });
    guard = TestBed.inject(IsAuthenticatedAuthGuard);
    toast = TestBed.inject(ToastService);
  });

  it('lets a signed-in person through', async () => {
    answer({state: 'ok', user: {sub: 'alice', role: 'user'} as any});
    expect(await guard.canActivate(null as any, null as any)).toBeTrue();
    expect(toast.toasts.length).toBe(0);
  });

  it('sends someone who is not signed in to the sign-in page', async () => {
    answer({state: 'denied'});
    await guard.canActivate(null as any, null as any);
    expect(router.navigate).toHaveBeenCalledWith(['/auth/signin']);
    expect(toast.toasts.length).toBe(0);
  });

  it('stays put and says the server is not answering when it cannot check', async () => {
    answer({state: 'unreachable'});
    expect(await guard.canActivate(null as any, null as any)).toBeFalse();
    expect(router.navigate).not.toHaveBeenCalled();
    expect(toast.toasts.length).toBe(1);
    expect(toast.toasts[0].message).toContain("isn't answering");
  });
});
