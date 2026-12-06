import {ComponentFixture, TestBed} from '@angular/core/testing';
import {RouterTestingModule} from '@angular/router/testing';
import {of, throwError} from 'rxjs';
import {SocialHistoryComponent} from './social-history.component';
import {FastenApiService} from '../../services/fasten-api.service';
import {DateFormatPreferenceService} from '../../services/date-format-preference.service';
import {SdohFinding} from '../../models/fasten/sdoh-finding';

// Synthetic findings only (yourphr#1113).
const finding = (over: Partial<SdohFinding>): SdohFinding => ({
  sourceResourceType: 'Observation', sourceResourceId: 'o-1', sourceId: 'source-1', title: 'Finding', status: '',
  selfReported: false, codings: [], group: {key: 'other', label: 'Other', order: 999, basis: 'none'}, ...over,
});

const SMOKING = finding({
  sourceResourceId: 'o-smoke', title: 'Tobacco smoking status', value: 'Ex-smoker', start: '2024-03-01',
  codings: [{system: 'LOINC', code: '72166-2', part: 'code'}, {system: 'SNOMED CT', code: '8517006', display: 'Ex-smoker', part: 'value'}],
  group: {key: 'smoking-status', label: 'Smoking status', order: 100, basis: 'us-core-profile'},
});
const HOUSING = finding({
  sourceResourceId: 'o-house', title: 'Worried about losing housing', value: 'Yes', selfReported: true,
  group: {key: 'housing-instability', label: 'Housing Instability', order: 1, basis: 'sdohcc-category'},
});
const JOB = finding({
  sourceResourceId: 'o-job', title: 'History of Occupation', status: 'Resolved', start: '2001-06', end: '2019-12-31',
  group: {key: 'occupation', label: 'Occupation', order: 101, basis: 'us-core-profile'},
});

describe('SocialHistoryComponent', () => {
  let fixture: ComponentFixture<SocialHistoryComponent>;
  let component: SocialHistoryComponent;
  let api: jasmine.SpyObj<FastenApiService>;
  // Angular 22's fixture.detectChanges() no longer marks the fixture dirty for state mutated on the
  // instance (yourphr#482): mark it, then render.
  const rerender = () => { fixture.changeDetectorRef.markForCheck(); fixture.detectChanges(); };

  beforeEach(async () => {
    api = jasmine.createSpyObj('FastenApiService', ['getSdohFindings', 'getCurrentUser']);
    api.getSdohFindings.and.returnValue(of([SMOKING, HOUSING, JOB]));
    api.getCurrentUser.and.returnValue(of({preferences: {date_format: ''}} as any));
    await TestBed.configureTestingModule({
      imports: [SocialHistoryComponent, RouterTestingModule],
      providers: [{provide: FastenApiService, useValue: api}],
    }).compileComponents();
    fixture = TestBed.createComponent(SocialHistoryComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('groups findings into cards in the backend\'s group order', () => {
    expect(component.cards.map((c) => c.group.key)).toEqual(['housing-instability', 'smoking-status', 'occupation']);
    const cards = fixture.nativeElement.querySelectorAll('.sdoh-card');
    expect(cards.length).toBe(3);
    expect(cards[0].getAttribute('data-group')).toBe('housing-instability');
  });

  it('shows "-" for a status, date or code the source did not provide — nothing is filled in', () => {
    const housingRow: HTMLElement = fixture.nativeElement.querySelector('[data-group="housing-instability"] .sdoh-row');
    const cells = Array.from(housingRow.querySelectorAll('td')).map((td) => (td as HTMLElement).textContent!.trim());
    // [chevron, finding, answer, status, start, end, codes]
    expect(cells[2]).toBe('Yes');
    expect(cells[3]).toBe('-');
    expect(cells[4]).toBe('-');
    expect(cells[5]).toBe('-');
    expect(cells[6]).toBe('-');
    expect(housingRow.textContent).toContain('Self-reported');
  });

  it('lists every provided code labelled by system, and states Resolved only as given', () => {
    const smokeRow: HTMLElement = fixture.nativeElement.querySelector('[data-group="smoking-status"] .sdoh-row');
    expect(smokeRow.textContent).toContain('LOINC 72166-2');
    expect(smokeRow.textContent).toContain('SNOMED CT 8517006');
    const jobRow: HTMLElement = fixture.nativeElement.querySelector('[data-group="occupation"] .sdoh-row');
    expect(jobRow.textContent).toContain('Resolved');
    expect(jobRow.textContent).toContain('2019-12-31');
  });

  it('formats dates with the Date Format preference (ISO by default)', () => {
    const prefs = TestBed.inject(DateFormatPreferenceService);
    expect(component.date('2024-03-01')).toBe('2024-03-01');
    prefs.set('MM/dd/yyyy');
    expect(component.date('2024-03-01')).toBe('03/01/2024');
    expect(component.date(undefined)).toBe('-');
  });

  it('collapses and expands a card, and opens a row\'s codes', () => {
    component.toggleCard('smoking-status');
    expect(component.collapsed['smoking-status']).toBeTrue();
    component.toggleExpanded(component.rowKey(SMOKING));
    rerender();
    expect(fixture.nativeElement.querySelector('.sdoh-detail').textContent).toContain('Answer');
  });

  it('says so when there are no findings, and when loading failed', () => {
    api.getSdohFindings.and.returnValue(of([]));
    component.ngOnInit();
    rerender();
    expect(fixture.nativeElement.querySelector('#sdoh-empty')).not.toBeNull();
    api.getSdohFindings.and.returnValue(throwError(() => new Error('x')));
    component.ngOnInit();
    rerender();
    expect(fixture.nativeElement.textContent).toContain('Could not load');
  });
});
