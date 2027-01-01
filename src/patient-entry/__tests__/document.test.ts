import type { DocumentReference } from '@medplum/fhirtypes';
import { describe, expect, it } from 'vitest';
import { patientDocumentOf } from '../document.js';
import { NEEDS_REVIEW, PATIENT_ENTRY_SOURCE, PatientEntryError, PGHD_TAG, RECORD_ORIGIN, buildPatientRecord } from '../index.js';
import { VISIT_ORIGINAL_DATE, VISIT_REVIEW_REASON } from '../visit.js';

const NOW = new Date('2026-09-23T10:30:00.000Z');
const source: DocumentReference = {
  resourceType: 'DocumentReference',
  id: 'upload-doc-1',
  status: 'current',
  author: [{ reference: 'Practitioner/synthetic', display: 'Synthetic clinician' }],
  content: [{ attachment: { contentType: 'application/pdf', url: 'Binary/upload-1', title: 'Synthetic.pdf' } }],
};
const context = { subject: 'Patient/self-1', document: patientDocumentOf(source, 'upload-doc-1') };

describe('a document the patient uploads (yourphr#1271)', () => {
  it.each(['document', 'documents', ' Document '])('is a DocumentReference by the uploader that keeps the original authors (%s)', (kind) => {
    const { resource, review, sortTitle } = buildPatientRecord(
      { kind, name: '  Synthetic discharge letter  ', status: 'Current', document: 'upload-doc-1', original_author: 'Synthetic second clinician', effective_date_time: '2026-09-20' },
      NOW, context);
    const doc = resource as DocumentReference;
    expect(doc).toMatchObject({
      resourceType: 'DocumentReference',
      status: 'current',
      type: { text: 'Synthetic discharge letter' },
      subject: { reference: 'Patient/self-1' },
      content: source.content,
      context: { related: [{ reference: 'DocumentReference/upload-doc-1' }], period: { start: '2026-09-20' } },
    });
    expect(doc.author?.[0]).toEqual({ reference: 'Patient/self-1' });
    expect(doc.author?.[1]).toEqual(source.author?.[0]);
    expect(doc.author?.[2]?.display).toBe('Synthetic second clinician');
    expect(doc.author).toHaveLength(3);
    expect(sortTitle).toBe('Synthetic discharge letter');
    expect(doc.type?.coding).toBeUndefined();
    expect(doc).not.toHaveProperty('note');
    expect(review).toHaveLength(1);
    expect(doc.extension).toEqual(review.map((reason) => ({ url: VISIT_REVIEW_REASON, valueString: reason })));
    expect(doc.meta).toEqual({
      source: PATIENT_ENTRY_SOURCE,
      tag: [{ ...PGHD_TAG }, { system: RECORD_ORIGIN, code: NEEDS_REVIEW, display: 'Needs review' }],
    });
  });

  it.each([undefined, 'constructor', 'entered-in-error'])('invents neither a status (%s), a date, an author nor a file', (status) => {
    const { resource, review } = buildPatientRecord({ kind: 'document', vital: 'Synthetic letter', status }, NOW, { subject: 'Patient/self-1' });
    expect(resource).not.toHaveProperty('status');
    expect(resource).not.toHaveProperty('context');
    expect(resource).not.toHaveProperty('date');
    expect(resource).not.toHaveProperty('note');
    expect(resource).toMatchObject({
      author: [{ reference: 'Patient/self-1' }],
      _status: { extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: 'unknown' }] },
    });
    expect((resource as DocumentReference).author).toHaveLength(1);
    expect(review).toHaveLength(3);
    if (status) expect(review.join(' ')).toContain(status);
  });

  it.each(['2026', '2026-09', '2024-02-29'])('keeps the stated document date %s', (date) => {
    const { resource, review } = buildPatientRecord({ kind: 'document', name: 'Synthetic letter', status: 'current', effective_date_time: date }, NOW, context);
    expect((resource as DocumentReference).context?.period).toEqual({ start: date });
    expect(review).toHaveLength(1);
  });

  it.each(['next spring', '2026-02-29'])('keeps a date that cannot be read as written: %s', (date) => {
    const { resource, review } = buildPatientRecord({ kind: 'document', name: 'Synthetic letter', status: 'current', effective_date_time: date }, NOW, context);
    expect((resource as DocumentReference).extension).toContainEqual({ url: VISIT_ORIGINAL_DATE, valueString: date });
    expect(review).toHaveLength(2);
  });

  it('keeps the name of an author contained in the original document', () => {
    const contained: DocumentReference = {
      ...source,
      contained: [{ resourceType: 'Practitioner', id: 'p1', name: [{ text: 'Synthetic contained clinician' }] }],
      author: [{ reference: '#p1' }],
    };
    expect(patientDocumentOf(contained, 'upload-doc-1').authors).toEqual([{ display: 'Synthetic contained clinician' }]);
  });

  it.each([
    { name: ' ' },
    { name: 3 },
    { name: 'Synthetic letter', status: 3 },
    { name: 'Synthetic letter', document: 3 },
    { name: 'Synthetic letter', original_author: 3 },
    { name: 'Synthetic letter', effective_date_time: 3 },
  ])('refuses an empty document or a field that is not text: %j', (fields) => {
    expect(() => buildPatientRecord({ kind: 'document', ...fields } as never, NOW, context)).toThrow(PatientEntryError);
  });
});
