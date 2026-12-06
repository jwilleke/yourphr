// Mirrors the backend SdohFinding contract (src/sdoh/index.ts) returned by
// GET /api/secure/social-history/findings (yourphr#1113). Hand-maintained.

export type SdohCodeSystem = 'SNOMED CT' | 'ICD-10-CM' | 'ICD-10' | 'LOINC';

export interface SdohCoding {
  system: SdohCodeSystem;
  code: string;
  display?: string;
  part: 'code' | 'value';   // the finding's own code, or the Observation's answer value
}

export interface SdohGroup {
  key: string;
  label: string;
  order: number;
  basis: 'sdohcc-category' | 'us-core-profile' | 'loinc-group' | 'us-core-category' | 'none';
}

export interface SdohFinding {
  sourceResourceType: 'Observation' | 'Condition';
  sourceResourceId: string;
  sourceId: string;
  title: string;
  value?: string;
  status: 'Active' | 'Resolved' | 'Remission' | '';   // '' = the source stated none → shown as '-'
  start?: string;
  end?: string;
  recorded?: string;
  note?: string;
  selfReported: boolean;
  codings: SdohCoding[];
  group: SdohGroup;
}
