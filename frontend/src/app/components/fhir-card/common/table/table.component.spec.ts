import { ComponentFixture, TestBed } from '@angular/core/testing';

import { TableComponent } from './table.component';
import { TableRowItemDataType } from './table-row-item';
import { RouterTestingModule } from '@angular/router/testing';
import { FastenDisplayModel } from 'src/lib/models/fasten/fasten-display-model';
import { of } from 'rxjs';
import { ReferenceDisplayService } from '../../../../services/reference-display.service';

describe('TableComponent', () => {
  let component: TableComponent;
  let fixture: ComponentFixture<TableComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [ TableComponent, RouterTestingModule ]
    })
    .compileComponents();

    fixture = TestBed.createComponent(TableComponent);
    component = fixture.componentInstance;
    component.displayModel = {
      source_id: '123-456-789=',
    } as FastenDisplayModel,
    component.tableData = [
      {
        enabled: true,
        label: 'hello',
        data_type: TableRowItemDataType.Reference,
        data: {
          reference: 'aHR0cHM6Ly93d3cubWVyY3kubmV0L3NpdGVzL2RlZmF1bHQvZmlsZXMvZG9jdG9yX2ltYWdlcy9kZXNrdG9wLzE2NTk4ODYwNTktbS5qcGc=',
          display: 'binary'
        }
      }
    ]
    fixture.detectChanges();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  it('encodes urls properly', () => {
    spyOn(console, 'log').and.callThrough();
    const link = fixture.debugElement.nativeElement.querySelector('a');

    expect(link.href).toContain(
      '/explore/123-456-789%3D/resource/aHR0cHM6Ly93d3cubWVyY3kubmV0L3NpdGVzL2RlZmF1bHQvZmlsZXMvZG9jdG9yX2ltYWdlcy9kZXNrdG9wLzE2NTk4ODYwNTktbS5qcGc%3D'
    );
  });

  describe('bare references', () => {
    function build(resolver: any, tableData: any[]): HTMLElement {
      TestBed.resetTestingModule();
      TestBed.configureTestingModule({
        imports: [TableComponent, RouterTestingModule],
        providers: [{provide: ReferenceDisplayService, useValue: resolver}],
      });
      const f = TestBed.createComponent(TableComponent);
      f.componentInstance.displayModel = {source_id: 'source-1'} as FastenDisplayModel;
      f.componentInstance.tableData = tableData;
      f.detectChanges();
      return f.nativeElement as HTMLElement;
    }

    it('shows the resolved name, not the FHIR id, and links to where the record really opens', () => {
      const el = build(
        {resolve: (_s: string, ref: string) => of(ref === 'Encounter/p_e1' ? {label: 'Visit · 2026-03-05', reference: 'Encounter/e1'} : {label: 'Peter Chalmers', reference: ref})},
        [
          {enabled: true, label: 'Patient', data_type: TableRowItemDataType.Reference, data: {reference: 'Patient/5789a229'}},
          {enabled: true, label: 'Visit', data_type: TableRowItemDataType.Reference, data: {reference: 'Encounter/p_e1'}},
        ]);
      const links = el.querySelectorAll('a');
      expect(links[0].textContent!.trim()).toBe('Peter Chalmers');
      expect(links[0].getAttribute('href')).toBe('/explore/source-1/resource/Patient%2F5789a229');
      expect(links[1].textContent!.trim()).toBe('Visit · 2026-03-05');
      expect(links[1].getAttribute('href')).toBe('/explore/source-1/resource/Encounter%2Fe1');
    });

    it('falls back to a plain label when the record cannot be read; keeps a display the record sent', () => {
      const resolver = {resolve: jasmine.createSpy('resolve').and.returnValue(of(null))};
      const el = build(resolver, [
        {enabled: true, label: 'Visit', data_type: TableRowItemDataType.Reference, data: {reference: 'Encounter/5789a229_07568f91'}},
        {enabled: true, label: 'By', data_type: TableRowItemDataType.Reference, data: {reference: 'Practitioner/1', display: 'Dr Bo Chen'}},
        {enabled: true, label: 'Named only', data_type: TableRowItemDataType.Reference, data: {display: 'Ann Lee'}},
      ]);
      const text = el.textContent!;
      expect(text).toContain('Visit record');
      expect(text).not.toContain('5789a229');
      expect(text).toContain('Dr Bo Chen');
      expect(text).toContain('Ann Lee');
      expect(resolver.resolve.calls.allArgs()).toEqual([
        ['source-1', 'Encounter/5789a229_07568f91'],
        ['source-1', 'Practitioner/1'],
      ]);
      expect(el.querySelectorAll('a').length).toBe(0);
    });
  });
});
