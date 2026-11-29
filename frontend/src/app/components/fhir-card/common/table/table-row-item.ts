import {ReferenceModel} from '../../../../../lib/models/datatypes/reference-model';
import {CodingModel} from '../../../../../lib/models/datatypes/coding-model';
import {CodableConceptModel} from '../../../../../lib/models/datatypes/codable-concept-model';

// One person/thing in a list row such as "Performed by" or "Participants": an optional role
// ("Primary performer") and who — a stated display name and/or a reference the table can resolve.
export interface ReferenceListItem {
  role?: string
  reference?: string
  display?: string
}

/**
 * References (or {reference, display} pairs) as list items for a ReferenceList row, so each shows a
 * name — the stated display, else one the shared table resolves from the referenced record, else a
 * plain "Practitioner record"-style label — instead of being joined as raw `Type/<id>` text.
 */
export function toReferenceList(refs: ({reference?: string, display?: string} | null | undefined)[] | null | undefined, role?: string): ReferenceListItem[] {
  return (refs || [])
    .filter((r) => !!(r?.reference || r?.display))
    .map((r) => ({role, reference: r!.reference || undefined, display: r!.display || undefined}))
}

export class TableRowItem {
  label?: string
  data?: string | string[] | ReferenceModel | CodingModel | CodingModel[] | CodableConceptModel | ReferenceListItem[]
  data_type?: TableRowItemDataType
  enabled?: boolean //determine if this row should be displayed
}

export enum TableRowItemDataType {
  String = "string",
  Reference = "reference",
  Coding = "coding",
  CodingList = "codingList",
  CodableConcept = "codableConcept",
  ReferenceList = "referenceList",
  Notes = "notes",           // string[]: each note on its own, the record's line breaks kept
  Instant = "instant",       // a record-keeping timestamp, shown with its time of day
}
