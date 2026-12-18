import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { of, Subject, throwError } from 'rxjs';

import { MedicalSourcesConnectedComponent } from './medical-sources-connected.component';
import { MedicalSourcesCardComponent } from '../medical-sources-card/medical-sources-card.component';
import {HTTP_CLIENT_TOKEN} from '../../dependency-injection';
import { HttpClient, provideHttpClient, withInterceptorsFromDi, withXhr } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import {RouterTestingModule} from '@angular/router/testing';
import { LoadingSpinnerComponent } from '../loading-spinner/loading-spinner.component';
import { FastenApiService } from '../../services/fasten-api.service';
import { EventBusService } from '../../services/event-bus.service';
import { AuthService } from '../../services/auth.service';
import { ToastService } from '../../services/toast.service';
import { ToastType } from '../../models/fasten/toast';
import { EventSourceComplete } from '../../models/events/event_source_complete';
import { EventSourceSync } from '../../models/events/event_source_sync';

describe('MedicalSourcesConnectedComponent', () => {
  let component: MedicalSourcesConnectedComponent;
  let fixture: ComponentFixture<MedicalSourcesConnectedComponent>;
  let fastenApi: jasmine.SpyObj<FastenApiService>;
  let sourceComplete$: Subject<EventSourceComplete>;
  let sourceSync$: Subject<EventSourceSync>;

  beforeEach(async () => {
    sourceComplete$ = new Subject<EventSourceComplete>();
    sourceSync$ = new Subject<EventSourceSync>();
    fastenApi = jasmine.createSpyObj('FastenApiService', ['getSources', 'syncSource', 'deleteSource', 'exportSource', 'reconnectSource', 'connectSourceFromCatalog']);
    fastenApi.getSources.and.returnValue(of([]));

    const eventBus = {
      SourceSyncMessages: sourceSync$,
      SourceCompleteMessages: sourceComplete$,
    };

    await TestBed.configureTestingModule({
    declarations: [MedicalSourcesConnectedComponent, MedicalSourcesCardComponent],
    imports: [RouterTestingModule, LoadingSpinnerComponent],
    providers: [
        {
            provide: HTTP_CLIENT_TOKEN,
            useClass: HttpClient,
        },
        provideHttpClient(withXhr(), withInterceptorsFromDi()),
        provideHttpClientTesting(),
        { provide: FastenApiService, useValue: fastenApi },
        { provide: EventBusService, useValue: eventBus },
        { provide: AuthService, useValue: { IsAuthenticatedSubject: of(true) } },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['show']) },
    ]
})
    .compileComponents();

    fixture = TestBed.createComponent(MedicalSourcesConnectedComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  afterEach(() => {
    fixture.destroy();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  it('clears progress spinner on source_complete SSE (#337)', () => {
    component.status['src-1'] = 'token';
    component.connectedSourceList = [
      { source: { id: 'src-1', brand_id: 'brand-1' } as any, brand: { id: 'brand-1' } as any },
      { source: { id: 'src-1b', brand_id: 'brand-1' } as any, brand: { id: 'brand-1' } as any },
    ];
    component.status['src-1b'] = 'token';

    sourceComplete$.next({ event_type: 'source_complete', source_id: 'src-1' } as EventSourceComplete);

    expect(component.status['src-1']).toBeUndefined();
    // A sibling source of the same brand keeps its own indicator (#1157).
    expect(component.status['src-1b']).toBe('token');
  });

  it('reconciles DONE job via poll when SSE is missing (#337)', () => {
    component.status['src-2'] = 'token';
    component.connectedSourceList = [{ source: { id: 'src-2', brand_id: 'b2' } as any, brand: null as any }];
    fastenApi.getSources.and.returnValue(of([{
      id: 'src-2',
      brand_id: 'b2',
      latest_background_job: { job_status: 'STATUS_DONE' },
    } as any]));

    (component as any).reconcileJobStatus();

    expect(component.status['src-2']).toBeUndefined();
  });

  it('keeps syncing indicator on 202 background sync until source_complete (#916)', () => {
    fastenApi.syncSource.and.returnValue(of({ syncing: true }));
    const toast = TestBed.inject(ToastService) as jasmine.SpyObj<ToastService>;

    component.sourceSyncHandler({ id: 'src-3', brand_id: 'b3', display: 'Clinic' } as any);

    expect(component.status['src-3']).toBe('token');
    expect(toast.show).toHaveBeenCalled();
    expect(toast.show.calls.mostRecent().args[0].message).toContain('in the background');

    sourceComplete$.next({ event_type: 'source_complete', source_id: 'src-3' } as EventSourceComplete);
    expect(component.status['src-3']).toBeUndefined();
  });

  it('shows an informational toast and follows the existing sync after a 409', () => {
    fastenApi.syncSource.and.returnValue(throwError(() => ({ status: 409 })));
    const toast = TestBed.inject(ToastService) as jasmine.SpyObj<ToastService>;

    component.sourceSyncHandler({ id: 'src-3', brand_id: 'b3', display: 'Clinic' } as any);

    expect(component.status['src-3']).toBe('token');
    expect(toast.show).toHaveBeenCalledOnceWith(jasmine.objectContaining({
      type: ToastType.Info,
      message: 'A sync is already running for Clinic.',
    }));

    sourceComplete$.next({ event_type: 'source_complete', source_id: 'src-3' } as EventSourceComplete);
    expect(component.status['src-3']).toBeUndefined();
  });


  // #1157: the backend sends no brand_id and provider sources get brand null, so keying status by
  // brand_id used the shared key "undefined" and one source's badge appeared on every other card.
  function freshComponent(): void {
    fixture.destroy();
    fixture = TestBed.createComponent(MedicalSourcesConnectedComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  }

  function cardStatuses(): (string | undefined)[] {
    fixture.detectChanges();
    return fixture.debugElement.queryAll(By.directive(MedicalSourcesCardComponent))
      .map((el) => (el.componentInstance as MedicalSourcesCardComponent).status);
  }

  it('shows failed only on the source whose latest job failed (#1157)', () => {
    fastenApi.getSources.and.returnValue(of([
      { id: 'source-17', platform_type: 'epic', display: 'Epic (Sandbox)', latest_background_job: { job_status: 'STATUS_FAILED' } },
      { id: 'source-19', platform_type: 'epic', display: 'Epic (Sandbox)', latest_background_job: { job_status: 'STATUS_DONE' } },
    ] as any));
    freshComponent();

    expect(cardStatuses()).toEqual(['failed', undefined]);
    expect(fixture.nativeElement.querySelectorAll('.badge.text-bg-danger').length).toBe(1);
  });

  it('shows the in-progress indicator only on the source whose latest job is locked (#1157)', () => {
    fastenApi.getSources.and.returnValue(of([
      { id: 'source-21', platform_type: 'epic', display: 'Epic (Sandbox)', latest_background_job: { job_status: 'STATUS_LOCKED' } },
      { id: 'source-22', platform_type: 'epic', display: 'Epic (Sandbox)', latest_background_job: { job_status: 'STATUS_DONE' } },
    ] as any));
    freshComponent();

    expect(cardStatuses()).toEqual(['token', undefined]);
  });

  it('does not bleed across sources that share a brand_id or brand (#1157)', () => {
    fastenApi.getSources.and.returnValue(of([
      { id: 'source-31', brand_id: 'shared-brand', platform_type: 'manual', latest_background_job: { job_status: 'STATUS_FAILED' } },
      { id: 'source-32', brand_id: 'shared-brand', platform_type: 'manual', latest_background_job: { job_status: 'STATUS_DONE' } },
    ] as any));
    freshComponent();

    expect(cardStatuses()).toEqual(['failed', undefined]);
  });

  it('reconcile marks failed only the in-progress source whose job failed (#1157)', () => {
    component.connectedSourceList = [
      { source: { id: 'source-41' } as any, brand: null as any },
      { source: { id: 'source-42' } as any, brand: null as any },
    ];
    component.status['source-41'] = 'token';
    component.status['source-42'] = 'token';
    fastenApi.getSources.and.returnValue(of([
      { id: 'source-41', latest_background_job: { job_status: 'STATUS_FAILED' } },
      { id: 'source-42', latest_background_job: { job_status: 'STATUS_DONE' } },
    ] as any));

    (component as any).reconcileJobStatus();

    // Assert on the status map: the cards were already rendered empty, and adding them afterwards
    // trips Angular's dev-mode NG0100 check.
    expect(component.status['source-41']).toBe('failed');
    expect(component.status['source-42']).toBeUndefined();
    expect(Object.keys(component.status)).toEqual(['source-41']);
  });

  describe('Reconnect (yourphr#705)', () => {
    const source = { id: 'source-7', display: 'Clinic', platform_type: 'ehr', api_endpoint_base_url: 'https://fhir.example.org/r4' } as any;
    const authorize = { authorize_url: 'https://idp.example.org/authorize?x=1', state: 'st', code_verifier: 'ver', redirect_uri: 'https://relay/callback', catalog_id: '3' };
    let popup: any;

    beforeEach(() => {
      popup = { document: { write: jasmine.createSpy('write') }, location: { href: '' }, close: jasmine.createSpy('close') };
      spyOn(window, 'open').and.returnValue(popup);
    });

    it('signs in through the catalog entry serving the source, then finishes on that entry: same source, success toast', async () => {
      fastenApi.reconnectSource.and.returnValue(of(authorize));
      fastenApi.connectSourceFromCatalog.and.returnValue(of({ summary: { status: 'reconnected' }, source }));
      await component.sourceReconnectHandler(source);
      expect(fastenApi.reconnectSource).toHaveBeenCalledWith('source-7');
      expect(popup.location.href).toBe(authorize.authorize_url);
      expect(fastenApi.connectSourceFromCatalog).toHaveBeenCalledWith('3', { state: 'st', code_verifier: 'ver', redirect_uri: 'https://relay/callback' });
      const toast = (TestBed.inject(ToastService).show as jasmine.Spy).calls.mostRecent().args[0];
      expect(toast.type).toBe(ToastType.Success);
      expect(toast.message).toContain('Reconnected Clinic');
      expect(component.status['source-7']).toBe('token');
    });

    it('says so in plain words when the source cannot be reconnected, and closes the popup', async () => {
      fastenApi.reconnectSource.and.returnValue(throwError(() => ({ status: 409, error: { error: 'Clinic cannot be reconnected: no enabled provider in the catalog serves its FHIR server any more.', error_code: 'no_catalog_entry' } })));
      await component.sourceReconnectHandler(source);
      expect(popup.close).toHaveBeenCalled();
      expect(fastenApi.connectSourceFromCatalog).not.toHaveBeenCalled();
      const toast = (TestBed.inject(ToastService).show as jasmine.Spy).calls.mostRecent().args[0];
      expect(toast.type).toBe(ToastType.Error);
      expect(toast.message).toContain('cannot be reconnected');
      expect(component.status['source-7']).toBeUndefined();
    });
  });
});
