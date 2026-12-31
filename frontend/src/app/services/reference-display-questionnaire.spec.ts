
import {TestBed} from '@angular/core/testing';
import {BehaviorSubject, of, throwError} from 'rxjs';
import {RouterTestingModule} from '@angular/router/testing';
import {QuestionnaireResponseComponent} from '../components/fhir-card/resources/questionnaire-response/questionnaire-response.component';
import {QuestionnaireResponseModel} from '../../lib/models/resources/questionnaire-response-model';
import {FastenApiService} from './fasten-api.service';
import {AuthService} from './auth.service';

describe('Questionnaire response answer references', () => {
  const stored: Record<string, any> = {
    'Practitioner/p1': {resourceType: 'Practitioner', id: 'p1', name: [{use: 'official', text: 'Dr. Jane Doe', family: 'Doe'}]},
    'Organization/o1': {resourceType: 'Organization', id: 'o1', name: 'Stored clinic'},
    'Condition/c1': {resourceType: 'Condition', id: 'c1', code: {text: 'Asthma'}},
  };

  beforeEach(() => {
    const api = jasmine.createSpyObj('FastenApiService', ['getResourceBySourceId', 'getCurrentUser']);
    api.getCurrentUser.and.returnValue(of(null as any));
    api.getResourceBySourceId.and.callFake((source: string, ref: string) =>
      source === 'source-1' && stored[ref] ? of({resource_raw: stored[ref]} as any) : throwError(() => new Error('404')));
    TestBed.configureTestingModule({
      imports: [RouterTestingModule],
      providers: [
        {provide: FastenApiService, useValue: api},
        {provide: AuthService, useValue: {IsAuthenticatedSubject: new BehaviorSubject<boolean>(true)}},
      ],
    });
  });

  function answers(item: any[], source = 'source-1', contained?: any[]): HTMLElement[] {
    const model = new QuestionnaireResponseModel({resourceType: 'QuestionnaireResponse', status: 'completed', item, contained});
    model.source_id = source;
    const f = TestBed.createComponent(QuestionnaireResponseComponent);
    f.componentInstance.displayModel = model;
    f.detectChanges();
    return Array.from((f.nativeElement as HTMLElement).querySelectorAll('ul .badge')) as HTMLElement[];
  }

  it('shows and links stored records in order, including nested questions', () => {
    const out = answers([
      {linkId: '1', text: 'Question', answer: [
        {},
        {valueString: 'First'},
        {valueReference: {reference: 'Practitioner/p1', display: 'Physician'}},
        {valueReference: {reference: 'Organization/o1', display: 'Recorded clinic'}},
      ], item: [
        {linkId: '1.1', text: 'Nested', answer: [{valueReference: {reference: 'Condition/c1'}}, {valueString: 'First'}]},
      ]},
    ]);
    expect(out.length).toBe(5);
    expect(out[0].textContent!.trim()).toBe('First');
    expect(out[0].querySelector('a')).toBeNull();
    expect(out[1].textContent).toContain('Doe');
    expect(out[1].textContent).toContain('(Physician)');
    expect(decodeURIComponent(out[1].querySelector('a')!.getAttribute('href')!)).toContain('/explore/source-1/resource/Practitioner/p1');
    expect(out[2].textContent!.trim()).toBe('Recorded clinic');
    expect(decodeURIComponent(out[2].querySelector('a')!.getAttribute('href')!)).toContain('/resource/Organization/o1');
    expect(out[3].textContent!.trim()).toBe('Asthma');
    expect(decodeURIComponent(out[3].querySelector('a')!.getAttribute('href')!)).toContain('/resource/Condition/c1');
    expect(out[4].textContent!.trim()).toBe('First');
  });

  it('does not link missing records or records from another source', () => {
    const out = answers([{linkId: '1', answer: [
      {valueReference: {reference: 'Organization/missing'}},
      {valueReference: {reference: 'Organization/o1', display: 'Recorded clinic'}},
      {valueReference: {reference: 'Organization/o1'}},
    ]}], 'source-2');
    expect(out.map(e => e.textContent!.trim())).toEqual(['Organization record', 'Recorded clinic', 'Organization record']);
    expect(out.every(e => e.querySelector('a') === null)).toBeTrue();
  });

  it('shows display-only, contained and absolute references as plain text', () => {
    const out = answers([{linkId: '1', answer: [
      {valueReference: {display: 'Named answer'}},
      {valueReference: {reference: '#local'}},
      {valueReference: {reference: 'https://example.test/Organization/o1'}},
    ]}], 'source-1', [{resourceType: 'Organization', id: 'local', name: 'Contained clinic'}]);
    expect(out.map(e => e.textContent!.trim())).toEqual(['Named answer', 'Contained clinic', 'https://example.test/Organization/o1']);
    expect(out.every(e => e.querySelector('a') === null)).toBeTrue();
  });
});
