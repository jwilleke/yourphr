
import {TestBed} from '@angular/core/testing';
import {BehaviorSubject, of, throwError} from 'rxjs';
import {RouterTestingModule} from '@angular/router/testing';
import {TableComponent} from '../components/fhir-card/common/table/table.component';
import {TableRowItemDataType} from '../components/fhir-card/common/table/table-row-item';
import {EncounterComponent} from '../components/fhir-card/resources/encounter/encounter.component';
import {CareTeamComponent} from '../components/fhir-card/resources/care-team/care-team.component';
import {MedicationStatementComponent} from '../components/fhir-card/resources/medication-statement/medication-statement.component';
import {FastenApiService} from './fasten-api.service';
import {AuthService} from './auth.service';
import {ReferenceDisplayService, referenceLabelFromResource} from './reference-display.service';
import {EncounterModel} from '../../lib/models/resources/encounter-model';
import {CareTeamModel} from '../../lib/models/resources/care-team-model';
import {MedicationStatementModel} from '../../lib/models/resources/medication-statement-model';
import {fhirVersions} from '../../lib/models/constants';

describe('Card names from referenced records', () => {
  const stored: Record<string, any> = {
    'Practitioner/p1': {resourceType: 'Practitioner', id: 'p1', name: [{use: 'official', given: ['Jane'], family: 'Doe'}]},
    'PractitionerRole/r1': {resourceType: 'PractitionerRole', id: 'r1', practitioner: {reference: 'Practitioner/p1'}},
    'PractitionerRole/r2': {resourceType: 'PractitionerRole', id: 'r2', practitioner: {reference: 'Practitioner/missing', display: 'Sam Example'}},
    'PractitionerRole/r3': {resourceType: 'PractitionerRole', id: 'r3', practitioner: {reference: 'Practitioner/missing'}},
    'Medication/m1': {resourceType: 'Medication', id: 'm1', code: {coding: [{code: '123', display: 'Example medicine'}]}},
    'Location/l1': {resourceType: 'Location', id: 'l1', name: 'Stored location'},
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

  it('shows the clinician name on an Encounter whose inline display is only a role', () => {
    const model = new EncounterModel({resourceType: 'Encounter', status: 'finished',
      participant: [{individual: {reference: 'Practitioner/p1', display: 'Physician'}}]}, fhirVersions.R4);
    const el = render(EncounterComponent, model);
    const a = link(el, 'Practitioner/p1')!;
    expect(a.textContent!.trim()).toBe('Jane Doe');
    expect(a.parentElement!.textContent).toContain('(Physician)');
    expect(api.getResourceBySourceId).toHaveBeenCalledWith('source-1', 'Practitioner/p1');
  });

  it('shows CareTeam members through Practitioner and PractitionerRole references', () => {
    const model = new CareTeamModel({resourceType: 'CareTeam', name: 'Team', participant: [
      {role: [{text: 'Physician'}], member: {reference: 'Practitioner/p1', display: 'Physician'}},
      {role: [{text: 'Consultant'}], member: {reference: 'PractitionerRole/r1'}},
    ]}, fhirVersions.R4);
    const el = render(CareTeamComponent, model);
    const members = Array.from(el.querySelectorAll('.fhir-ui-reference-list-item')).map((n) => n.textContent!.replace(/\s+/g, ' ').trim());
    expect(members).toEqual(['Physician: Jane Doe', 'Consultant: Jane Doe']);
    expect(api.getResourceBySourceId.calls.allArgs().filter((args: any[]) => args[1] === 'Practitioner/p1').length).toBe(1);
  });

  it('titles a MedicationStatement from the referenced Medication', () => {
    const model = new MedicationStatementModel({resourceType: 'MedicationStatement', status: 'active',
      medicationReference: {reference: 'Medication/m1'}}, fhirVersions.R4);
    const el = render(MedicationStatementComponent, model);
    expect(el.querySelector('.card-title')!.textContent!.trim()).toBe('Example medicine');
    expect(link(el, 'Medication/m1')!.textContent!.trim()).toBe('Example medicine');
  });

  it('keeps fallbacks when the target is missing or belongs to another source', () => {
    const med = new MedicationStatementModel({resourceType: 'MedicationStatement', status: 'active',
      medicationReference: {reference: 'Medication/missing'}}, fhirVersions.R4);
    expect(render(MedicationStatementComponent, med).querySelector('.card-title')!.textContent!.trim()).toBe('unknown');

    const f = TestBed.createComponent(TableComponent);
    f.componentInstance.displayModel = {source_id: 'source-2'} as any;
    f.componentInstance.tableData = [
      {enabled: true, label: 'Person', data_type: TableRowItemDataType.Reference, data: {reference: 'Practitioner/p1', display: 'Physician'}},
    ] as any;
    f.detectChanges();
    expect(link(f.nativeElement, 'Practitioner/p1')!.textContent!.trim()).toBe('Physician');

    const g = TestBed.createComponent(TableComponent);
    g.componentInstance.displayModel = {source_id: 'source-1'} as any;
    g.componentInstance.tableData = [
      {enabled: true, label: 'Place', data_type: TableRowItemDataType.Reference, data: {reference: 'Location/l1', display: 'Operating Room'}},
    ] as any;
    g.detectChanges();
    expect(link(g.nativeElement, 'Location/l1')!.textContent!.trim()).toBe('Operating Room');
  });

  it('resolves PractitionerRole fallbacks and medication codes without inventing names', () => {
    const service = TestBed.inject(ReferenceDisplayService);
    const names: string[] = [];
    for (const ref of ['PractitionerRole/r1', 'PractitionerRole/r2', 'PractitionerRole/r3', 'Medication/missing']) {
      service.displayFor('source-1', ref).subscribe((n) => names.push(n));
    }
    expect(names).toEqual(['Jane Doe', 'Sam Example', '', '']);
    expect(referenceLabelFromResource({resourceType: 'Medication', code: {text: ' Named drug ', coding: [{display: 'Other'}]}})).toBe('Named drug');
    expect(referenceLabelFromResource({resourceType: 'Medication', code: {coding: [{code: '123'}]}})).toBe('123');
    expect(referenceLabelFromResource({resourceType: 'Medication'})).toBe('');
  });
});
