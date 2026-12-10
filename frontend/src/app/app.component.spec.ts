import { TestBed, waitForAsync } from '@angular/core/testing';
import { RouterTestingModule } from '@angular/router/testing';
import { AppComponent } from './app.component';
import { NavigationError } from '@angular/router';
import { ToastService } from './services/toast.service';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ToastComponent } from './components/toast/toast.component';
import { provideHttpClient, withInterceptorsFromDi, withXhr } from '@angular/common/http';

describe('AppComponent', () => {
  beforeEach(waitForAsync(() => {
    TestBed.configureTestingModule({
    declarations: [
        AppComponent, ToastComponent
    ],
    imports: [RouterTestingModule],
    providers: [provideHttpClient(withXhr(), withInterceptorsFromDi()), provideHttpClientTesting()]
}).compileComponents();
  }));

  it('should create the app', () => {
    const fixture = TestBed.createComponent(AppComponent);
    const app = fixture.componentInstance;
    expect(app).toBeTruthy();
  });

  it(`should have as title 'fastenhealth'`, () => {
    const fixture = TestBed.createComponent(AppComponent);
    const app = fixture.componentInstance;
    expect(app.title).toEqual('fastenhealth');
  });

  // #782: a navigation that fails used to leave the click doing nothing.
  it('says the page did not open when a navigation fails', () => {
    const fixture = TestBed.createComponent(AppComponent);
    const toast = TestBed.inject(ToastService);
    fixture.componentInstance.routerEvent(new NavigationError(1, '/admin', new Error('chunk failed')));
    expect(toast.toasts.length).toBe(1);
    expect(toast.toasts[0].message).toContain("didn't open");
  });
});
