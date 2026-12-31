import {ComponentFixture, TestBed} from '@angular/core/testing';
import {Component, NO_ERRORS_SCHEMA} from '@angular/core';
import {BrowserModule} from '@angular/platform-browser';
import {ActivatedRoute, convertToParamMap, Router, RouterModule} from '@angular/router';
import {BehaviorSubject, of, Subject, throwError} from 'rxjs';
import {ResourceDetailComponent} from './resource-detail.component';
import {FastenApiService} from '../../services/fasten-api.service';
import {ResourceTypeLabelPipe} from '../../pipes/resource-type-label.pipe';

@Component({template: '', standalone: false})
class TargetComponent {}

function rec(type: string, id: string, title: string, extra: Record<string, unknown> = {}): any {
  return {
    source_id: 'source-1', source_resource_type: type, source_resource_id: id, sort_title: title,
    resource_raw: {resourceType: type, id, ...extra},
  };
}
const ref = (type: string, id: string) => ({reference: type + '/' + id});

describe('ResourceDetailComponent related records', () => {
  let fixture: ComponentFixture<ResourceDetailComponent>;
  let params: BehaviorSubject<ReturnType<typeof convertToParamMap>>;
  let api: jasmine.SpyObj<FastenApiService>;
  let records: any;
  let graphs: any;

  beforeEach(async () => {
    const child = ref('Encounter', 'visit');
    records = {
      parent: rec('Encounter', 'parent', 'Hospital stay'),
      visit: rec('Encounter', 'visit', 'Synthetic visit', {
        partOf: ref('Encounter', 'parent'), subject: ref('Patient', 'p1'),
      }),
    };
    const children = rec('Encounter', 'child', 'Follow-up visit', {partOf: child});
    graphs = {
      visit: [
        records.parent,
        children,
        rec('Procedure', 'proc', 'Synthetic procedure', {encounter: child}),
        rec('DocumentReference', 'doc', 'Synthetic note', {context: {encounter: [child]}}),
        rec('DiagnosticReport', 'report', 'Synthetic report', {encounter: child}),
        rec('Condition', 'cond', 'Synthetic condition', {encounter: child}),
        rec('Observation', 'obs', 'Synthetic observation', {encounter: child}),
        rec('Patient', 'p1', 'Synthetic patient'),
        rec('Binary', 'bin', 'Synthetic file', {context: child}),
        rec('Practitioner', 'indirect', 'Indirect practitioner'),
      ],
      parent: [records.visit],
    };
    params = new BehaviorSubject(convertToParamMap({source_id: 'source-1', resource_id: 'visit'}));
    api = jasmine.createSpyObj('FastenApiService', ['getResourceBySourceId', 'getSource', 'getResourceGraph']);
    api.getSource.and.returnValue(of({display: 'Synthetic source'} as never));
    api.getResourceBySourceId.and.callFake((_source, id) => of(records[id]));
    api.getResourceGraph.and.callFake((_type, ids: any) => {
      const resource = records[ids[0].source_resource_id];
      return of({results: {[resource.source_resource_type]: [{...resource, related_resources: graphs[resource.source_resource_id] || []}]}} as never);
    });
    await TestBed.configureTestingModule({
      declarations: [ResourceDetailComponent, ResourceTypeLabelPipe, TargetComponent],
      imports: [BrowserModule, RouterModule.forRoot([{path: '**', component: TargetComponent}], {useHash: true})],
      providers: [
        {provide: ActivatedRoute, useValue: {paramMap: params}},
        {provide: FastenApiService, useValue: api},
      ],
      schemas: [NO_ERRORS_SCHEMA],
    }).compileComponents();
  });

  function render() {
    fixture = TestBed.createComponent(ResourceDetailComponent);
    fixture.detectChanges();
  }
  function links(): HTMLAnchorElement[] {
    return Array.from(fixture.nativeElement.querySelectorAll('.related-records a'));
  }
  function link(text: string): HTMLAnchorElement {
    const found = links().find(a => a.textContent!.includes(text));
    expect(found).withContext(text).toBeDefined();
    return found!;
  }

  it('shows grouped links to directly related records and excludes patients, files and indirect records', () => {
    render();
    expect(api.getResourceGraph).toHaveBeenCalledOnceWith('MedicalHistory', [
      {source_id: 'source-1', source_resource_type: 'Encounter', source_resource_id: 'visit'},
    ]);
    const expected: [string, string, string][] = [
      ['Procedures', 'Synthetic procedure', 'proc'],
      ['Notes and documents', 'Synthetic note', 'doc'],
      ['Reports', 'Synthetic report', 'report'],
      ['Conditions', 'Synthetic condition', 'cond'],
      ['Test results', 'Synthetic observation', 'obs'],
      ['Parent visit', 'Hospital stay', 'parent'],
      ['Child visits', 'Follow-up visit', 'child'],
    ];
    for (const [group, title, id] of expected) {
      const a = link(title);
      expect(a.getAttribute('href')).toContain('/explore/source-1/resource/' + id);
      expect(a.closest('.related-records-group')!.querySelector('h3')!.textContent!.trim()).toBe(group);
    }
    const text = fixture.nativeElement.querySelector('.related-records').textContent;
    expect(text).not.toContain('Synthetic patient');
    expect(text).not.toContain('Synthetic file');
    expect(text).not.toContain('Indirect practitioner');
  });

  it('navigates between a child visit and its parent visit', async () => {
    render();
    const router = TestBed.inject(Router);
    link('Hospital stay').click();
    await fixture.whenStable();
    expect(router.url).toBe('/explore/source-1/resource/parent');

    fixture.destroy();
    params.next(convertToParamMap({source_id: 'source-1', resource_id: 'parent'}));
    render();
    const child = link('Synthetic visit');
    expect(child.closest('.related-records-group')!.querySelector('h3')!.textContent!.trim()).toBe('Child visits');
    child.click();
    await fixture.whenStable();
    expect(router.url).toBe('/explore/source-1/resource/visit');
  });

  it('ignores a late response for the previous record', () => {
    const pending = new Subject<any>();
    api.getResourceGraph.and.returnValue(pending);
    render();
    params.next(convertToParamMap({source_id: 'source-1', resource_id: 'parent'}));
    api.getResourceGraph.and.returnValue(of({results: {}} as never));
    pending.next({results: {Encounter: [{...records.visit, related_resources: graphs.visit}]}});
    fixture.detectChanges(false);
    expect(links().length).toBe(0);
  });

  it('keeps the record visible when related records cannot be loaded', () => {
    api.getResourceGraph.and.returnValue(throwError(() => new Error('failed')));
    render();
    expect(fixture.componentInstance.loadError).toBe('');
    expect(fixture.componentInstance.resource.source_resource_id).toBe('visit');
    expect(fixture.nativeElement.querySelector('.related-records').textContent).toContain('Could not load related records');
  });

  it('does not walk the records of a patient', () => {
    records.p1 = rec('Patient', 'p1', 'Synthetic patient');
    params.next(convertToParamMap({source_id: 'source-1', resource_id: 'p1'}));
    render();
    expect(api.getResourceGraph).not.toHaveBeenCalled();
  });
});
