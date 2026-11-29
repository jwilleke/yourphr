import { TestBed } from '@angular/core/testing';
import { RouterTestingModule } from '@angular/router/testing';
import { of } from 'rxjs';

import { TableComponent, displayTableValue } from './table.component';
import { toReferenceList } from './table-row-item';
import { ReferenceDisplayService } from '../../../../services/reference-display.service';
import { recordFacts, sourceStatus } from '../../../../../lib/utils/record-facts';
import { fhirModelFactory } from '../../../../../lib/models/factory';
import { ResourceType } from '../../../../../lib/models/constants';
import { sameDay } from '../../../../../lib/utils/implant-date';

// A FollowMyHealth-shaped Condition: no card-specific code reads its identifier assigner, first-
// created stamp or notes — the shared table shows them for every type.
const fmhCondition = {
  resourceType: 'Condition',
  id: 'c1',
  meta: {
    lastUpdated: '2026-08-25T14:25:44.235Z',
    extension: [{url: 'https://fhir.followmyhealth.com/api/FirstCreatedExtension?_format=application/json', valueInstant: '2026-03-18T18:28:34.774+00:00'}],
  },
  identifier: [
    {system: 'https://fhir.followmyhealth.com/id/global', value: 'c1', assigner: {display: 'FollowMyHealth'}},
    {system: 'https://fhir.followmyhealth.com/id/interface', value: '1:x:Condition,2', assigner: {display: 'FollowMyHealth'}},
  ],
  code: {text: 'Example condition'},
  subject: {reference: 'Patient/5789a229_abc'},
};

describe('shared record facts on every card (fhir-ui-table)', () => {
  function render(model: any, tableData: any[] = []): HTMLElement {
    TestBed.configureTestingModule({
      imports: [TableComponent, RouterTestingModule],
      providers: [{provide: ReferenceDisplayService, useValue: {resolve: () => of(null)}}],
    });
    const f = TestBed.createComponent(TableComponent);
    f.componentInstance.displayModel = model;
    f.componentInstance.tableData = tableData;
    f.detectChanges();
    return f.nativeElement as HTMLElement;
  }
  function rows(el: HTMLElement): Record<string, string> {
    const out: Record<string, string> = {};
    el.querySelectorAll('tr').forEach((tr) => {
      if ((tr as HTMLElement).hidden) { return; }
      const cells = tr.querySelectorAll('td');
      out[cells[0].textContent!.trim()] = cells[1].textContent!.replace(/\s+/g, ' ').trim();
    });
    return out;
  }

  it('the factory reads the facts for any resource type', () => {
    const model = fhirModelFactory(ResourceType.Condition, {resource_raw: fmhCondition, source_id: 's1', source_resource_id: 'c1'});
    expect(model.record_facts).toEqual({
      assigners: ['FollowMyHealth'],
      first_recorded: '2026-03-18T18:28:34.774+00:00',
      last_updated: '2026-08-25T14:25:44.235Z',
      notes: undefined,
      source_status: undefined,
    });
  });

  it('appends Record from / First recorded / Last updated, de-duplicated, names only', () => {
    const model = fhirModelFactory(ResourceType.Condition, {resource_raw: fmhCondition, source_id: 's1', source_resource_id: 'c1'});
    const r = rows(render(model));
    expect(r['Record from']).toBe('FollowMyHealth');
    expect(r['First recorded']).toMatch(/^Mar 18, 2026, \d{1,2}:\d{2} [AP]M$/);
    expect(r['Last updated']).toMatch(/^Aug 25, 2026, \d{1,2}:\d{2} [AP]M$/);
    expect(JSON.stringify(r)).not.toContain('Condition,2');
  });

  it('keeps a card\'s own row instead of repeating it', () => {
    const model = {source_id: 's1', record_facts: {last_updated: '2026-08-25T14:25:44Z', notes: ['a']}} as any;
    const el = render(model, [
      {label: 'Last updated', data: 'card value', enabled: true},
      {label: 'Note', data: 'card note', enabled: true},
    ]);
    const labels = Array.from(el.querySelectorAll('tr')).filter((tr) => !(tr as HTMLElement).hidden).map((tr) => tr.querySelector('td')!.textContent!.trim());
    expect(labels).toEqual(['Last updated', 'Note']);
  });

  it('shows notes with their line breaks and a vendor status beside (not instead of) the FHIR status', () => {
    const model = {source_id: 's1', record_facts: {assigners: ['FollowMyHealth'], notes: ['Line one\nLine two'], source_status: 'Resolved'}} as any;
    const el = render(model, [{label: 'Status', data: 'Unknown', enabled: true}]);
    const r = rows(el);
    expect(r['Status']).toBe('Unknown');
    expect(r['FollowMyHealth lists it as']).toBe('Resolved');
    expect((el.querySelector('.fhir-ui-note') as HTMLElement).textContent).toBe('Line one\nLine two');
  });

  it('adds nothing when a model has no facts', () => {
    expect(rows(render({source_id: 's1'} as any))).toEqual({});
  });
});

describe('displayTableValue — one date format on every card', () => {
  it('formats whole FHIR dates at their stated precision and dateTimes with time', () => {
    expect(displayTableValue('2026-03-18')).toBe('Mar 18, 2026');
    expect(displayTableValue('2026-03')).toBe('Mar 2026');
    expect(displayTableValue('2026-03-18T13:28:34-05:00')).toMatch(/^Mar 18, 2026, \d{1,2}:\d{2} [AP]M$/);
  });
  it('leaves everything else exactly as given', () => {
    expect(displayTableValue('2026')).toBe('2026');
    expect(displayTableValue('Seen 2026-03-18 in clinic')).toBe('Seen 2026-03-18 in clinic');
    expect(displayTableValue('unknown')).toBe('unknown');
    expect(displayTableValue(5 as any)).toBe(5);
  });
});

describe('record-facts helpers', () => {
  it('reads a FollowMyHealth *StatusType status only from that extension', () => {
    expect(sourceStatus({extension: [{url: 'https://fhir.followmyhealth.com/api/ProcedureExtension', valueCoding: {system: 'https://fhir.followmyhealth.com/api/ProcedureStatusType/codesystem', display: 'Resolved'}}]})).toBe('Resolved');
    expect(sourceStatus({extension: [{url: 'https://example.org/other', valueCoding: {system: 'https://example.org/cs', display: 'X'}}]})).toBeUndefined();
    expect(recordFacts({resourceType: 'Observation'})).toBeUndefined();
  });
  it('sameDay compares the stated calendar day', () => {
    expect(sameDay('2026-03-18', '2026-03-18T23:00:00Z')).toBeTrue();
    expect(sameDay('2026-03-18', '2026-03-19')).toBeFalse();
    expect(sameDay(undefined, '2026-03-19')).toBeFalse();
  });
  it('toReferenceList keeps stated names and references, drops empties', () => {
    expect(toReferenceList([{reference: 'Practitioner/1'}, {display: 'Dr X'}, null, {}])).toEqual([
      {role: undefined, reference: 'Practitioner/1', display: undefined},
      {role: undefined, reference: undefined, display: 'Dr X'},
    ]);
  });
});
