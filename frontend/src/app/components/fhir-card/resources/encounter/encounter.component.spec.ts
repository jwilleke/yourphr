import { ComponentFixture, TestBed } from '@angular/core/testing';

import { EncounterComponent } from './encounter.component';
import {RouterTestingModule} from '@angular/router/testing';
import {Observable, of, Subject} from 'rxjs';
import {ReferenceDisplayService} from '../../../../services/reference-display.service';

const PATIENT_REFERENCE_FALLBACK_LABEL = 'Patient record';
import {EncounterModel} from '../../../../../lib/models/resources/encounter-model';
import {fhirVersions} from '../../../../../lib/models/constants';
import * as exampleFmhFixture from '../../../../../lib/fixtures/r4/resources/encounter/example-followmyhealth.json';
import * as example3Fixture from '../../../../../lib/fixtures/r4/resources/encounter/example3.json';

describe('EncounterComponent', () => {
  let component: EncounterComponent;
  let fixture: ComponentFixture<EncounterComponent>;
  let patientNames: jasmine.SpyObj<ReferenceDisplayService>;

  beforeEach(async () => {
    patientNames = jasmine.createSpyObj('ReferenceDisplayService', ['resolve']);
    patientNames.resolve.and.returnValue(of(null));
    await TestBed.configureTestingModule({
      imports: [ EncounterComponent, RouterTestingModule ],
      providers: [ {provide: ReferenceDisplayService, useValue: patientNames} ],
    })
    .compileComponents();

    fixture = TestBed.createComponent(EncounterComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  function render(raw: any, sourceId = 'source-1'): HTMLElement {
    fixture = TestBed.createComponent(EncounterComponent);
    component = fixture.componentInstance;
    const model = new EncounterModel(JSON.parse(JSON.stringify(raw)), fhirVersions.R4);
    model.source_id = sourceId;
    model.source_resource_id = raw.id;
    component.displayModel = model;
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  // Visible table rows as {label: value}.
  function rows(el: HTMLElement): Record<string, string> {
    const out: Record<string, string> = {};
    el.querySelectorAll('fhir-ui-table tr').forEach((tr) => {
      if ((tr as HTMLElement).hidden) { return; }
      const cells = tr.querySelectorAll('td');
      out[cells[0].textContent!.trim()] = cells[1].textContent!.trim();
    });
    return out;
  }

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  describe('a FollowMyHealth visit (bare Patient reference, system-only class, start == end)', () => {
    it('titles it "Visit", shows one formatted visit date and every stated fact in plain words', () => {
      const el = render(exampleFmhFixture);
      expect(el.querySelector('.card-title')!.textContent!.trim()).toBe('Visit');
      expect(el.querySelector('.card-header .card-text')!.textContent!.replace(/\s+/g, ' ').trim()).toBe('Visit date Mar 5, 2026');
      const r = rows(el);
      expect(r['Status']).toBe('Unknown');
      expect(r['Location']).toBe('Department of Primary Care - Family Medicine, Example');
      expect(r['Record from']).toBe('FollowMyHealth');
      expect(r['First recorded']).toMatch(/^Mar 5, 2026, \d{1,2}:\d{2} [AP]M$/);
      expect(r['Last updated']).toMatch(/^Mar 5, 2026, \d{1,2}:\d{2} [AP]M$/);
      // Same-day visit: no separate end row, and no raw "2026-03-05" anywhere.
      expect(r['Ended']).toBeUndefined();
      expect(r['End date']).toBeUndefined();
      expect(el.textContent).not.toContain('2026-03-05');
      // #371: class has a system but no code/display — never shown, never guessed.
      expect(r['Class']).toBeUndefined();
      // Absent facts stay hidden.
      ['Type', 'Service type', 'Reason', 'Participants', 'Discharge disposition'].forEach((k) => expect(r[k]).toBeUndefined());
      // Raw identifier values are not dumped.
      expect(el.textContent).not.toContain('https://fhir.followmyhealth.com/id/global');
    });

    it('shows the resolved patient name instead of the raw Patient/<id>, linking to the same record', () => {
      patientNames.resolve.and.returnValue(of({label: 'Peter Chalmers', reference: 'Patient/example'}));
      const el = render(exampleFmhFixture);
      expect(patientNames.resolve).toHaveBeenCalledWith('source-1', 'Patient/example');
      const link = el.querySelector('fhir-ui-table a') as HTMLAnchorElement;
      expect(link.textContent!.trim()).toBe('Peter Chalmers');
      expect(link.getAttribute('href')).toBe('/explore/source-1/resource/Patient%2Fexample');
      expect(el.textContent).not.toContain('Patient/example');
    });

    it('shows a plain label (never the FHIR id, never a guessed name) until/unless the name resolves', () => {
      const pending = new Subject<any>();
      patientNames.resolve.and.returnValue(pending as Observable<any>);
      const el = render(exampleFmhFixture);
      expect(rows(el)['Patient']).toBe(PATIENT_REFERENCE_FALLBACK_LABEL);
      pending.next(null); // Patient record unreadable / nameless
      fixture.detectChanges();
      expect(rows(el)['Patient']).toBe(PATIENT_REFERENCE_FALLBACK_LABEL);
      pending.next({label: 'Peter Chalmers', reference: 'Patient/example'});
      fixture.detectChanges();
      expect(rows(el)['Patient']).toBe('Peter Chalmers');
    });
  });

  it('keeps a reference display the source already sent, without a lookup', () => {
    const el = render(example3Fixture);
    expect(patientNames.resolve).not.toHaveBeenCalledWith('source-1', 'Patient/f201');
    expect(rows(el)['Patient']).toBe('Roel');
    // A real type titles the card.
    expect(el.querySelector('.card-title')!.textContent!.trim()).toBe('Consultation');
  });

  it('lists participants as "Role: Name", resolving a bare Practitioner reference, never inventing one', () => {
    patientNames.resolve.and.callFake((_s: string, ref: string) => of(ref === 'Practitioner/p1' ? {label: 'Ann Lee MD', reference: ref} : null));
    const el = render({
      resourceType: 'Encounter', id: 'p', status: 'finished',
      participant: [
        {type: [{text: 'Attender'}], individual: {reference: 'Practitioner/p1'}},
        {type: [{text: 'Consultant'}], individual: {reference: 'Practitioner/p2', display: 'Dr Bo Chen'}},
        {type: [{text: 'Referrer'}], individual: {reference: 'Practitioner/p3'}},
        {type: [{text: 'Escort'}]},
      ],
    });
    const items = Array.from(el.querySelectorAll('.fhir-ui-reference-list-item')).map((d) => d.textContent!.replace(/\s+/g, ' ').trim());
    expect(items).toEqual([
      'Attender: Ann Lee MD',
      'Consultant: Dr Bo Chen',
      'Referrer: Practitioner record',
      'Escort: name not recorded',
    ]);
    expect(el.textContent).not.toContain('Practitioner/p');
  });

  it('shows "Started" in the header and a formatted "Ended" row when the visit spans days', () => {
    const el = render({
      resourceType: 'Encounter', id: 'x', status: 'finished',
      period: {start: '2026-03-18', end: '2026-03-20'},
    });
    expect(el.querySelector('.card-header .card-text')!.textContent!.replace(/\s+/g, ' ').trim()).toBe('Started Mar 18, 2026');
    const r = rows(el);
    expect(r['Ended']).toBe('Mar 20, 2026');
    expect(r['Status']).toBe('Finished');
    expect(r['Patient']).toBeUndefined();
  });
});
