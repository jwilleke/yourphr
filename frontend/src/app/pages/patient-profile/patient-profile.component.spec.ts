import { ComponentFixture, TestBed } from '@angular/core/testing';

import { PatientProfileComponent } from './patient-profile.component';
import {FastenApiService} from '../../services/fasten-api.service';
import {of} from 'rxjs';
import {PipesModule} from '../../pipes/pipes.module';
import { ReportHeaderComponent } from 'src/app/components/report-header/report-header.component';
import { RouterTestingModule } from '@angular/router/testing';

describe('PatientProfileComponent', () => {
  let component: PatientProfileComponent;
  let fixture: ComponentFixture<PatientProfileComponent>;
  let mockedFastenApiService

  beforeEach(async () => {
    mockedFastenApiService = jasmine.createSpyObj('FastenApiService', ['getResources', 'getSummary', 'getReconciledConditions', 'getClassifiedAllergies', 'getSelfPatient'])
    await TestBed.configureTestingModule({
      declarations: [ PatientProfileComponent, ReportHeaderComponent ],
      imports: [PipesModule, RouterTestingModule],
      providers: [{
        provide: FastenApiService,
        useValue: mockedFastenApiService
      }]
    })
    .compileComponents();
    // Only Patient needs an object; Immunization/AllergyIntolerance must be [] because the component
    // maps them through fhirModelFactory, which THROWS on an unknown/undefined resource type. Feeding
    // an untyped {} made that throw surface as an async unhandled error → "thrown in afterAll" →
    // ChromeHeadless DISCONNECT at a random later spec (the CI flake this fixes).
    mockedFastenApiService.getResources.and.callFake((type: string) => of(type === 'Patient' ? [{}] : []));
    mockedFastenApiService.getSelfPatient.and.returnValue(of({patient: null, sourceLabel: ''}));
    mockedFastenApiService.getSummary.and.returnValue(of({sources: []}));
    mockedFastenApiService.getReconciledConditions.and.returnValue(of([]));
    mockedFastenApiService.getClassifiedAllergies.and.returnValue(of([]));
    fixture = TestBed.createComponent(PatientProfileComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  it('labels marital status correctly and no longer hosts the social history table (#1113)', () => {
    const me = {source_id: 'source-b', source_resource_id: 'p-me', resource_raw: {resourceType: 'Patient', maritalStatus: {text: 'Married'}}};
    mockedFastenApiService.getSelfPatient.and.returnValue(of({patient: me, sourceLabel: 'Clinic B'}));
    component.ngOnInit();
    fixture.changeDetectorRef.markForCheck(); // Angular 22: state set on the instance (yourphr#482)
    fixture.detectChanges();
    const text: string = fixture.nativeElement.textContent;
    expect(text).toContain('Marital Status:');
    expect(text).not.toContain('Martial');
    expect(text).not.toContain('Personal & social information');
    expect(mockedFastenApiService.getReconciledConditions).not.toHaveBeenCalled();
  });

  it('replaces the Care Provider block with a Care Team link to /practitioners (yourphr#389)', () => {
    const me = {source_id: 'source-b', source_resource_id: 'p-me', resource_raw: {resourceType: 'Patient', name: [{family: 'Example', given: ['Test']}], generalPractitioner: [{display: 'Dr. Example'}]}};
    mockedFastenApiService.getSelfPatient.and.returnValue(of({patient: me, sourceLabel: 'Clinic B'}));
    component.ngOnInit();
    fixture.changeDetectorRef.markForCheck();
    fixture.detectChanges();

    const element: HTMLElement = fixture.nativeElement;
    const text: string = element.textContent || '';
    expect(text).toContain('Marital Status:');
    expect(text).not.toContain('Care Provider');
    expect(text).not.toContain('Primary care:');
    expect(text).not.toContain('Dr. Example');
    expect(text).not.toContain('Only providers stated in your imported records are shown here.');

    const links = Array.from(element.querySelectorAll<HTMLAnchorElement>('a')).filter(
      (link) => link.getAttribute('href')?.endsWith('/practitioners')
    );
    expect(links.length).toBe(1);
    expect(links[0].textContent?.trim()).toBe('Care Team');
    const rect = links[0].getBoundingClientRect();
    expect(rect.width).toBeGreaterThanOrEqual(44);
    expect(rect.height).toBeGreaterThanOrEqual(44);
  });

  describe('whose profile it is (yourphr#888)', () => {
    it('shows the confirmed self Patient and names its source', () => {
      const me = {source_id: 'source-b', source_resource_id: 'p-me', resource_raw: {resourceType: 'Patient', name: [{family: 'Willeke', given: ['Jim']}]}};
      mockedFastenApiService.getSelfPatient.and.returnValue(of({patient: me, sourceLabel: 'Clinic B'}));
      component.ngOnInit();
      expect(component.patient as unknown).toBe(me);
      expect(component.patientSourceLabel).toBe('Clinic B');
    });

    it('shows no one, and asks, when nothing is confirmed', () => {
      mockedFastenApiService.getSelfPatient.and.returnValue(of({patient: null, sourceLabel: ''}));
      component.ngOnInit();
      fixture.detectChanges();
      expect(component.patient).toBeNull();
      expect(fixture.nativeElement.querySelector('#profile-unconfirmed')).not.toBeNull();
    });
  });
});
