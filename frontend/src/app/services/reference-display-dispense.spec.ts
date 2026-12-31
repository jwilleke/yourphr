import {TestBed} from '@angular/core/testing';
import {BehaviorSubject, of, throwError} from 'rxjs';
import {RouterTestingModule} from '@angular/router/testing';
import {MedicationDispenseComponent} from '../components/fhir-card/resources/medication-dispense/medication-dispense.component';
import {MedicationDispenseModel} from '../../lib/models/resources/medication-dispense-model';
import {fhirVersions} from '../../lib/models/constants';
import {FastenApiService} from './fasten-api.service';
import {AuthService} from './auth.service';

describe('Medication dispense card medication', () => {
  const stored: Record<string, any> = {
    'Medication/m1': {resourceType: 'Medication', id: 'm1', code: {text: 'Stored medication'}},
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


  function medicationRows(data: any, version: fhirVersions = fhirVersions.R4, source = 'source-1'): HTMLElement[] {
    const model = new MedicationDispenseModel({resourceType: 'MedicationDispense', status: 'completed', ...data}, version);
    model.source_id = source;
    const el = render(MedicationDispenseComponent, model);
    return Array.from(el.querySelectorAll('tr')).filter((tr) => tr.querySelector('td')?.textContent?.trim() === 'Medication' && !tr.hidden);
  }

  for (const version of [fhirVersions.R4, fhirVersions.STU3, fhirVersions.DSTU2]) {
    it('shows and links a stored medication (' + version + ')', () => {
      const rows = medicationRows({medicationReference: {reference: 'Medication/m1'}}, version);
      expect(rows.length).toBe(1);
      const a = link(rows[0], 'Medication/m1')!;
      expect(a).toBeTruthy();
      expect(a.textContent!.trim()).toBe('Stored medication');
    });
  }

  it('keeps the recorded medication name', () => {
    const rows = medicationRows({medicationReference: {reference: 'Medication/m1', display: 'Recorded medication'}});
    expect(rows.length).toBe(1);
    expect(link(rows[0], 'Medication/m1')!.textContent!.trim()).toBe('Recorded medication');
  });

  it('does not link a medication that is missing or stored in another source', () => {
    const missing = medicationRows({medicationReference: {reference: 'Medication/missing'}});
    expect(missing.length).toBe(1);
    expect(missing[0].querySelector('a')).toBeNull();
    expect(missing[0].textContent).toContain('Medication record');

    const other = medicationRows({medicationReference: {reference: 'Medication/m1'}}, fhirVersions.R4, 'source-2');
    expect(other.length).toBe(1);
    expect(other[0].querySelector('a')).toBeNull();
    expect(other[0].textContent).not.toContain('Stored medication');
  });

  it('keeps inline and contained medication names as plain text', () => {
    const inline = medicationRows({medicationCodeableConcept: {text: 'Inline medication'}});
    expect(inline.length).toBe(1);
    expect(inline[0].textContent).toContain('Inline medication');
    expect(inline[0].querySelector('a')).toBeNull();

    const contained = medicationRows({medicationReference: {reference: '#local'}, contained: [
      {resourceType: 'Medication', id: 'local', code: {text: 'Contained medication'}},
    ]});
    expect(contained.length).toBe(1);
    expect(contained[0].textContent).toContain('Contained medication');
    expect(contained[0].querySelector('a')).toBeNull();

    const absolute = medicationRows({medicationReference: {reference: 'https://example.test/Medication/m1', display: 'External medication'}});
    expect(absolute.length).toBe(1);
    expect(absolute[0].textContent).toContain('External medication');
    expect(absolute[0].querySelector('a')).toBeNull();

    const named = medicationRows({medicationReference: {display: 'Named medication'}});
    expect(named.length).toBe(1);
    expect(named[0].textContent).toContain('Named medication');
    expect(named[0].querySelector('a')).toBeNull();

    expect(medicationRows({}).length).toBe(0);
  });
});
