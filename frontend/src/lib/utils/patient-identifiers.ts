import { identifierLabels, isLoginIdentifier } from '../../../../src/patient-identifiers';
/** Patient identifiers as a person should see them (yourphr#923). */
const isObj = (v: unknown): boolean => typeof v === 'object' && v !== null && !Array.isArray(v);

export { identifierLabels, isLoginIdentifier, withoutLoginIdentifiers } from '../../../../src/patient-identifiers';

export function isMrn(identifier: any): boolean {
  return !isLoginIdentifier(identifier)
    && identifierLabels(identifier).some((label) => /^(MR|MRN|MRNTYPE|medical record( number| no\.?)?)$/i.test(label));
}

const isSsn = (identifier: any): boolean =>
  identifier?.system === 'http://hl7.org/fhir/sid/us-ssn'
  || identifierLabels(identifier).some((label) => /^(SS|SSN|social security( number)?)$/i.test(label));

const plain = (value: unknown): string => typeof value === 'string' ? value.trim() : '';

export interface DisplayIdentifier {
  type: string;
  system?: string;
  value: string;
  organization?: string;
  mrn?: boolean;
  ssn?: boolean;
}

/** All non-login identifiers, keeping the provider's order. */
export function displayIdentifiers(patient: any): DisplayIdentifier[] {
  const list: any[] = Array.isArray(patient?.identifier) ? patient.identifier : [];
  const result: DisplayIdentifier[] = [];
  for (const id of list) {
    if (!isObj(id) || isLoginIdentifier(id)) continue;
    const value = id.value === undefined || id.value === null ? '' : String(id.value);
    if (value === '') continue;
    const mrn = isMrn(id);
    const ssn = isSsn(id);
    const labels = identifierLabels(id);
    const type = mrn ? 'Medical Record Number' : ssn ? 'SSN'
      : plain(id.type?.text) || plain(id.type?.coding?.[0]?.display) || labels[0] || 'Identifier';
    result.push({
      type,
      ...(id.system !== undefined ? {system: id.system} : {}),
      value,
      ...(plain(id.assigner?.display) ? {organization: plain(id.assigner.display)} : {}),
      ...(mrn ? {mrn: true} : {}),
      ...(ssn ? {ssn: true} : {}),
    });
  }
  const extensions: any[] = Array.isArray(patient?.extension) ? patient.extension : [];
  for (const ext of extensions) {
    const mrn = ext?.url === 'http://hl7.org/fhir/StructureDefinition/patient-mrn';
    const ssn = ext?.url === 'http://hl7.org/fhir/StructureDefinition/us-core-ssn';
    if ((mrn || ssn) && plain(ext.valueString)) {
      const value = plain(ext.valueString);
      if (!result.some((r) => r.value === value && (mrn ? r.mrn : r.ssn))) {
        result.push({type: mrn ? 'Medical Record Number' : 'SSN', value, ...(mrn ? {mrn: true} : {ssn: true})});
      }
    }
  }
  return result;
}

export function primaryIdentifier(list: DisplayIdentifier[]): DisplayIdentifier | undefined {
  return list.find((id) => id.mrn) ?? list.find((id) => !id.ssn);
}

