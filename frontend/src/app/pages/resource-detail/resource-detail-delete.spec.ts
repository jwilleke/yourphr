import {ComponentFixture, TestBed} from '@angular/core/testing';
import {RouterTestingModule} from '@angular/router/testing';
import {ActivatedRoute, convertToParamMap, Router} from '@angular/router';
import {BehaviorSubject, of, Subject, throwError} from 'rxjs';
import {ResourceDetailComponent} from './resource-detail.component';
import {FastenApiService} from '../../services/fasten-api.service';

describe('ResourceDetailComponent deletion', () => {
  let fixture: ComponentFixture<ResourceDetailComponent>;
  let component: ResourceDetailComponent;
  let params: BehaviorSubject<ReturnType<typeof convertToParamMap>>;
  let api: jasmine.SpyObj<FastenApiService>;
  let navigate: jasmine.Spy;
  let record: any;
  let source: any;

  beforeEach(async () => {
    record = {
      source_id: 'source-1', source_resource_id: 'obs-1', source_resource_type: 'Observation',
      resource_raw: {
        resourceType: 'Observation', id: 'obs-1', code: {text: 'Synthetic weight'},
        meta: {source: 'yourphr://patient-ui'},
      },
    };
    source = {id: 'source-1', display: 'Added by you', platform_type: 'manual'};
    params = new BehaviorSubject(convertToParamMap({source_id: 'source-1', resource_id: 'obs-1'}));
    api = jasmine.createSpyObj('FastenApiService', ['getResourceBySourceId', 'getSource', 'deleteResourceFhir', 'getResourceGraph']);
    api.getResourceGraph.and.returnValue(of({results: {}} as never));
    api.getSource.and.callFake(() => of(source));
    api.getResourceBySourceId.and.callFake(() => of(record));
    api.deleteResourceFhir.and.returnValue(of({success: true}));
    await TestBed.configureTestingModule({
      declarations: [ResourceDetailComponent],
      imports: [RouterTestingModule],
      providers: [
        {provide: ActivatedRoute, useValue: {paramMap: params}},
        {provide: FastenApiService, useValue: api},
      ],
    }).overrideTemplate(ResourceDetailComponent, TEST_TEMPLATE).compileComponents();
    navigate = spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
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
  function dialog(): HTMLDialogElement {
    return fixture.nativeElement.querySelector('dialog');
  }

  it('asks for confirmation and deletes nothing when cancelled', () => {
    render();
    button('Delete record')!.click();
    expect(dialog().open).toBeTrue();
    expect(dialog().textContent).toContain('Synthetic weight');
    expect(api.deleteResourceFhir).not.toHaveBeenCalled();
    button('Cancel')!.click();
    expect(dialog().open).toBeFalse();
    expect(api.deleteResourceFhir).not.toHaveBeenCalled();
  });

  it('deletes a confirmed patient-entered record once and returns to Explore', () => {
    const pending = new Subject<any>();
    api.deleteResourceFhir.and.returnValue(pending);
    render();
    button('Delete record')!.click();
    button('Delete permanently')!.click();
    component.deleteRecord(dialog());
    expect(api.deleteResourceFhir).toHaveBeenCalledOnceWith('Observation', 'obs-1');
    expect(navigate).not.toHaveBeenCalled();
    pending.next({success: true});
    pending.complete();
    fixture.detectChanges();
    expect(navigate).toHaveBeenCalledWith(['/explore', 'source-1']);
  });

  it('keeps the record and shows an error when deletion fails', () => {
    api.deleteResourceFhir.and.returnValue(throwError(() => new Error('failed')));
    render();
    button('Delete record')!.click();
    button('Delete permanently')!.click();
    fixture.detectChanges();
    expect(dialog().open).toBeFalse();
    expect(navigate).not.toHaveBeenCalled();
    expect(fixture.nativeElement.querySelector('[role=alert]').textContent).toContain('Could not delete this record');
    expect(button('Delete record')!.disabled).toBeFalse();
  });

  it('does not offer deletion for a provider record, even if its metadata claims patient entry', () => {
    source.platform_type = 'epic';
    render();
    expect(button('Delete record')).toBeUndefined();
    component.deleteRecord(document.createElement('dialog'));
    expect(api.deleteResourceFhir).not.toHaveBeenCalled();
  });

  it('does not offer deletion for an uploaded file record', () => {
    delete record.resource_raw.meta;
    render();
    expect(button('Delete record')).toBeUndefined();
  });

  it('does not offer deletion for a projected implant procedure', () => {
    record.source_resource_type = 'Procedure';
    record.resource_raw.resourceType = 'Procedure';
    record.source_resource_id = 'implant#placement';
    render();
    expect(button('Delete record')).toBeUndefined();
  });

  it('removes deletion when navigation loads a provider record', () => {
    render();
    expect(button('Delete record')).toBeDefined();
    source = {id: 'provider', display: 'Provider', platform_type: 'epic'};
    record = {...record, source_id: 'provider'};
    params.next(convertToParamMap({source_id: 'provider', resource_id: 'obs-1'}));
    expect(component.canDelete).toBeFalse();
    fixture.destroy();
    render();
    expect(button('Delete record')).toBeUndefined();
  });
});

const TEST_TEMPLATE = "        @if (canDelete) {\n          <div class=\"record-delete-actions\">\n            <button type=\"button\" class=\"btn btn-outline-danger record-delete-button\" aria-haspopup=\"dialog\" [disabled]=\"deleting\" (click)=\"askDelete(deleteDialog)\">Delete record</button>\n            @if (deleteError) {\n              <div class=\"alert alert-danger mt-2\" role=\"alert\">\n                {{deleteError}} <a class=\"record-delete-link\" [routerLink]=\"['/explore', sourceId]\">Return to Explore</a>\n              </div>\n            }\n            <dialog #deleteDialog class=\"record-delete-dialog\" aria-labelledby=\"delete-record-title\" aria-describedby=\"delete-record-description\" (cancel)=\"cancelDelete($event)\">\n              <h2 id=\"delete-record-title\" class=\"h5\">Delete this record?</h2>\n              <p id=\"delete-record-description\">This permanently deletes <strong>{{resourceTitle}}</strong>. You cannot undo this.</p>\n              <div class=\"record-delete-buttons\">\n                <button type=\"button\" class=\"btn btn-outline-secondary record-delete-button\" autofocus [disabled]=\"deleting\" (click)=\"deleteDialog.close()\">Cancel</button>\n                <button type=\"button\" class=\"btn btn-danger record-delete-button\" [disabled]=\"deleting\" (click)=\"deleteRecord(deleteDialog)\">{{deleting ? 'Deleting…' : 'Delete permanently'}}</button>\n              </div>\n            </dialog>\n          </div>\n        }\n";
