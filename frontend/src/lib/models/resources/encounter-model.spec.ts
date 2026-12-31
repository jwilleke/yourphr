import { EncounterModel } from './encounter-model';
import {DocumentReferenceModel} from './document-reference-model';
import * as example1Fixture from "../../fixtures/r4/resources/encounter/example1.json"
import * as example2Fixture from "../../fixtures/r4/resources/encounter/example2.json"
import * as example3Fixture from "../../fixtures/r4/resources/encounter/example3.json"
import * as exampleFmhFixture from "../../fixtures/r4/resources/encounter/example-followmyhealth.json"
import * as exampleEpicHovFixture from "../../fixtures/r4/resources/encounter/example-epic-hov.json"


describe('EncounterModel', () => {
  it('should create an instance', () => {
    expect(new EncounterModel({})).toBeTruthy();
  });
  describe('with r4', () => {

    it('should parse example1.json', () => {
      const expected = new EncounterModel({})
      // periodEnd: string | undefined
      // periodStart: string | undefined
      // hasParticipant: boolean | undefined
      // locationDisplay: string | undefined
      // encounterType: string | undefined
      expected.resource_class = 'inpatient encounter'
      expected.resource_status = 'in-progress'
      expected.status_label = 'In progress'
      expected.subject = { reference: 'Patient/example' } // US Core MS
      // no type/serviceType → title falls back to class.display
      expected.display = 'inpatient encounter'
      // participant

      expect(new EncounterModel(example1Fixture)).toEqual(expected);
    });

    it('should parse example2.json', () => {
      const expected = new EncounterModel({})
      expected.period_end = '2015-01-17T16:30:00Z'
      expected.period_start = '2015-01-17T16:00:00Z'
      expected.has_participant = true
      expected.location_display = 'Client\'s home'
      expected.location_reference = { reference: '', display: 'Client\'s home' }
      // example2.json has no encounter-level `type`; encounter_type stays undefined (we no longer
      // synthesise it from location — that duplicated the Location row). The title instead falls
      // back through class.display below.
      expected.resource_class =  'home health'
      expected.resource_status = 'finished'
      expected.status_label = 'Finished'
      expected.subject = { reference: 'Patient/example' } // US Core MS
      expected.display = 'home health'
      expected.participant = [
        {
          display: 'Dr Adam Careful',
          reference: { reference: 'Practitioner/example', display: 'Dr Adam Careful' },
          text: undefined,
          periodStart: '2015-01-17T16:00:00+10:00',
          role: undefined,
        }
      ]

      expect(new EncounterModel(example2Fixture)).toEqual(expected);
    });

    it('should parse example3.json', () => {
      const expected = new EncounterModel({})
      // expected.periodEnd = '2015-01-17T16:30:00+10:00'
      // expected.periodStart = '2015-01-17T16:00:00+10:00'
      expected.has_participant = true
      // no location in example3 → location_display undefined (we dropped the 'Encounter' default)
      expected.encounter_type = [ { coding: [ Object({ system: 'http://snomed.info/sct', code: '11429006', display: 'Consultation' }) ] } ]
      expected.resource_class = 'ambulatory'
      expected.resource_status = 'finished'
      expected.status_label = 'Finished'
      expected.subject = { reference: 'Patient/f201', display: 'Roel' } // US Core MS
      expected.display = 'Consultation' // title from type.coding.display
      expected.reasonCode = [
        {
          text: 'The patient had fever peaks over the last couple of days. He is worried about these peaks.'
        }
      ]
      expected.participant = [
        { display: undefined,
          reference: Object({ reference: 'Practitioner/f201' }),
          text: undefined,
          periodStart: undefined,
          role: undefined
        }
      ]
      expected.code = { coding: [{ system: 'http://snomed.info/sct', code: '11429006', display: 'Consultation' }] }

      expect(new EncounterModel(example3Fixture)).toEqual(expected);
    });

    // Non-US-Core (FollowMyHealth): no type/serviceType, a class with a system but no code/display,
    // only a location. The title says what the record IS ("Visit") rather than borrowing the location
    // (which read as a department name, not a visit); the location stays on its own row and is not
    // synthesised into a type. No visit type is invented.
    it('should title a FollowMyHealth encounter "Visit", keeping the location as its own fact', () => {
      const model = new EncounterModel(exampleFmhFixture);
      expect(model.display).toEqual('Visit');
      expect(model.location_display).toEqual('Department of Primary Care - Family Medicine, Example');
      expect(model.encounter_type).toBeUndefined();
      expect(model.resource_class).toBeUndefined(); // #371
      expect(model.resource_status).toEqual('unknown');
      expect(model.status_label).toEqual('Unknown');
      expect(model.period_start).toEqual('2026-03-05');
      expect(model.meta_last_updated).toEqual('2026-03-05T20:21:12.744+00:00');
      expect(model.record_facts?.last_updated).toEqual('2026-03-05T20:21:12.744+00:00');
    });

    it('should not surface the FollowMyHealth FirstCreatedExtension, and title a bare visit "Visit"', () => {
      const model = new EncounterModel(exampleFmhFixture);
      expect(model.record_facts as any).not.toEqual(jasmine.objectContaining({first_recorded: jasmine.anything()}));
      expect(new EncounterModel({resourceType: 'Encounter'}).display).toEqual('Visit');
    });

    // FollowMyHealth names itself as the identifier assigner. Surface that name (once), never the raw
    // identifier values, and leave it undefined when no identifier names an assigner.
    it('should collect distinct identifier assigner display names', () => {
      expect(new EncounterModel(exampleFmhFixture).identifier_assigners).toEqual(['FollowMyHealth']);
      const twoFromSameAssigner = new EncounterModel({
        resourceType: 'Encounter',
        identifier: [
          {system: 'https://fhir.followmyhealth.com/id/global', value: 'a', assigner: {display: 'FollowMyHealth'}},
          {system: 'https://fhir.followmyhealth.com/id/interface', value: 'b', assigner: {display: ' FollowMyHealth '}},
          {system: 'https://fhir.followmyhealth.com/id/other', value: 'c'},
        ],
      });
      expect(twoFromSameAssigner.identifier_assigners).toEqual(['FollowMyHealth']);
      expect(new EncounterModel({resourceType: 'Encounter', identifier: [{value: 'x'}]}).identifier_assigners).toBeUndefined();
      expect(new EncounterModel(example1Fixture).identifier_assigners).toBeUndefined();
    });

    // Non-US-Core (Epic): class is a LOCAL patient-class code {code:"4", display:"HOV"} (NOT v3-ActCode
    // — Epic's spec defines class as the local patient class outside NL/DK). The legible label lives in
    // type[0].text ("Outpatient"), so the card title must surface that, never the raw local code "HOV".
    it('should title an Epic HOV encounter from type text, not the raw local class code (#262)', () => {
      const model = new EncounterModel(exampleEpicHovFixture);
      expect(model.display).toEqual('Outpatient'); // legible title from type[0].text
      // #371: the Epic-local class ("HOV", under Epic's OID system) is NOT a standard ActCode, so it is
      // suppressed — the card shows no cryptic "Class: HOV" line; the Type row + title carry the setting.
      expect(model.resource_class).toBeUndefined();
    });

  })

});
