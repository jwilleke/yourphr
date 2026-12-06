/**
 * Clinical & Social History Findings (yourphr#1113). Synthetic records only — every value invented.
 */
import { describe, expect, it } from 'vitest';
import type { InputResource } from '../../conditions/index.js';
import { reconcileConditions } from '../../conditions/index.js';
import { GROUP_LOINC_SDOH, GROUP_OCCUPATION, GROUP_OTHER, GROUP_PROBLEMS, GROUP_TOBACCO, codeSystemOf, isSdohObservation, observationGroup, sdohFindings, valueText } from '../index.js';
import { LOINC_SDOH_GROUP, LOINC_SDOH_GROUP_CODES, SDOHCC_CATEGORY_SYSTEM } from '../groups.js';

const LOINC = 'http://loinc.org';
const SNOMED = 'http://snomed.info/sct';
const ICD10CM = 'http://hl7.org/fhir/sid/icd-10-cm';
const OBS_CAT = 'http://terminology.hl7.org/CodeSystem/observation-category';
const US_CORE_CAT = 'http://hl7.org/fhir/us/core/CodeSystem/us-core-category';

const input = (raw: Record<string, unknown>, sourceId = 'source-1'): InputResource =>
  ({ sourceResourceType: String(raw['resourceType']), sourceResourceId: String(raw['id']), sourceId, raw });
const cat = (system: string, code: string) => ({ coding: [{ system, code }] });

const smoking = {
  resourceType: 'Observation', id: 'o-smoke', status: 'final', category: [cat(OBS_CAT, 'social-history')],
  meta: { profile: ['http://hl7.org/fhir/us/core/StructureDefinition/us-core-smokingstatus|9.0.0'] },
  code: { coding: [{ system: LOINC, code: '72166-2', display: 'Tobacco smoking status' }] },
  valueCodeableConcept: { coding: [{ system: SNOMED, code: '8517006', display: 'Ex-smoker' }] },
  effectiveDateTime: '2024-03-01', performer: [{ reference: 'Practitioner/pr-1' }],
};
const hunger = {
  resourceType: 'Observation', id: 'o-hunger', status: 'final', category: [cat(US_CORE_CAT, 'sdoh'), cat(OBS_CAT, 'survey')],
  code: { coding: [{ system: LOINC, code: '88122-7', display: 'Worried food would run out' }] },
  valueCodeableConcept: { coding: [{ system: LOINC, code: 'LA28397-0', display: 'Often true' }] },
  effectiveDateTime: '2024-05-02', performer: [{ reference: 'Patient/p-1' }],
};
const housing = {
  resourceType: 'Observation', id: 'o-housing', status: 'final',
  category: [cat(US_CORE_CAT, 'sdoh'), cat(SDOHCC_CATEGORY_SYSTEM, 'housing-instability')],
  code: { text: 'Worried about losing housing', coding: [{ system: 'urn:local', code: 'H1' }] }, valueBoolean: true,
};
const job = {
  resourceType: 'Observation', id: 'o-job', status: 'final', category: [cat(OBS_CAT, 'social-history')],
  code: { coding: [{ system: LOINC, code: '11341-5', display: 'History of Occupation' }] },
  valueCodeableConcept: { text: 'Carpenter' }, effectivePeriod: { start: '2001-06', end: '2019-12-31' },
  component: [{ code: { coding: [{ system: LOINC, code: '86188-0' }], text: 'Industry' }, valueCodeableConcept: { text: 'Construction' } }],
};
const uncodedSocial = { resourceType: 'Observation', id: 'o-other', status: 'final', category: [cat(OBS_CAT, 'social-history')], code: { text: 'Exercise habits' }, valueString: 'Walks daily' };
const lab = { resourceType: 'Observation', id: 'o-lab', status: 'final', category: [cat(OBS_CAT, 'laboratory')], code: { coding: [{ system: LOINC, code: '718-7' }] } };
const mistaken = { ...uncodedSocial, id: 'o-error', status: 'entered-in-error' };

const homeless = {
  resourceType: 'Condition', id: 'c-homeless', category: [cat('http://terminology.hl7.org/CodeSystem/condition-category', 'problem-list-item'), cat(US_CORE_CAT, 'sdoh')],
  code: { text: 'Homelessness', coding: [{ system: ICD10CM, code: 'Z59.00', display: 'Homelessness, unspecified' }, { system: SNOMED, code: '32911000' }, { system: 'http://hl7.org/fhir/sid/icd-9-cm', code: 'V60.0' }] },
  clinicalStatus: { coding: [{ code: 'active' }] }, onsetDateTime: '2023-01-10',
};
const livesAlone = { resourceType: 'Condition', id: 'c-alone', code: { text: 'Lives alone' }, identifier: [{ value: 'urn:vendor:PersonalHealthConsideration,77' }] };
const formerlyUnemployed = {
  resourceType: 'Condition', id: 'c-unemployed', category: [cat('http://terminology.hl7.org/CodeSystem/condition-category', 'health-concern'), cat(SDOHCC_CATEGORY_SYSTEM, 'employment-status')],
  code: { text: 'Unemployed' }, clinicalStatus: { coding: [{ code: 'inactive' }] },
};
const formerlyUnemployedEnded = { ...formerlyUnemployed, id: 'c-unemployed-ended', code: { text: 'Unemployed (ended)' }, abatementDateTime: '2022-02-01' };
const refuted = { resourceType: 'Condition', id: 'c-refuted', category: [cat(US_CORE_CAT, 'sdoh')], code: { text: 'Food insecurity' }, verificationStatus: { coding: [{ code: 'refuted' }] } };
const diabetes = { resourceType: 'Condition', id: 'c-dm', category: [cat('http://terminology.hl7.org/CodeSystem/condition-category', 'problem-list-item')], code: { coding: [{ system: SNOMED, code: '44054006' }], text: 'Diabetes' } };

const findings = sdohFindings(
  [smoking, hunger, housing, job, uncodedSocial, lab, mistaken].map((r) => input(r)),
  [homeless, livesAlone, formerlyUnemployed, formerlyUnemployedEnded, refuted, diabetes].map((r) => input(r)),
);
const byId = (id: string) => findings.find((f) => f.sourceResourceId === id);

describe('which records are findings', () => {
  it('takes Observations by their stated sdoh / social-history / SDOHCC-domain category, and nothing else', () => {
    expect(isSdohObservation(lab)).toBe(false);
    expect(byId('o-lab')).toBeUndefined();
    expect(['o-smoke', 'o-hunger', 'o-housing', 'o-job', 'o-other'].every((id) => byId(id))).toBe(true);
  });

  it('omits entered-in-error Observations and refuted Conditions; leaves real problems on Medical Concerns', () => {
    expect(byId('o-error')).toBeUndefined();
    expect(byId('c-refuted')).toBeUndefined();
    expect(byId('c-dm')).toBeUndefined();
  });

  it('a stated sdoh category wins over problem-list-item in the condition classifier (US Core SDOH problem)', () => {
    expect(reconcileConditions([input(homeless)])[0]?.category).toBe('sdoh');
    expect(byId('c-homeless')?.group).toEqual(GROUP_PROBLEMS);
  });
});

describe('status — only as the source states it', () => {
  it('never reads Observation.status as a finding status; an end date reads Resolved', () => {
    expect(byId('o-smoke')?.status).toBe('');
    expect(byId('o-job')?.status).toBe('Resolved');
    expect(byId('o-job')?.end).toBe('2019-12-31');
  });

  it('Condition: active is Active; inactive is Resolved only with an end date; nothing stated is empty', () => {
    expect(byId('c-homeless')?.status).toBe('Active');
    expect(byId('c-unemployed')?.status).toBe('');
    expect(byId('c-unemployed-ended')?.status).toBe('Resolved');
    expect(byId('c-alone')?.status).toBe('');
  });
});

describe('codes — the provided SNOMED CT, ICD-10(-CM) and LOINC codings, none added', () => {
  it('keeps question (code) and answer (value) codings apart, labelled by system', () => {
    expect(byId('o-smoke')?.codings).toEqual([
      { system: 'LOINC', code: '72166-2', display: 'Tobacco smoking status', part: 'code' },
      { system: 'SNOMED CT', code: '8517006', display: 'Ex-smoker', part: 'value' },
    ]);
  });

  it('drops ICD-9 and local codes; an uncoded record has none', () => {
    expect(byId('c-homeless')?.codings.map((c) => `${c.system} ${c.code}`)).toEqual(['ICD-10-CM Z59.00', 'SNOMED CT 32911000']);
    expect(byId('o-housing')?.codings).toEqual([]);
    expect(byId('c-alone')?.codings).toEqual([]);
  });

  it('recognises the pre-2022 OID forms', () => {
    expect(codeSystemOf('urn:oid:2.16.840.1.113883.6.96')).toBe('SNOMED CT');
    expect(codeSystemOf('urn:oid:2.16.840.1.113883.6.1')).toBe('LOINC');
    expect(codeSystemOf('urn:oid:2.16.840.1.113883.6.90')).toBe('ICD-10-CM');
    expect(codeSystemOf('http://hl7.org/fhir/sid/icd-10')).toBe('ICD-10');
    expect(codeSystemOf('http://hl7.org/fhir/sid/icd-9-cm')).toBeUndefined();
  });
});

describe('grouping — only on a signal the record carries', () => {
  it('a stated SDOHCC domain names the card', () => {
    expect(byId('o-housing')?.group).toMatchObject({ key: 'housing-instability', label: 'Housing Instability', basis: 'sdohcc-category' });
    expect(byId('c-unemployed')?.group).toMatchObject({ key: 'employment-status', basis: 'sdohcc-category' });
  });

  it('US Core profiles (declared, or their own code) give Smoking status and Occupation', () => {
    expect(byId('o-smoke')?.group).toEqual(GROUP_TOBACCO);
    expect(byId('o-job')?.group).toEqual(GROUP_OCCUPATION);
    expect(observationGroup({ code: { coding: [{ system: LOINC, code: '72166-2' }] } })).toEqual(GROUP_TOBACCO);
  });

  it('a LOINC code in LG51306-5 is an SDOH assessment; anything else is Other', () => {
    expect(LOINC_SDOH_GROUP_CODES.has('88122-7')).toBe(true);
    expect(byId('o-hunger')?.group).toEqual(GROUP_LOINC_SDOH);
    expect(byId('o-other')?.group).toEqual(GROUP_OTHER);
    expect(byId('c-alone')?.group).toEqual(GROUP_PROBLEMS);
  });

  it('cards come out in order: domains, then profile groups, then Other', () => {
    const orders = findings.map((f) => f.group.order);
    expect([...orders].sort((a, b) => a - b)).toEqual(orders);
  });
});

describe('what the row says', () => {
  it('title, answer and dates are the source\'s own', () => {
    expect(byId('o-smoke')).toMatchObject({ title: 'Tobacco smoking status', value: 'Ex-smoker', start: '2024-03-01' });
    expect(byId('o-job')).toMatchObject({ value: 'Carpenter; Industry: Construction', start: '2001-06' });
    expect(byId('o-housing')?.value).toBe('Yes');
    expect(byId('c-homeless')?.start).toBe('2023-01-10');
    expect(valueText({ valueQuantity: { value: 20, unit: 'pack-years' } })).toBe('20 pack-years');
  });

  it('a Patient performer is self-reported; a practitioner\'s is not', () => {
    expect(byId('o-hunger')?.selfReported).toBe(true);
    expect(byId('o-smoke')?.selfReported).toBe(false);
  });
});

describe('the shipped LG51306-5 membership is the official expansion', () => {
  it('is LOINC 2.83, 276 codes, and does not invent members such as PRAPARE 93025-5', () => {
    expect(LOINC_SDOH_GROUP.loincVersion).toBe('2.83');
    expect(LOINC_SDOH_GROUP_CODES.size).toBe(276);
    expect(LOINC_SDOH_GROUP_CODES.has('88122-7')).toBe(true);
    expect(LOINC_SDOH_GROUP_CODES.has('93025-5')).toBe(false);
  });
});
