/**
 * A document the PATIENT uploaded, as a DocumentReference (yourphr#1271).
 *
 * The entry points at a document already in the person's records, so the file is kept once and the
 * existing viewer opens it. The first author is the person who uploaded it; authors the document
 * itself names are kept after them. DocumentReference has no note field; review reasons are kept as
 * extensions on the record, as for a visit.
 */
import type { DocumentReference, DocumentReferenceContent, Element, Extension } from '@medplum/fhirtypes';
import { type BuiltRecord, type PatientDocument, type PatientEntryContext, type PatientEntryRequest, PatientEntryError, isFhirDate, stamp } from './shared.js';
import { VISIT_ORIGINAL_DATE, VISIT_REVIEW_REASON } from './visit.js';

export const DOCUMENT_KINDS = ['document', 'documents', 'documentreference'];
/** Marks the original author the person named themselves, so a correction keeps it apart from the document's own authors. */
export const STATED_DOCUMENT_AUTHOR = 'https://yourphr.org/fhir/StructureDefinition/patient-entry-stated-author';

type Author = NonNullable<DocumentReference['author']>[number];

const STATUS = new Map<string, DocumentReference['status']>([
  ['current', 'current'],
  ['superseded', 'superseded'],
]);

function text(value: unknown, message: string): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new PatientEntryError(message);
  return value.trim();
}

const unknown = (): Element => ({
  extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: 'unknown' }],
});

export const isStatedDocumentAuthor = (author: Author): boolean =>
  (author.extension ?? []).some((e) => e.url === STATED_DOCUMENT_AUTHOR);

export const isDocumentKind = (kind: unknown): boolean =>
  typeof kind === 'string' && DOCUMENT_KINDS.includes(kind.trim().toLowerCase());

/** The parts of a stored document a patient entry uses. The stored document itself is never changed. */
export function patientDocumentOf(source: DocumentReference, id: string): PatientDocument {
  const authors = (source.author ?? []).map((author) => {
    const copy = structuredClone(author);
    if (copy.extension) {
      const rest = copy.extension.filter((e) => e.url !== STATED_DOCUMENT_AUTHOR);
      if (rest.length) copy.extension = rest;
      else delete copy.extension;
    }
    // A contained author exists only inside the original document; keep the name it gave.
    if (copy.reference?.startsWith('#')) {
      const held = source.contained?.find((r) => '#' + r.id === copy.reference) as
        | { name?: string | { text?: string; family?: string; given?: string[] }[] }
        | undefined;
      const named = held?.name;
      const display = typeof named === 'string'
        ? named
        : named?.[0]?.text || [...(named?.[0]?.given ?? []), named?.[0]?.family ?? ''].filter(Boolean).join(' ');
      delete copy.reference;
      if (!copy.display && display) copy.display = display;
    }
    return copy;
  }).filter((author) => Object.keys(author).length > 0);
  return {
    reference: 'DocumentReference/' + id,
    content: structuredClone(source.content ?? []),
    authors,
  };
}

export function buildPatientDocument(req: PatientEntryRequest, _now = new Date(), context: PatientEntryContext = { subject: '' }): BuiltRecord {
  const name = text(req.name ?? req.vital, 'Enter the name of the document as text.');
  if (name === '') throw new PatientEntryError('Enter the name of the document to save this record.');
  const status = text(req.status, 'Enter the status of the document as text.');
  const originalAuthor = text(req.original_author, 'Enter the name of the document\'s original author as text.');
  text(req.document, 'Choose a document from your uploaded documents.');
  const date = text(req.effective_date_time, 'Enter the date of the document as text.');

  const review: string[] = [
    '"' + name + '" is stored exactly as you wrote it — nothing has matched it to a known kind of document yet',
  ];

  const linked = context.document;
  const content: DocumentReferenceContent[] = linked?.content.length
    ? structuredClone(linked.content)
    : [{ attachment: unknown() }];
  if (!linked?.content.length) {
    review.push('This record has no document attached. Choose a document you uploaded on the Sources page.');
  }

  const authors: Author[] = context.subject !== '' ? [{ reference: context.subject } as Author] : [];
  for (const author of linked?.authors ?? []) {
    if (!authors.some((held) => JSON.stringify(held) === JSON.stringify(author))) authors.push(structuredClone(author));
  }
  if (originalAuthor !== '') {
    authors.push({ display: originalAuthor, extension: [{ url: STATED_DOCUMENT_AUTHOR, valueBoolean: true }] });
  }

  const doc = {
    resourceType: 'DocumentReference',
    type: { text: name },
    content,
  } as DocumentReference & { _status?: Element };
  if (context.subject !== '') doc.subject = { reference: context.subject };
  if (authors.length) doc.author = authors;
  if (linked) doc.context = { related: [{ reference: linked.reference }] };

  const stated = STATUS.get(status.toLowerCase());
  if (stated) {
    doc.status = stated;
  } else {
    doc._status = unknown();
    const choices = 'Enter whether this document is current or superseded.';
    review.push(status !== '' ? 'The status "' + status + '" was kept as written. ' + choices : choices);
  }

  const extensions: Extension[] = [];
  if (date !== '') {
    if (isFhirDate(date)) doc.context = { ...(doc.context ?? {}), period: { start: date } };
    else {
      review.push('the date "' + date + '" could not be read, so this record has no date yet');
      extensions.push({ url: VISIT_ORIGINAL_DATE, valueString: date });
    }
  }

  stamp(doc, review);
  delete (doc as DocumentReference & { note?: unknown }).note;
  if (review.length || extensions.length) {
    doc.extension = [
      ...review.map((reason) => ({ url: VISIT_REVIEW_REASON, valueString: reason })),
      ...extensions,
    ];
  }
  return { resource: doc, sortTitle: name, review };
}
