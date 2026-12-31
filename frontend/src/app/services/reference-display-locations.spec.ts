import {ImmunizationComponent} from '../components/fhir-card/resources/immunization/immunization.component';
import {CarePlanComponent} from '../components/fhir-card/resources/care-plan/care-plan.component';
import {ImmunizationModel} from '../../lib/models/resources/immunization-model';
import {CarePlanModel} from '../../lib/models/resources/care-plan-model';

import {TestBed} from '@angular/core/testing';
import {BehaviorSubject, of, throwError} from 'rxjs';
import {RouterTestingModule} from '@angular/router/testing';
import {EncounterComponent} from '../components/fhir-card/resources/encounter/encounter.component';
import {FastenApiService} from './fasten-api.service';
import {AuthService} from './auth.service';
import {ReferenceDisplayService, referenceLabelFromResource} from './reference-display.service';
import {EncounterModel} from '../../lib/models/resources/encounter-model';
import {fhirVersions} from '../../lib/models/constants';

describe('Card locations and remaining referenced records', () => {
  const stored: Record<string, any> = {
    'Practitioner/p1': {resourceType: 'Practitioner', id: 'p1', name: [{use: 'official', given: ['Jane'], family: 'Doe'}]},
    'PractitionerRole/r1': {resourceType: 'PractitionerRole', id: 'r1', practitioner: {reference: 'Practitioner/p1'}},
    'PractitionerRole/r2': {resourceType: 'PractitionerRole', id: 'r2', practitioner: {reference: 'Practitioner/missing', display: 'Sam Example'}},
    'PractitionerRole/r3': {resourceType: 'PractitionerRole', id: 'r3', practitioner: {reference: 'Practitioner/missing'}},
    'Medication/m1': {resourceType: 'Medication', id: 'm1', code: {coding: [{code: '123', display: 'Example medicine'}]}},
    'Location/l1': {resourceType: 'Location', id: 'l1', name: 'Stored location'},
    'Goal/g1': {resourceType: 'Goal', id: 'g1', description: {text: 'Walk daily'}},
    'CarePlan/c1': {resourceType: 'CarePlan', id: 'c1', title: 'Recovery plan'},
    'Specimen/s1': {resourceType: 'Specimen', id: 's1', type: {coding: [{display: 'Blood sample'}]}},
  };
  let api: jasmine.SpyObj<FastenApiService>;

  beforeEach(() => {
    api = jasmine.createSpyObj('FastenApiService', ['getResourceBySourceId', 'getCurrentUser']);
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

  function render(component: any, model: any): HTMLElement {
    model.source_id = model.source_id || 'source-1';
    const f = TestBed.createComponent<any>(component);
    f.componentInstance.displayModel = model;
    f.detectChanges();
    return f.nativeElement as HTMLElement;
  }

  function link(el: HTMLElement, ref: string): HTMLAnchorElement | undefined {
    return Array.from(el.querySelectorAll('a')).find((a) => decodeURIComponent(a.getAttribute('href') || '').endsWith('/resource/' + ref));
  }

  function locationRow(el: HTMLElement): HTMLElement | undefined {
    return Array.from(el.querySelectorAll('tr')).find((tr) => tr.querySelector('td')?.textContent?.trim() === 'Location' && !tr.hidden);
  }

  for (const version of [fhirVersions.R4, fhirVersions.STU3, fhirVersions.DSTU2]) {
    it('links an Encounter location while keeping its recorded name (' + version + ')', () => {
      const model = new EncounterModel({resourceType: 'Encounter', status: 'finished',
        location: [{location: {reference: 'Location/l1', display: 'EMH Operating Room'}}]}, version);
      const row = locationRow(render(EncounterComponent, model))!;
      expect(row).toBeTruthy();
      expect(link(row, 'Location/l1')!.textContent!.trim()).toBe('EMH Operating Room');
    });
  }

  it('shows stored location names when an Encounter or Immunization gives only a reference', () => {
    const encounter = new EncounterModel({resourceType: 'Encounter', status: 'finished',
      location: [{location: {reference: 'Location/l1'}}]}, fhirVersions.R4);
    expect(link(locationRow(render(EncounterComponent, encounter))!, 'Location/l1')!.textContent!.trim()).toBe('Stored location');

    const immunization = new ImmunizationModel({resourceType: 'Immunization', status: 'completed',
      location: {reference: 'Location/l1'}}, fhirVersions.R4);
    expect(link(locationRow(render(ImmunizationComponent, immunization))!, 'Location/l1')!.textContent!.trim()).toBe('Stored location');

    const named = new ImmunizationModel({resourceType: 'Immunization', status: 'completed',
      location: {reference: 'Location/l1', display: 'Clinic room'}}, fhirVersions.R4);
    expect(link(locationRow(render(ImmunizationComponent, named))!, 'Location/l1')!.textContent!.trim()).toBe('Clinic room');
  });

  it('keeps location text without a link when the location is missing or in another source', () => {
    const missing = new EncounterModel({resourceType: 'Encounter', status: 'finished',
      location: [{location: {reference: 'Location/missing'}}]}, fhirVersions.R4);
    const row = locationRow(render(EncounterComponent, missing))!;
    expect(row.querySelector('a')).toBeNull();
    expect(row.textContent).toContain('Location record');

    const other = new EncounterModel({resourceType: 'Encounter', status: 'finished',
      location: [{location: {reference: 'Location/l1', display: 'Operating Room'}}]}, fhirVersions.R4);
    other.source_id = 'source-2';
    const otherRow = locationRow(render(EncounterComponent, other))!;
    expect(otherRow.querySelector('a')).toBeNull();
    expect(otherRow.textContent).toContain('Operating Room');

    const displayOnly = new ImmunizationModel({resourceType: 'Immunization', status: 'completed',
      location: {display: 'Home'}}, fhirVersions.R4);
    const displayRow = locationRow(render(ImmunizationComponent, displayOnly))!;
    expect(displayRow.querySelector('a')).toBeNull();
    expect(displayRow.textContent).toContain('Home');

    expect(locationRow(render(EncounterComponent, new EncounterModel({resourceType: 'Encounter', status: 'finished'}, fhirVersions.R4)))).toBeUndefined();
    expect(locationRow(render(ImmunizationComponent, new ImmunizationModel({resourceType: 'Immunization', status: 'completed'}, fhirVersions.R4)))).toBeUndefined();
  });

  it('names stored goals, care plans and specimens from their own records', () => {
    const plan = new CarePlanModel({resourceType: 'CarePlan', status: 'active', intent: 'plan',
      goal: [{reference: 'Goal/g1'}, {reference: 'Goal/g1', display: 'Recorded goal'}]}, fhirVersions.R4);
    const el = render(CarePlanComponent, plan);
    const goals = Array.from(el.querySelectorAll('.fhir-ui-reference-list-item')).map((n) => n.textContent!.trim());
    expect(goals).toEqual(['Walk daily', 'Recorded goal']);

    const service = TestBed.inject(ReferenceDisplayService);
    const names: string[] = [];
    for (const ref of ['CarePlan/c1', 'Specimen/s1', 'Specimen/missing']) {
      service.displayFor('source-1', ref).subscribe((n) => names.push(n));
    }
    expect(names).toEqual(['Recovery plan', 'Blood sample', '']);
    expect(referenceLabelFromResource({resourceType: 'CarePlan', description: 'Plan description', category: [{text: 'Category'}]})).toBe('Plan description');
    expect(referenceLabelFromResource({resourceType: 'CarePlan', category: [{text: 'Category'}]})).toBe('Category');
    for (const resourceType of ['Goal', 'CarePlan', 'Specimen']) {
      expect(referenceLabelFromResource({resourceType})).toBe('');
    }
  });
});
