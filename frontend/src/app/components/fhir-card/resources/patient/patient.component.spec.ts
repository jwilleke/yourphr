import {fhirModelFactory} from 'src/lib/models/factory';
import {ResourceType} from 'src/lib/models/constants';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { RouterTestingModule } from '@angular/router/testing';
import { NgbCollapseModule } from '@ng-bootstrap/ng-bootstrap';

import { PatientModel } from 'src/lib/models/resources/patient-model';
import { PatientComponent } from './patient.component';

describe('PatientComponent', () => {
  let component: PatientComponent;
  let fixture: ComponentFixture<PatientComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [ PatientComponent, NgbCollapseModule, RouterTestingModule ]
    })
    .compileComponents();

    fixture = TestBed.createComponent(PatientComponent);
    component = fixture.componentInstance;
    component.displayModel = new PatientModel({});
    fixture.detectChanges();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  function render(patient: unknown, source?: string): string {
    fixture.destroy();
    fixture = TestBed.createComponent(PatientComponent);
    component = fixture.componentInstance;
    component.displayModel = fhirModelFactory(ResourceType.Patient, {
      resource_raw: patient, source_resource_type: ResourceType.Patient, source_display: source,
    }) as PatientModel;
    fixture.detectChanges();
    return (fixture.nativeElement as HTMLElement).textContent || '';
  }

  it('shows the MRN in plain words and folds other identifiers', () => {
    render({
      resourceType: 'Patient', id: 'p1',
      identifier: [
        { type: { text: 'CEID' }, system: 'urn:ceid', value: 'CEID-1' },
        { type: { text: 'MRN' }, system: 'urn:mrn', value: 'MRN-1' },
        { type: { text: 'MYCHARTLOGIN' }, value: 'SECRET-LOGIN' },
        { type: { coding: [{ code: 'LOGIN' }] }, value: 'SECRET-SECOND' },
        { system: 'urn:example:untyped', value: 'UNTYPED-1' },
      ],
    }, 'Synthetic Clinic');
    const el = fixture.nativeElement as HTMLElement;
    const details = el.querySelector('details') as HTMLDetailsElement;
    expect(details).toBeTruthy();
    expect(details.open).toBeFalse();
    expect(details.querySelector('summary')?.textContent).toContain('Technical identifiers');
    expect(details.textContent).toContain('CEID-1');
    expect(details.textContent).toContain('UNTYPED-1');
    expect(el.textContent).toContain('Patient ID at Synthetic Clinic');
    expect(el.textContent?.split('MRN-1').length).toBe(2);
    expect(details.textContent).not.toContain('MRN-1');
    expect(el.textContent).not.toContain('SECRET-LOGIN');
    expect(el.textContent).not.toContain('SECRET-SECOND');
  });

  it('uses the managing organization and falls back to one non-login identifier', () => {
    const text = render({
      resourceType: 'Patient', id: 'p2',
      managingOrganization: { display: 'Managing Hospital' },
      identifier: [
        { system: 'http://hl7.org/fhir/sid/us-ssn', value: '000-00-0000' },
        { type: { text: 'Login' }, value: 'SECRET-LOGIN' },
        { type: { coding: [{ code: 'PI', display: 'Patient internal identifier' }] }, value: 'INTERNAL-1' },
      ],
    });
    expect(text).toContain('Patient ID at Managing Hospital');
    const details = (fixture.nativeElement as HTMLElement).querySelector('details');
    expect(details?.textContent).toContain('000-00-0000');
    expect(details?.textContent).not.toContain('INTERNAL-1');
    expect(text).not.toContain('SECRET-LOGIN');
  });

  it('shows no identifier when every identifier is a login', () => {
    const text = render({ resourceType: 'Patient', identifier: [{ type: { text: 'MYCHARTLOGIN' }, value: 'SECRET-LOGIN' }] });
    expect(text).not.toContain('SECRET-LOGIN');
    expect(text).not.toContain('Patient ID');
  });
});
