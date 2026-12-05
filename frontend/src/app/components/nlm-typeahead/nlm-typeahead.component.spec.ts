import { ComponentFixture, TestBed } from '@angular/core/testing';
import { firstValueFrom, of } from 'rxjs';

import { NlmSearchType, NlmTypeaheadComponent } from './nlm-typeahead.component';
import {} from '@angular/common/http/testing';
import {NgbActiveModal, NgbCollapseModule, NgbTypeaheadModule} from '@ng-bootstrap/ng-bootstrap';
import {FastenApiService} from '../../services/fasten-api.service';
import {NlmClinicalTableSearchService} from '../../services/nlm-clinical-table-search.service';

describe('NlmTypeaheadComponent', () => {
  let component: NlmTypeaheadComponent;
  let fixture: ComponentFixture<NlmTypeaheadComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [
        NgbTypeaheadModule, NlmTypeaheadComponent
      ],
      providers: [{
        provide: NlmClinicalTableSearchService,
        useValue: jasmine.createSpyObj('NlmClinicalTableSearchService', [
          'searchAllergy',
          'searchAllergyReaction',
          'searchCondition',
          'searchCountries',
          'searchMedicalContactIndividualProfession',
          'searchMedicalContactIndividual',
          'searchMedicalContactOrganization',
          'searchMedicalContactOrganizationType',
          'searchMedication',
          'searchMedicationWhyStopped',
          'searchProcedure',
          'searchVaccine',
        ])
      }]
    })
    .compileComponents();

    fixture = TestBed.createComponent(NlmTypeaheadComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  it('filters pre-populated options without throwing when searchType is PrePopulated', async () => {
    component.searchType = NlmSearchType.PrePopulated;
    component.prePopulatedOptions = [
      { id: '1', text: 'Alpha Option', identifier: null },
      { id: '2', text: 'Beta Option', identifier: null },
    ];

    const results = await firstValueFrom(component.search(of('beta')));
    expect(component.openOnFocus).toBeTrue();
    expect(results).toEqual([{ id: '2', text: 'Beta Option', identifier: null }]);
  });
});
