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

export class TableRowItem {
  label?: string
  data?: string | ReferenceModel | CodingModel | CodingModel[] | CodableConceptModel | ReferenceListItem[]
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
}
