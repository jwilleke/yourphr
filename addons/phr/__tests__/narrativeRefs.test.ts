import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { isNarrativeRefStub, NARRATIVE_REF_EXTENSION, recordName, recordValue } from '../display.js';
import { rowTitle } from '../sections.js';
import { narrativeTexts, readCcda } from '../importers/ccda.js';

// yourphr#1180: a C-CDA text pointer such as "#med9" must never be a record's title.
// Everything here is synthetic.
const ext = (ref: string) => [{ url: NARRATIVE_REF_EXTENSION, valueString: ref }];

describe('is this a narrative pointer stub?', () => {
  it('is for a "#" and an id, or the value of the concept\'s own narrative-reference extension', () => {
    expect(isNarrativeRefStub('#med9')).toBe(true);
    expect(isNarrativeRefStub('#cond-1.a_b')).toBe(true);
    expect(isNarrativeRefStub(' #med9 ')).toBe(true);
    expect(isNarrativeRefStub('Metformin 500 mg tablet', { extension: ext('Metformin 500 mg tablet') })).toBe(true);
  });
  it('is not for words that happen to contain a "#"', () => {
    for (const text of ['Dose #2', 'Batch #42', '#1 diagnosis', 'Metformin 500 mg tablet', '', '#', undefined, 7]) {
      expect(isNarrativeRefStub(text), String(text)).toBe(false);
    }
    // an extension that names a different pointer does not make the words a stub
    expect(isNarrativeRefStub('Metformin 500 mg tablet', { extension: ext('#med9') })).toBe(false);
  });
});

describe('a narrative pointer in a record\'s concept text', () => {
  const cases: [string, Record<string, unknown>][] = [
    ['MedicationRequest', { resourceType: 'MedicationRequest', medicationCodeableConcept: { text: '#med9', extension: ext('#med9'), coding: [{ display: 'Metformin 500 mg tablet' }] } }],
    ['Condition', { resourceType: 'Condition', code: { text: '#prob3', coding: [{ display: 'Essential hypertension' }] } }],
    ['Observation', { resourceType: 'Observation', code: { text: '#result12', coding: [{ display: 'Hemoglobin A1c' }] } }]
  ];
  it.each(cases)('%s falls through to the coding display', (_kind, resource) => {
    const display = JSON.stringify(resource).match(/"display":"([^"]+)"/)![1];
    expect(rowTitle(resource)).toEqual({ title: display, titleFrom: 'stated' });
    if (resource.resourceType !== 'MedicationRequest') expect(recordName(resource)).toBe(display);
  });

  it('does not show the pointer when there is no display either', () => {
    expect(recordName({ resourceType: 'Condition', code: { text: '#prob3', coding: [{ code: '59621000' }] } })).toBeUndefined();
    const { title, titleFrom } = rowTitle({ resourceType: 'MedicationRequest', medicationCodeableConcept: { text: '#med9' } });
    expect(title).not.toContain('#med9');
    expect(titleFrom).toBe('unnamed');
  });

  it('falls through to the next field the record states', () => {
    expect(recordName({ resourceType: 'Procedure', code: { text: '#proc1' }, description: 'Synthetic knee exam' })).toBe('Synthetic knee exam');
  });

  it('keeps text that has a "#" in it', () => {
    expect(recordName({ resourceType: 'Immunization', vaccineCode: { text: 'Dose #2', coding: [{ display: 'Influenza vaccine' }] } })).toBe('Dose #2');
    expect(recordName({ resourceType: 'Condition', code: { text: '#1 diagnosis' } })).toBe('#1 diagnosis');
    expect(rowTitle({ resourceType: 'MedicationRequest', medicationCodeableConcept: { text: 'Batch #42' } }).title).toBe('Batch #42');
  });

  it('is skipped in a value as well', () => {
    expect(recordValue({ resourceType: 'Observation', valueCodeableConcept: { text: '#val2', coding: [{ display: 'Positive' }] } })).toBe('Positive');
  });
});

describe('reading the section narrative of a C-CDA document', () => {
  it('maps each ID (any case of the attribute) to its plain words', () => {
    const xml = '<ClinicalDocument><component><section>'
      + '<text><table><tbody><tr ID="row1"><td ID="med9"><content>Metformin</content>  500&#160;mg <content styleCode="Bold">tablet</content> &amp; food</td><td id="med10">Lisinopril<br/>10 mg</td></tr></tbody></table>'
      + '<paragraph ID="empty1">  <content/> </paragraph></text>'
      + '</section></component></ClinicalDocument>';
    const map = narrativeTexts(xml);
    expect(map.get('med9')).toBe('Metformin 500 mg tablet & food');
    expect(map.get('med10')).toBe('Lisinopril 10 mg');
    expect(map.get('row1')).toBe('Metformin 500 mg tablet & food Lisinopril 10 mg');
    expect(map.has('empty1')).toBe(false);
  });
  it('ignores IDs outside a <text> block', () => {
    expect(narrativeTexts('<a><b ID="outside">words</b><text><i ID="in">more</i></text></a>').has('outside')).toBe(false);
  });
});

describe('a C-CDA document that points its code at the narrative', () => {
  const CCD = readFileSync(new URL('./fixtures/synthetic-ccd.xml', import.meta.url), 'utf8');
  const NARRATIVE = '<text><list><item>Lisinopril 10 mg tablet, once daily</item></list></text>';
  const CODE = '<code code="314076" codeSystem="2.16.840.1.113883.6.88" displayName="lisinopril 10 MG Oral Tablet"/>';
  const medOf = (xml: string) => {
    const got = readCcda(xml);
    if (!got.ok) throw new Error(got.reason);
    const med = got.resources.find((r) => r.resourceType === 'MedicationRequest')!;
    return med.medicationCodeableConcept as { text?: string; coding?: { display?: string }[]; extension?: unknown[] };
  };
  const pointing = (narrative: string, code: string) => {
    expect(CCD).toContain(NARRATIVE);
    expect(CCD).toContain(CODE);
    return CCD.replace(NARRATIVE, narrative).replace(CODE, code);
  };

  it('reads the pointer as the narrative\'s words, and keeps the pointer as provenance', () => {
    const cc = medOf(pointing(
      '<text><list><item><content ID="med9">Metformin 500 mg tablet</content></item></list></text>',
      '<code code="314076" codeSystem="2.16.840.1.113883.6.88"><originalText><reference value="#med9"/></originalText></code>'
    ));
    expect(cc.text).toBe('Metformin 500 mg tablet');
    expect(cc.extension).toEqual(ext('#med9'));
  });

  it('with no narrative for the pointer, drops the pointer and leaves the coding display as the name', () => {
    const cc = medOf(pointing(
      '<text><list><item><content ID="other">Something else</content></item></list></text>',
      '<code code="314076" codeSystem="2.16.840.1.113883.6.88"><translation code="860975" codeSystem="2.16.840.1.113883.6.88" displayName="Metformin 500 MG Oral Tablet"/><originalText><reference value="#missing"/></originalText></code>'
    ));
    // Medplum names the concept from the pointer; with no words for it, the coding's display is the name.
    expect(cc.text).not.toBe('#missing');
    expect(JSON.stringify(cc.coding)).toContain('Metformin 500 MG Oral Tablet');
    expect(cc.extension).toEqual(ext('#missing'));
    expect(rowTitle({ resourceType: 'MedicationRequest', medicationCodeableConcept: cc }).title).toBe('Metformin 500 MG Oral Tablet');
  });

  it('with neither narrative nor display, leaves the pointer as the document gave it', () => {
    const cc = medOf(pointing(NARRATIVE, '<code code="314076" codeSystem="2.16.840.1.113883.6.88"><originalText><reference value="#missing"/></originalText></code>'));
    expect(cc.text).toBe('#missing');
  });

  it('leaves words the document states alone, even when a pointer is also there', () => {
    const cc = medOf(pointing(
      '<text><list><item><content ID="med9">Metformin 500 mg tablet, twice daily</content></item></list></text>',
      '<code code="314076" codeSystem="2.16.840.1.113883.6.88" displayName="metformin 500 MG Oral Tablet"><originalText><reference value="#med9"/></originalText></code>'
    ));
    expect(cc.text).toBe('metformin 500 MG Oral Tablet');
  });

  it('gives a record the same id whether or not its pointer was read', () => {
    const withWords = readCcda(pointing(
      '<text><list><item><content ID="med9">Metformin 500 mg tablet</content></item></list></text>',
      '<code code="314076" codeSystem="2.16.840.1.113883.6.88"><originalText><reference value="#med9"/></originalText></code>'
    ));
    const withoutWords = readCcda(pointing(NARRATIVE, '<code code="314076" codeSystem="2.16.840.1.113883.6.88"><originalText><reference value="#med9"/></originalText></code>'));
    if (!withWords.ok || !withoutWords.ok) throw new Error('not read');
    const idOf = (r: typeof withWords) => r.resources.find((x) => x.resourceType === 'MedicationRequest')!.id;
    expect(idOf(withWords)).toBe(idOf(withoutWords));
  });
});
