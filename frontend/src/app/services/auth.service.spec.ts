import { TestBed } from '@angular/core/testing';

import { fakeAsync, tick } from '@angular/core/testing';
import { AuthService, SESSION_CHECK_TIMEOUT_MS } from './auth.service';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import {HTTP_CLIENT_TOKEN} from '../dependency-injection';
import { HttpClient, provideHttpClient, withInterceptorsFromDi, withXhr } from '@angular/common/http';

describe('AuthService', () => {
  let service: AuthService;

  beforeEach(() => {
    TestBed.configureTestingModule({
    imports: [],
    providers: [
        {
            provide: HTTP_CLIENT_TOKEN,
            useClass: HttpClient,
        },
        provideHttpClient(withXhr(), withInterceptorsFromDi()),
        provideHttpClientTesting(),
    ]
});
    service = TestBed.inject(AuthService);
  });

  it('should be created', () => {
    expect(service).toBeTruthy();
  });

  // #782: the route guards ask the server who is signed in, and a request that never answers used to
  // hold the click forever. CheckSession tells a "no" from "could not ask".
  describe('CheckSession', () => {
    let httpMock: HttpTestingController;
    beforeEach(() => { httpMock = TestBed.inject(HttpTestingController); });
    const me = () => httpMock.expectOne((r) => r.url.endsWith('/secure/account/me'));

    it('is ok with the user when the server answers', async () => {
      const result = service.CheckSession();
      me().flush({success: true, data: {username: 'alice', role: 'user'}});
      const check = await result;
      expect(check.state).toBe('ok');
    });

    it('is denied on a 401 or 403', async () => {
      const result = service.CheckSession();
      me().flush({success: false}, {status: 401, statusText: 'Unauthorized'});
      expect((await result).state).toBe('denied');
    });

    it('is unreachable on a 500, not denied', async () => {
      const result = service.CheckSession();
      me().flush({success: false}, {status: 500, statusText: 'Internal Server Error'});
      expect((await result).state).toBe('unreachable');
    });

    it('is unreachable when the connection fails', async () => {
      const result = service.CheckSession();
      me().error(new ProgressEvent('error'), {status: 0});
      expect((await result).state).toBe('unreachable');
    });

    it('is unreachable when the server never answers, after the time limit', fakeAsync(() => {
      let state = '';
      service.CheckSession().then((c) => (state = c.state));
      me();
      tick(SESSION_CHECK_TIMEOUT_MS - 1);
      expect(state).toBe('');
      tick(2);
      expect(state).toBe('unreachable');
    }));
  });
});
