import { TestBed } from '@angular/core/testing';
import {BehaviorSubject, of, throwError} from 'rxjs';

import { PatientNameService, patientNameFromResource } from './patient-name.service';
import {FastenApiService} from './fasten-api.service';
import {AuthService} from './auth.service';
import * as patientFixture from '../../lib/fixtures/r4/resources/patient/example1.json';

describe('patientNameFromResource', () => {
  it('formats the official name from structured parts', () => {
    expect(patientNameFromResource(patientFixture)).toBe('Peter James Chalmers');
  });
  it('falls back to the first name, then to text', () => {
    expect(patientNameFromResource({resourceType: 'Patient', name: [{given: ['Ann'], family: 'Lee'}]})).toBe('Ann Lee');
    expect(patientNameFromResource({resourceType: 'Patient', name: [{text: 'Ann Lee'}]})).toBe('Ann Lee');
  });
  it('never invents a name', () => {
    expect(patientNameFromResource({resourceType: 'Patient'})).toBe('');
    expect(patientNameFromResource({resourceType: 'Practitioner', name: [{text: 'Dr X'}]})).toBe('');
    expect(patientNameFromResource(null)).toBe('');
  });
});

describe('PatientNameService', () => {
  let service: PatientNameService;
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
    service = TestBed.inject(PatientNameService);
  });

  it('resolves a Patient reference from the same source, once per source+reference', () => {
    api.getResourceBySourceId.and.returnValue(of({resource_raw: patientFixture} as any));
    const seen: string[] = [];
    service.nameFor('source-1', 'Patient/example').subscribe((n) => seen.push(n));
    service.nameFor('source-1', 'Patient/example').subscribe((n) => seen.push(n));
    expect(seen).toEqual(['Peter James Chalmers', 'Peter James Chalmers']);
    expect(api.getResourceBySourceId).toHaveBeenCalledOnceWith('source-1', 'Patient/example');
  });

  it('does not look up anything that is not a relative Patient reference', () => {
    let name = 'x';
    service.nameFor('source-1', 'Group/1').subscribe((n) => name = n);
    expect(name).toBe('');
    service.nameFor(undefined, 'Patient/1').subscribe((n) => name = n);
    service.nameFor('source-1', '#contained').subscribe((n) => name = n);
    expect(api.getResourceBySourceId).not.toHaveBeenCalled();
  });

  it('resolves to "" on failure and retries next time', () => {
    api.getResourceBySourceId.and.returnValue(throwError(() => new Error('404')));
    let name = 'x';
    service.nameFor('source-1', 'Patient/example').subscribe((n) => name = n);
    expect(name).toBe('');
    service.nameFor('source-1', 'Patient/example').subscribe();
    expect(api.getResourceBySourceId).toHaveBeenCalledTimes(2);
  });

  it('forgets names on sign-out', () => {
    api.getResourceBySourceId.and.returnValue(of({resource_raw: patientFixture} as any));
    service.nameFor('source-1', 'Patient/example').subscribe();
    authState.next(false);
    authState.next(true);
    service.nameFor('source-1', 'Patient/example').subscribe();
    expect(api.getResourceBySourceId).toHaveBeenCalledTimes(2);
  });
});
