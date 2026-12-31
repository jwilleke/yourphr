import {PractitionerModel} from '../../../../../lib/models/resources/practitioner-model';
import {fhirVersions} from '../../../../../lib/models/constants';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { PractitionerComponent } from './practitioner.component';
import {NgbCollapseModule} from '@ng-bootstrap/ng-bootstrap';
import {RouterTestingModule} from '@angular/router/testing';

describe('PractitionerComponent', () => {
  let component: PractitionerComponent;
  let fixture: ComponentFixture<PractitionerComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [PractitionerComponent, NgbCollapseModule, RouterTestingModule]

    })
    .compileComponents();

    fixture = TestBed.createComponent(PractitionerComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  function render(resource: any, version: fhirVersions = fhirVersions.R4): [string, string][] {
    const card = TestBed.createComponent(PractitionerComponent);
    card.componentInstance.displayModel = new PractitionerModel({resourceType: 'Practitioner', id: 'synthetic', ...resource}, version);
    card.detectChanges();
    return Array.from(card.nativeElement.querySelectorAll('tr') as NodeListOf<HTMLTableRowElement>)
      .map((row) => Array.from(row.querySelectorAll('td')).map((td) => (td.textContent || '').trim()) as [string, string]);
  }

  it('shows all recorded qualifications, addresses and contact details', () => {
    const rows = render({
      name: [{family: 'Example', given: ['Alex']}],
      qualification: [
        {code: {text: 'Family Medicine', coding: [{display: 'Ignored display'}]}},
        {code: {coding: [{code: 'MD', display: 'Doctor of Medicine'}]}},
        {code: {coding: [{code: 'OTHER'}]}},
        {code: {text: 'Family Medicine'}},
        {},
      ],
      address: [
        {line: ['1 Example St'], city: 'Testville', country: 'Testland'},
        {text: 'Second synthetic address'},
        {},
      ],
      telecom: [
        {system: 'phone', value: '555-0100'},
        {system: 'email', value: 'alex@example.com'},
        {value: 'Synthetic contact'},
        {system: 'fax'},
      ],
    });
    expect(rows).toEqual([
      ['Qualification', 'Family Medicine'],
      ['Qualification', 'Doctor of Medicine'],
      ['Qualification', 'OTHER'],
      ['Address', '1 Example St, Testville, Testland'],
      ['Address', 'Second synthetic address'],
      ['Phone', '555-0100'],
      ['Email', 'alex@example.com'],
      ['Contact', 'Synthetic contact'],
    ]);
  });

  it('shows contact details from a DSTU2 practitioner', () => {
    expect(render({
      name: {family: 'Example'},
      address: [{city: 'Testville'}],
      telecom: [{system: 'email', value: 'alex@example.com'}],
    }, fhirVersions.DSTU2)).toEqual([
      ['Address', 'Testville'],
      ['Email', 'alex@example.com'],
    ]);
  });

  it('adds no details when none are recorded', () => {
    expect(render({name: [{family: 'Example'}]})).toEqual([]);
  });
});
