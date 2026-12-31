import { TestBed } from '@angular/core/testing';
import {BehaviorSubject, of, throwError} from 'rxjs';

import {
  ReferenceDisplayService, compoundReferenceFallback, referenceFallbackLabel, referenceLabelFromResource,
} from './reference-display.service';
import {FastenApiService} from './fasten-api.service';
import {AuthService} from './auth.service';
import * as patientFixture from '../../lib/fixtures/r4/resources/patient/example1.json';
import * as encounterFmhFixture from '../../lib/fixtures/r4/resources/encounter/example-followmyhealth.json';

describe('referenceLabelFromResource', () => {
  it('names a Patient from the official name, structured parts first', () => {
    expect(referenceLabelFromResource(patientFixture)).toBe('Peter James Chalmers');
    expect(referenceLabelFromResource({resourceType: 'Patient', name: [{text: 'Ann Lee'}]})).toBe('Ann Lee');
  });
  it('names a Practitioner, Organization and Location from their own fields', () => {
    expect(referenceLabelFromResource({resourceType: 'Practitioner', name: [{given: ['Ann'], family: 'Lee', suffix: ['MD']}]})).toBe('Ann Lee MD');
    expect(referenceLabelFromResource({resourceType: 'Organization', name: 'Example Clinic'})).toBe('Example Clinic');
    expect(referenceLabelFromResource({resourceType: 'Location', name: 'Room 4'})).toBe('Room 4');
  });
  it('labels a visit as title · date · place', () => {
    expect(referenceLabelFromResource(JSON.parse(JSON.stringify(encounterFmhFixture))))
      .toBe('Visit · 2026-03-05 · Department of Primary Care - Family Medicine, Example');
  });
  it('never invents a label', () => {
    expect(referenceLabelFromResource({resourceType: 'Patient'})).toBe('');
    expect(referenceLabelFromResource({resourceType: 'Binary', code: {text: 'x'}})).toBe('');
    expect(referenceLabelFromResource({resourceType: 'Observation', code: {text: ' ', coding: []}})).toBe('');
    expect(referenceLabelFromResource(null)).toBe('');
  });
});

describe('referenceLabelFromResource for clinical records', () => {
  const cases: [any, string][] = [
    [{resourceType: 'Observation', code: {text: 'Blood glucose', coding: [{display: 'Glucose'}]}}, 'Blood glucose'],
    [{resourceType: 'Condition', code: {coding: [{code: '1'}, {display: 'Asthma'}]}}, 'Asthma'],
    [{resourceType: 'DiagnosticReport', code: {text: 'Complete blood count'}}, 'Complete blood count'],
    [{resourceType: 'Procedure', code: {coding: [{code: '12345'}]}}, '12345'],
    [{resourceType: 'ServiceRequest', code: {text: 'Chest imaging'}}, 'Chest imaging'],
    [{resourceType: 'AllergyIntolerance', code: {text: 'Peanut allergy'}}, 'Peanut allergy'],
    [{resourceType: 'AllergyIntolerance', substance: {text: 'Latex'}}, 'Latex'],
    [{resourceType: 'Immunization', vaccineCode: {coding: [{display: 'Influenza vaccine'}]}}, 'Influenza vaccine'],
    [{resourceType: 'Device', deviceName: [{name: 'Home monitor'}], type: {text: 'Device type'}}, 'Home monitor'],
    [{resourceType: 'Device', type: {text: 'Pulse oximeter'}}, 'Pulse oximeter'],
    [{resourceType: 'DocumentReference', description: 'Discharge summary', type: {text: 'Summary'}}, 'Discharge summary'],
    [{resourceType: 'DocumentReference', content: [{attachment: {title: 'Report copy'}}], type: {text: 'Summary'}}, 'Report copy'],
    [{resourceType: 'DocumentReference', type: {text: 'Summary'}}, 'Summary'],
    [{resourceType: 'Condition', id: 'unnamed'}, ''],
    [{resourceType: 'Device'}, ''],
    [{resourceType: 'DocumentReference', content: [{}]}, ''],
  ];
  for (const [resource, expected] of cases) {
    it('reads ' + resource.resourceType + ' as ' + (expected || 'no name'), () => {
      expect(referenceLabelFromResource(resource)).toBe(expected);
    });
  }
});

describe('referenceFallbackLabel', () => {
  it('uses the patient-facing type word, never the id', () => {
    expect(referenceFallbackLabel('Patient/5789a229')).toBe('Patient record');
    expect(referenceFallbackLabel('Encounter/abc_def')).toBe('Visit record');
    expect(referenceFallbackLabel('Practitioner/1')).toBe('Practitioner record');
    expect(referenceFallbackLabel('#contained')).toBe('');
    expect(referenceFallbackLabel('https://x/Patient/1')).toBe('');
  });
});

describe('compoundReferenceFallback', () => {
  it('strips the FollowMyHealth patientId_ prefix (#196)', () => {
    expect(compoundReferenceFallback('Encounter/5789a229-010a_07568f91-da92')).toBe('Encounter/07568f91-da92');
    expect(compoundReferenceFallback('Encounter/07568f91-da92')).toBeUndefined();
    expect(compoundReferenceFallback('Encounter/_x')).toBeUndefined();
    expect(compoundReferenceFallback('Encounter/x_')).toBeUndefined();
  });
});

describe('ReferenceDisplayService', () => {
  let service: ReferenceDisplayService;
  let api: jasmine.SpyObj<FastenApiService>;
  let authState: BehaviorSubject<boolean>;

  beforeEach(() => {
    api = jasmine.createSpyObj('FastenApiService', ['getResourceBySourceId']);
    authState = new BehaviorSubject<boolean>(true);
    TestBed.configureTestingModule({
      providers: [
        {provide: FastenApiService, useValue: api},
        {provide: AuthService, useValue: {IsAuthenticatedSubject: authState}},
      ],
    });
    service = TestBed.inject(ReferenceDisplayService);
  });

  it('resolves a Patient reference from the same source, once per source+reference', () => {
    api.getResourceBySourceId.and.returnValue(of({resource_raw: patientFixture} as any));
    const seen: string[] = [];
    service.displayFor('source-1', 'Patient/example').subscribe((n) => seen.push(n));
    service.displayFor('source-1', 'Patient/example').subscribe((n) => seen.push(n));
    expect(seen).toEqual(['Peter James Chalmers', 'Peter James Chalmers']);
    expect(api.getResourceBySourceId).toHaveBeenCalledOnceWith('source-1', 'Patient/example');
  });

  it('tries the bare id when a FollowMyHealth compound reference misses, and reports where it opened', () => {
    api.getResourceBySourceId.and.callFake((_s: string, ref: string) =>
      ref === 'Encounter/07568f91' ? of({resource_raw: JSON.parse(JSON.stringify(encounterFmhFixture))} as any) : throwError(() => new Error('404')));
    let found: any;
    service.resolve('source-1', 'Encounter/5789a229_07568f91').subscribe((r) => found = r);
    expect(api.getResourceBySourceId.calls.allArgs()).toEqual([
      ['source-1', 'Encounter/5789a229_07568f91'],
      ['source-1', 'Encounter/07568f91'],
    ]);
    expect(found).toEqual({label: 'Visit · 2026-03-05 · Department of Primary Care - Family Medicine, Example', reference: 'Encounter/07568f91'});
  });

  it('does not try the bare id when the literal reference resolves', () => {
    api.getResourceBySourceId.and.returnValue(of({resource_raw: patientFixture} as any));
    service.displayFor('source-1', 'Patient/a_b').subscribe();
    expect(api.getResourceBySourceId).toHaveBeenCalledOnceWith('source-1', 'Patient/a_b');
  });

  it('resolves a clinical reference in the same source and keeps missing records missing', () => {
    api.getResourceBySourceId.and.callFake((source: string, ref: string) =>
      source === 'source-1' && ref === 'Observation/1'
        ? of({resource_raw: {resourceType: 'Observation', code: {text: 'Blood glucose'}}} as any)
        : throwError(() => new Error('404')));
    const names: string[] = [];
    service.displayFor('source-1', 'Observation/1').subscribe((n) => names.push(n));
    service.displayFor('source-2', 'Observation/1').subscribe((n) => names.push(n));
    expect(names).toEqual(['Blood glucose', '']);
    let missing: any = 'unset';
    service.resolve('source-1', 'Observation/2').subscribe((r) => missing = r);
    expect(missing).toBeNull();
  });

  it('ignores a record of a different type than the reference named', () => {
    api.getResourceBySourceId.and.returnValue(of({resource_raw: {resourceType: 'Practitioner', name: [{text: 'Dr X'}]}} as any));
    let name = 'x';
    service.displayFor('source-1', 'Patient/1').subscribe((n) => name = n);
    expect(name).toBe('');
  });

  it('does not look up anything that is not a relative reference to a resolvable type', () => {
    service.displayFor('source-1', 'Binary/1').subscribe();
    service.displayFor(undefined, 'Patient/1').subscribe();
    service.displayFor('source-1', '#contained').subscribe();
    expect(api.getResourceBySourceId).not.toHaveBeenCalled();
  });

  it('forgets names on sign-out', () => {
    api.getResourceBySourceId.and.returnValue(of({resource_raw: patientFixture} as any));
    service.displayFor('source-1', 'Patient/example').subscribe();
    authState.next(false);
    authState.next(true);
    service.displayFor('source-1', 'Patient/example').subscribe();
    expect(api.getResourceBySourceId).toHaveBeenCalledTimes(2);
  });
});

describe('ReferenceDisplayService without an API (Storybook / isolated tests)', () => {
  it('resolves to nothing instead of failing', () => {
    TestBed.configureTestingModule({});
    const service = TestBed.inject(ReferenceDisplayService);
    let name = 'x';
    service.displayFor('source-1', 'Patient/1').subscribe((n) => name = n);
    expect(name).toBe('');
  });
});
