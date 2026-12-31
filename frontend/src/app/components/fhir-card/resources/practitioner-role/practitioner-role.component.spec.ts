import {PractitionerRoleModel} from '../../../../../lib/models/resources/practitioner-role-model';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { NgbCollapseModule } from '@ng-bootstrap/ng-bootstrap';
import { RouterTestingModule } from '@angular/router/testing';

import { PractitionerRoleComponent } from './practitioner-role.component';

describe('PractitionerRoleComponent', () => {
  let component: PractitionerRoleComponent;
  let fixture: ComponentFixture<PractitionerRoleComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [PractitionerRoleComponent, NgbCollapseModule, RouterTestingModule]
    }).compileComponents();
    fixture = TestBed.createComponent(PractitionerRoleComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  it('labels each contact by its kind and shows recorded specialties', () => {
    const card = TestBed.createComponent(PractitionerRoleComponent);
    card.componentInstance.displayModel = new PractitionerRoleModel({
      resourceType: 'PractitionerRole',
      id: 'synthetic',
      telecom: [
        {system: 'phone', value: '555-0100'},
        {system: 'email', value: 'alex@example.com'},
        {system: 'fax', value: ''},
      ],
      specialty: [{text: 'Cardiology'}],
    });
    card.detectChanges();
    const rows = Array.from(card.nativeElement.querySelectorAll('tr') as NodeListOf<HTMLTableRowElement>)
      .map((row) => Array.from(row.querySelectorAll('td')).map((td) => (td.textContent || '').trim()));
    expect(rows).toEqual([
      ['Phone', '555-0100'],
      ['Email', 'alex@example.com'],
      ['Specialty', 'Cardiology'],
    ]);
  });
});
