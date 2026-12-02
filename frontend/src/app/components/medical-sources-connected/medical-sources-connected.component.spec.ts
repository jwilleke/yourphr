import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, Subject, throwError } from 'rxjs';

import { MedicalSourcesConnectedComponent } from './medical-sources-connected.component';
import {HTTP_CLIENT_TOKEN} from '../../dependency-injection';
import { HttpClient, provideHttpClient, withInterceptorsFromDi, withXhr } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import {RouterTestingModule} from '@angular/router/testing';
import { LoadingSpinnerComponent } from '../loading-spinner/loading-spinner.component';
import { FastenApiService } from '../../services/fasten-api.service';
import { EventBusService } from '../../services/event-bus.service';
import { AuthService } from '../../services/auth.service';
import { ToastService } from '../../services/toast.service';
import { NotificationRefreshService } from '../../services/notification-refresh.service';
import { EventSourceComplete } from '../../models/events/event_source_complete';
import { EventSourceSync } from '../../models/events/event_source_sync';

describe('MedicalSourcesConnectedComponent', () => {
  let component: MedicalSourcesConnectedComponent;
  let fixture: ComponentFixture<MedicalSourcesConnectedComponent>;
  let fastenApi: jasmine.SpyObj<FastenApiService>;
  let sourceComplete$: Subject<EventSourceComplete>;
  let sourceSync$: Subject<EventSourceSync>;
  let toast: jasmine.SpyObj<ToastService>;

  beforeEach(async () => {
    sourceComplete$ = new Subject<EventSourceComplete>();
    sourceSync$ = new Subject<EventSourceSync>();
    fastenApi = jasmine.createSpyObj('FastenApiService', ['getSources', 'syncSource', 'deleteSource', 'exportSource']);
    fastenApi.getSources.and.returnValue(of([]));

    toast = jasmine.createSpyObj('ToastService', ['show']);
    const eventBus = {
      SourceSyncMessages: sourceSync$,
      SourceCompleteMessages: sourceComplete$,
    };

    await TestBed.configureTestingModule({
    declarations: [MedicalSourcesConnectedComponent],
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
        { provide: ToastService, useValue: toast },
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
    component.connectedSourceList = [{ source: { id: 'src-1', brand_id: 'brand-1' } as any, brand: { id: 'brand-1' } as any }];
    component.status['brand-1'] = 'token';

    sourceComplete$.next({ event_type: 'source_complete', source_id: 'src-1' } as EventSourceComplete);

    expect(component.status['src-1']).toBeUndefined();
    expect(component.status['brand-1']).toBeUndefined();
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

  describe('Sync now is set-and-walk-away (#916)', () => {
    const source = { id: 'src-3', brand_id: 'b3', display: 'Mercy Hospital' } as any;

    it('keeps the card in its syncing state after the 202 and says a notice will follow', () => {
      fastenApi.syncSource.and.returnValue(of({ syncing: true }));

      component.sourceSyncHandler(source);

      expect(component.status['src-3']).toBe('authorize');
      expect(toast.show).toHaveBeenCalledWith(jasmine.objectContaining({ message: jasmine.stringContaining('a notice will say how it went') }));
    });

    it('clears the syncing state when the server reports the sync complete', () => {
      fastenApi.syncSource.and.returnValue(of({ syncing: true }));
      component.connectedSourceList = [{ source, brand: null as any }];
      component.sourceSyncHandler(source);

      sourceComplete$.next({ event_type: 'source_complete', source_id: 'src-3' } as EventSourceComplete);

      expect(component.status['src-3']).toBeUndefined();
    });

    it('asks the notification banner to look again when a sync completes, so its notice shows now', () => {
      const request = spyOn(TestBed.inject(NotificationRefreshService), 'request');

      sourceComplete$.next({ event_type: 'source_complete', source_id: 'src-3' } as EventSourceComplete);

      expect(request).toHaveBeenCalledTimes(1);
    });

    it('a 409 means it is already syncing: the state stays and the message is informational', () => {
      fastenApi.syncSource.and.returnValue(throwError(() => ({ status: 409, error: { error: 'this source is already syncing' } })));

      component.sourceSyncHandler(source);

      expect(component.status['src-3']).toBe('authorize');
      expect(toast.show).toHaveBeenCalledWith(jasmine.objectContaining({ type: 'info', message: jasmine.stringContaining('already syncing') }));
    });

    it('any other failure clears the state and shows the error', () => {
      fastenApi.syncSource.and.returnValue(throwError(() => ({ status: 500, error: { error: 'boom' } })));

      component.sourceSyncHandler(source);

      expect(component.status['src-3']).toBeUndefined();
      expect(toast.show).toHaveBeenCalledWith(jasmine.objectContaining({ type: 'error' }));
    });
  });
});
