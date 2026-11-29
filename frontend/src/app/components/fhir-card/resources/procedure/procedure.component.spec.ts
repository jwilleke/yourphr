import { ComponentFixture, TestBed } from '@angular/core/testing';

import { ProcedureComponent } from './procedure.component';
import {NgbCollapseModule} from '@ng-bootstrap/ng-bootstrap';
import {RouterTestingModule} from '@angular/router/testing';
import {of} from 'rxjs';
import {ReferenceDisplayService} from '../../../../services/reference-display.service';
import {ProcedureModel} from '../../../../../lib/models/resources/procedure-model';
import {fhirVersions} from '../../../../../lib/models/constants';
import * as exampleFmhFixture from '../../../../../lib/fixtures/r4/resources/procedure/example-followmyhealth.json';
import * as example3Fixture from '../../../../../lib/fixtures/r4/resources/procedure/example3.json';

describe('ProcedureComponent', () => {
  let component: ProcedureComponent;
  let fixture: ComponentFixture<ProcedureComponent>;
  let resolver: jasmine.SpyObj<ReferenceDisplayService>;

  beforeEach(async () => {
    resolver = jasmine.createSpyObj('ReferenceDisplayService', ['resolve']);
    resolver.resolve.and.returnValue(of(null));
    await TestBed.configureTestingModule({
      imports: [ProcedureComponent, NgbCollapseModule, RouterTestingModule],
      providers: [RouterTestingModule, {provide: ReferenceDisplayService, useValue: resolver}]

    })
    .compileComponents();

    fixture = TestBed.createComponent(ProcedureComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  function render(raw: any): HTMLElement {
    fixture = TestBed.createComponent(ProcedureComponent);
    component = fixture.componentInstance;
    const model = new ProcedureModel(JSON.parse(JSON.stringify(raw)), fhirVersions.R4);
    model.source_id = 'source-1';
    model.source_resource_id = raw.id;
    component.displayModel = model;
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  function rows(el: HTMLElement): Record<string, string> {
    const out: Record<string, string> = {};
    el.querySelectorAll('fhir-ui-table tr').forEach((tr) => {
      if ((tr as HTMLElement).hidden) { return; }
      const cells = tr.querySelectorAll('td');
      out[cells[0].textContent!.trim()] = cells[1].textContent!.replace(/\s+/g, ' ').trim();
    });
    return out;
  }

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  describe('a FollowMyHealth procedure', () => {
    it('shows every stated fact in plain words and nothing the record does not say', () => {
      resolver.resolve.and.callFake((_s: string, ref: string) => of(
        ref === 'Patient/example' ? {label: 'Peter Chalmers', reference: ref} :
        ref === 'Encounter/example-followmyhealth' ? {label: 'Visit · 2026-03-05 · Department of Primary Care', reference: ref} : null));
      const el = render(exampleFmhFixture);
      const r = rows(el);
      expect(r['Patient']).toBe('Peter Chalmers');
      expect(r['Visit']).toBe('Visit · 2026-03-05 · Department of Primary Care');
      // Both statuses, each as what it is — the source's "Resolved" never replaces FHIR "unknown".
      expect(r['Status']).toBe('Unknown');
      expect(r['FollowMyHealth lists it as']).toBe('Resolved');
      expect(r['Record from']).toBe('FollowMyHealth');
      // No performer/recorder/asserter in the record → no clinician row, none invented.
      ['Performed by', 'Recorded by', 'Reported by', 'Location', 'Reason procedure performed'].forEach((k) => expect(r[k]).toBeUndefined());
      // The heading's own coding is not repeated as "Identification"/"Also coded as".
      expect(r['Identification']).toBeUndefined();
      expect(r['Also coded as']).toBeUndefined();
      // The FHIR definition of "Procedure" is always kept (no CPT code → no MedlinePlus lookup).
      expect(el.textContent).toContain('An action that is or was performed');
      // Shared facts from the table: Last updated (meta.lastUpdated) exactly as sent; the
      // FollowMyHealth FirstCreatedExtension is not shown.
      expect(r['First recorded']).toBeUndefined();
      expect(r['Last updated']).toBe('2026-03-05T20:21:12.744+00:00'); // as sent
      // Identifier values are not dumped.
      expect(el.textContent).not.toContain('Procedure,1');
    });

    it('shows the note with its own line breaks', () => {
      const el = render(exampleFmhFixture);
      const note = el.querySelector('.fhir-ui-note') as HTMLElement;
      expect(note.textContent).toContain('Little interest or pleasure in doing things: Not at all\nFeeling down');
      expect(getComputedStyle(note).whiteSpace).toBe('pre-line');
    });

    it('labels an unreadable visit/patient plainly, never with the compound FollowMyHealth id', () => {
      const raw = JSON.parse(JSON.stringify(exampleFmhFixture));
      raw.encounter = {reference: 'Encounter/5789a229-010a_07568f91-da92'};
      const el = render(raw);
      const r = rows(el);
      expect(r['Visit']).toBe('Visit record');
      expect(r['Patient']).toBe('Patient record');
      expect(el.textContent).not.toContain('5789a229');
    });
  });

  it('shows performers as "Role: Name" when the record has them', () => {
    const el = render(example3Fixture);
    expect(rows(el)['Performed by']).toBe('Medical oncologist: Dokter Bronsig');
    expect(rows(el)['Visit']).toBe("Roel's encounter on January 28th, 2013");
  });

  it('resolves a performer given only as a Practitioner reference', () => {
    resolver.resolve.and.callFake((_s: string, ref: string) => of(ref === 'Practitioner/p1' ? {label: 'Ann Lee MD', reference: ref} : null));
    const el = render({resourceType: 'Procedure', id: 'p', status: 'completed', code: {text: 'Biopsy'},
      performer: [{actor: {reference: 'Practitioner/p1'}}], recorder: {reference: 'Practitioner/p1'}});
    expect(rows(el)['Performed by']).toBe('Ann Lee MD');
    expect(rows(el)['Recorded by']).toBe('Ann Lee MD');
    expect(rows(el)['Status']).toBe('Completed');
  });
});
