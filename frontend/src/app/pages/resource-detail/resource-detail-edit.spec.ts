import {ComponentFixture, TestBed} from '@angular/core/testing';
import {RouterTestingModule} from '@angular/router/testing';
import {ActivatedRoute, convertToParamMap} from '@angular/router';
import {BehaviorSubject, of, Subject, throwError} from 'rxjs';
import {ResourceDetailComponent} from './resource-detail.component';
import {FastenApiService} from '../../services/fasten-api.service';

describe('ResourceDetailComponent editing', () => {
  let fixture: ComponentFixture<ResourceDetailComponent>;
  let component: ResourceDetailComponent;
  let params: BehaviorSubject<ReturnType<typeof convertToParamMap>>;
  let api: jasmine.SpyObj<FastenApiService>;
  let record: any;
  let source: any;

  function medication(id: string) {
    return {
      source_id: 'source-1', source_resource_id: id, source_resource_type: 'MedicationStatement',
      resource_raw: {
        resourceType: 'MedicationStatement', id, status: 'active',
        medicationCodeableConcept: {text: 'Synthetic medicine'},
        dateAsserted: '2026-01-02T03:04:05Z',
        meta: {source: 'yourphr://patient-ui'},
      },
    };
  }

  beforeEach(async () => {
    record = medication('med-1');
    source = {id: 'source-1', display: 'Added by you', platform_type: 'manual'};
    params = new BehaviorSubject(convertToParamMap({source_id: 'source-1', resource_id: 'med-1'}));
    api = jasmine.createSpyObj('FastenApiService', ['getResourceBySourceId', 'getSource', 'editPatientEntry', 'getResourceGraph']);
    api.getResourceGraph.and.returnValue(of({results: {}} as never));
    api.getSource.and.callFake(() => of(source));
    api.getResourceBySourceId.and.callFake(() => of(record));
    api.editPatientEntry.and.callFake((type, id, payload) => of({
      sort_title: payload.name,
      needs_review: ['Stored exactly as you wrote it'],
      resource: {
        ...(record.resource_raw as any),
        resourceType: type, id,
        ...(type === 'AllergyIntolerance'
          ? {code: {text: payload.name}}
          : {medicationCodeableConcept: {text: payload.name}, status: payload.status || 'unknown'}),
        meta: {source: 'yourphr://patient-ui', lastUpdated: ''},
      },
    }));
    await TestBed.configureTestingModule({
      declarations: [ResourceDetailComponent],
      imports: [RouterTestingModule],
      providers: [
        {provide: ActivatedRoute, useValue: {paramMap: params}},
        {provide: FastenApiService, useValue: api},
      ],
    }).overrideTemplate(ResourceDetailComponent, TEST_TEMPLATE).compileComponents();
  });

  function render() {
    fixture = TestBed.createComponent(ResourceDetailComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  }
  function button(text: string): HTMLButtonElement | undefined {
    return Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>)
      .find(b => b.textContent!.trim() === text);
  }
  function field(id: string): HTMLInputElement {
    return fixture.nativeElement.querySelector('#' + id);
  }
  function input(id: string, value: string) {
    const el = field(id);
    el.value = value;
    el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input'));
    fixture.detectChanges();
  }
  function submit() {
    (fixture.nativeElement.querySelector('form') as HTMLFormElement)
      .dispatchEvent(new Event('submit', {cancelable: true}));
    fixture.detectChanges();
  }

  it('prefills a medication and saves a correction to the same record', () => {
    render();
    button('Edit record')!.click();
    fixture.detectChanges();
    expect(field('edit-record-name').value).toBe('Synthetic medicine');
    expect(field('edit-record-status').value).toBe('active');
    expect(field('edit-record-date').value).toBe('2026-01-02');
    expect(button('Delete record')).toBeUndefined();
    input('edit-record-name', ' Corrected medicine ');
    input('edit-record-status', 'stopped');
    submit();
    expect(api.editPatientEntry).toHaveBeenCalledOnceWith('MedicationStatement', 'med-1', {
      kind: 'medication', name: 'Corrected medicine', status: 'stopped',
    });
    expect(component.resourceTitle).toBe('Corrected medicine');
    expect(fixture.nativeElement.querySelector('form')).toBeNull();
    expect(fixture.nativeElement.querySelector('[role=status]').textContent).toContain('Correction saved');
    expect(fixture.nativeElement.querySelector('a[href="/records/review"]')).not.toBeNull();
  });

  it('corrects an allergy and its date', () => {
    record = {
      source_id: 'source-1', source_resource_id: 'allergy-1', source_resource_type: 'AllergyIntolerance',
      resource_raw: {
        resourceType: 'AllergyIntolerance', id: 'allergy-1', code: {text: 'Synthetic allergen'},
        recordedDate: '2026-02-03', meta: {source: 'yourphr://patient-ui'},
      },
    };
    render();
    button('Edit record')!.click();
    fixture.detectChanges();
    expect(field('edit-record-name').value).toBe('Synthetic allergen');
    expect(field('edit-record-status')).toBeNull();
    input('edit-record-name', 'Other allergen');
    input('edit-record-date', '2026-02-04');
    submit();
    expect(api.editPatientEntry).toHaveBeenCalledOnceWith('AllergyIntolerance', 'allergy-1', {
      kind: 'allergy', name: 'Other allergen', effective_date_time: '2026-02-04',
    });
    expect(component.resourceTitle).toBe('Other allergen');
  });

  it('cancels without saving and starts again from the saved values', () => {
    render();
    button('Edit record')!.click();
    fixture.detectChanges();
    input('edit-record-name', 'Discarded change');
    button('Cancel')!.click();
    fixture.detectChanges();
    expect(api.editPatientEntry).not.toHaveBeenCalled();
    button('Edit record')!.click();
    fixture.detectChanges();
    expect(field('edit-record-name').value).toBe('Synthetic medicine');
  });

  it('refuses an empty name and keeps the form after a failed save', () => {
    render();
    button('Edit record')!.click();
    fixture.detectChanges();
    input('edit-record-name', '   ');
    submit();
    expect(api.editPatientEntry).not.toHaveBeenCalled();
    expect(fixture.nativeElement.querySelector('[role=alert]').textContent).toContain('Enter the medication');
    api.editPatientEntry.and.returnValue(throwError(() => new Error('failed')));
    input('edit-record-name', 'Another medicine');
    submit();
    expect(fixture.nativeElement.querySelector('[role=alert]').textContent).toContain('Could not save the correction');
    expect(field('edit-record-name').value).toBe('Another medicine');
    expect((record.resource_raw as any).medicationCodeableConcept.text).toBe('Synthetic medicine');
    expect(component.editSaving).toBeFalse();
  });

  it('sends only one correction while saving and ignores it after navigating away', () => {
    const pending = new Subject<any>();
    api.editPatientEntry.and.returnValue(pending);
    render();
    button('Edit record')!.click();
    fixture.detectChanges();
    submit();
    component.saveEdit();
    expect(api.editPatientEntry).toHaveBeenCalledTimes(1);
    record = medication('med-2');
    params.next(convertToParamMap({source_id: 'source-1', resource_id: 'med-2'}));
    pending.next({sort_title: 'Old correction', resource: {resourceType: 'MedicationStatement', id: 'med-1'}});
    expect(component.resource.source_resource_id).toBe('med-2');
    expect(component.editing).toBeFalse();
    expect(component.editSavedMessage).toBe('');
  });

  it('does not offer editing for a provider record', () => {
    source.platform_type = 'epic';
    render();
    expect(button('Edit record')).toBeUndefined();
    component.startEdit();
    component.saveEdit();
    expect(api.editPatientEntry).not.toHaveBeenCalled();
  });

  it('does not offer editing when rebuilding the record would drop stored fields', () => {
    record.resource_raw.dosage = [{text: 'Synthetic dosage'}];
    render();
    expect(button('Edit record')).toBeUndefined();
  });
});


const TEST_TEMPLATE = "        @if (editSavedMessage) {\n          <div class=\"alert mt-3 record-edit-status\" [class.alert-warning]=\"editReview.length > 0\" [class.alert-success]=\"editReview.length === 0\" role=\"status\">\n            <p class=\"mb-0\">{{editSavedMessage}}</p>\n            @if (editReview.length > 0) {\n              <ul class=\"mb-0 mt-2\">\n                @for (reason of editReview; track $index) {\n                  <li>{{reason}}</li>\n                }\n              </ul>\n              <a class=\"record-delete-link\" routerLink=\"/records/review\">Review corrected record</a>\n            }\n          </div>\n        }\n        @if (canEdit) {\n          @if (editing) {\n            <form class=\"record-edit-form\" aria-labelledby=\"edit-record-title\" (submit)=\"saveEdit($event)\">\n              <h2 id=\"edit-record-title\" class=\"h5\">Edit record</h2>\n              <fieldset [disabled]=\"editSaving\">\n                <label for=\"edit-record-name\">{{resourceType === 'AllergyIntolerance' ? 'What are you allergic to?' : 'Which medication?'}}</label>\n                <input id=\"edit-record-name\" name=\"name\" type=\"text\" class=\"form-control\" autocomplete=\"off\" autocapitalize=\"sentences\" enterkeyhint=\"done\" required [value]=\"editName\" (input)=\"editName = $any($event.target).value\">\n                @if (resourceType === 'MedicationStatement') {\n                  <label for=\"edit-record-status\">Are you still taking it?</label>\n                  <select id=\"edit-record-status\" name=\"status\" class=\"form-select\" (change)=\"editStatus = $any($event.target).value\">\n                    <option value=\"\" [selected]=\"editStatus === ''\">Not stated</option>\n                    <option value=\"active\" [selected]=\"editStatus === 'active'\">Yes, I am taking it</option>\n                    <option value=\"stopped\" [selected]=\"editStatus === 'stopped'\">No, I stopped</option>\n                  </select>\n                }\n                <label for=\"edit-record-date\">Date</label>\n                <input id=\"edit-record-date\" name=\"date\" type=\"date\" class=\"form-control\" [value]=\"editDate\" (input)=\"editDate = $any($event.target).value\">\n                @if (editError) {\n                  <div class=\"alert alert-danger mt-3\" role=\"alert\">\n                    {{editError}} <a class=\"record-delete-link\" [routerLink]=\"['/explore', sourceId]\">Return to Explore</a>\n                  </div>\n                }\n                <p class=\"mt-3 mb-0\">After saving, you will need to confirm the corrected record before it returns to your records.</p>\n                <div class=\"record-edit-buttons\">\n                  <button type=\"button\" class=\"btn btn-outline-secondary record-delete-button\" (click)=\"cancelEdit()\">Cancel</button>\n                  <button type=\"submit\" class=\"btn btn-primary record-delete-button\">{{editSaving ? 'Saving\u2026' : 'Save correction'}}</button>\n                </div>\n              </fieldset>\n            </form>\n          } @else {\n            <div class=\"record-delete-actions\">\n              <button type=\"button\" class=\"btn btn-outline-primary record-delete-button\" [disabled]=\"deleting\" (click)=\"startEdit()\">Edit record</button>\n            </div>\n          }\n        }\n        @if (canDelete && !editing) {\n          <div class=\"record-delete-actions\">\n            <button type=\"button\" class=\"btn btn-outline-danger record-delete-button\" aria-haspopup=\"dialog\" [disabled]=\"deleting\" (click)=\"askDelete(deleteDialog)\">Delete record</button>\n            @if (deleteError) {\n              <div class=\"alert alert-danger mt-2\" role=\"alert\">\n                {{deleteError}} <a class=\"record-delete-link\" [routerLink]=\"['/explore', sourceId]\">Return to Explore</a>\n              </div>\n            }\n            <dialog #deleteDialog class=\"record-delete-dialog\" aria-labelledby=\"delete-record-title\" aria-describedby=\"delete-record-description\" (cancel)=\"cancelDelete($event)\">\n              <h2 id=\"delete-record-title\" class=\"h5\">Delete this record?</h2>\n              <p id=\"delete-record-description\">This permanently deletes <strong>{{resourceTitle}}</strong>. You cannot undo this.</p>\n              <div class=\"record-delete-buttons\">\n                <button type=\"button\" class=\"btn btn-outline-secondary record-delete-button\" autofocus [disabled]=\"deleting\" (click)=\"deleteDialog.close()\">Cancel</button>\n                <button type=\"button\" class=\"btn btn-danger record-delete-button\" [disabled]=\"deleting\" (click)=\"deleteRecord(deleteDialog)\">{{deleting ? 'Deleting\u2026' : 'Delete permanently'}}</button>\n              </div>\n            </dialog>\n          </div>\n        }\n";
