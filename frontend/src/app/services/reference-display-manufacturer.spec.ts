import {TestBed} from '@angular/core/testing';
import {BehaviorSubject, of, throwError} from 'rxjs';
import {RouterTestingModule} from '@angular/router/testing';
import {ImmunizationComponent} from '../components/fhir-card/resources/immunization/immunization.component';
import {ImmunizationModel} from '../../lib/models/resources/immunization-model';
import {fhirVersions} from '../../lib/models/constants';
import {FastenApiService} from './fasten-api.service';
import {AuthService} from './auth.service';

describe('Immunization card manufacturer', () => {
  const stored: Record<string, any> = {
    'Organization/o1': {resourceType: 'Organization', id: 'o1', name: 'Stored vaccine maker'},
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


  function manufacturerRow(manufacturer?: any, options: {version?: fhirVersions, source?: string, contained?: any[]} = {}): HTMLElement | undefined {
    const model = new ImmunizationModel({resourceType: 'Immunization', status: 'completed',
      ...(manufacturer ? {manufacturer} : {}), ...(options.contained ? {contained: options.contained} : {})},
      options.version || fhirVersions.R4);
    model.source_id = options.source || 'source-1';
    const el = render(ImmunizationComponent, model);
    return Array.from(el.querySelectorAll('tr')).find((tr) => tr.querySelector('td')?.textContent?.trim() === 'Manufacturer' && !tr.hidden);
  }

  for (const version of [fhirVersions.R4, fhirVersions.STU3, fhirVersions.DSTU2]) {
    it('shows and links a stored manufacturer (' + version + ')', () => {
      const row = manufacturerRow({reference: 'Organization/o1'}, {version})!;
      expect(row).toBeTruthy();
      const a = link(row, 'Organization/o1')!;
      expect(a).toBeTruthy();
      expect(a.textContent!.trim()).toBe('Stored vaccine maker');
    });
  }

  it('keeps the recorded manufacturer name', () => {
    const row = manufacturerRow({reference: 'Organization/o1', display: 'Recorded maker'})!;
    expect(row).toBeTruthy();
    expect(link(row, 'Organization/o1')!.textContent!.trim()).toBe('Recorded maker');
  });

  it('does not link a manufacturer that is missing or stored in another source', () => {
    const missing = manufacturerRow({reference: 'Organization/missing'})!;
    expect(missing).toBeTruthy();
    expect(missing.querySelector('a')).toBeNull();
    expect(missing.textContent).toContain('Organization record');

    const other = manufacturerRow({reference: 'Organization/o1', display: 'Recorded maker'}, {source: 'source-2'})!;
    expect(other).toBeTruthy();
    expect(other.querySelector('a')).toBeNull();
    expect(other.textContent).toContain('Recorded maker');

    const otherBare = manufacturerRow({reference: 'Organization/o1'}, {source: 'source-2'})!;
    expect(otherBare).toBeTruthy();
    expect(otherBare.querySelector('a')).toBeNull();
    expect(otherBare.textContent).not.toContain('Stored vaccine maker');
  });

  it('shows display-only and contained manufacturers as plain text', () => {
    const named = manufacturerRow({display: 'Named maker'})!;
    expect(named.querySelector('a')).toBeNull();
    expect(named.textContent).toContain('Named maker');

    const contained = manufacturerRow({reference: '#maker'}, {contained: [{resourceType: 'Organization', id: 'maker', name: 'Contained maker'}]})!;
    expect(contained).toBeTruthy();
    expect(contained.querySelector('a')).toBeNull();
    expect(contained.textContent).toContain('Contained maker');

    const absolute = manufacturerRow({reference: 'https://example.test/Organization/o1'})!;
    expect(absolute).toBeTruthy();
    expect(absolute.querySelector('a')).toBeNull();
    expect(absolute.textContent).toContain('Organization record');

    expect(manufacturerRow()).toBeUndefined();
  });
});
