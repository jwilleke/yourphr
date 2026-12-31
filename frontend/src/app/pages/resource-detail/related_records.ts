import {ResourceFhir} from '../../models/fasten/resource_fhir';
import {resourceTypeLabel} from '../../pipes/resource-type-label.pipe';

export interface RelatedRecordsGroup {
  label: string;
  records: {resource: ResourceFhir; key: string; title: string; link: string[]}[];
}

/** Normalize a FHIR reference to Type/id, accepting absolute and versioned references. */
function referenceKey(reference: unknown): string {
  if (typeof reference !== 'string') return '';
  const parts = reference.split('/_history/')[0].split('/');
  if (parts.length < 2) return '';
  return parts[parts.length - 2] + '/' + parts[parts.length - 1];
}

function references(value: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) references(item, found);
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (key === 'reference' && typeof item === 'string') found.add(referenceKey(item));
      else if (item && typeof item === 'object') references(item, found);
    }
  }
  return found;
}

const GROUPS: Record<string, string> = {
  Procedure: 'Procedures',
  DocumentReference: 'Notes and documents',
  Composition: 'Notes and documents',
  DiagnosticReport: 'Reports',
  Condition: 'Conditions',
  Observation: 'Test results',
  MedicationRequest: 'Medications',
  MedicationStatement: 'Medications',
  Medication: 'Medications',
  Encounter: 'Related visits',
};

const ORDER = ['Parent visit', 'Child visits', 'Related visits', 'Procedures', 'Notes and documents', 'Reports', 'Conditions', 'Test results', 'Medications'];

/** Group only the records directly connected to the current record, in either direction. */
export function relatedRecordGroups(current: ResourceFhir, related: ResourceFhir[]): RelatedRecordsGroup[] {
  const keyOf = (r: ResourceFhir) => r.source_resource_type + '/' + r.source_resource_id;
  const currentKey = keyOf(current);
  const outgoing = references(current.resource_raw);
  const currentRaw = (current.resource_raw || {}) as any;
  const parent = current.source_resource_type === 'Encounter' ? referenceKey(currentRaw.partOf?.reference) : '';
  const groups = new Map<string, RelatedRecordsGroup>();
  const seen = new Set<string>([currentKey]);

  for (const r of related) {
    if (!r?.source_resource_type || !r.source_resource_id) continue;
    const type = r.source_resource_type;
    const key = keyOf(r);
    if (seen.has(key) || type === 'Patient' || type === 'Binary') continue;
    seen.add(key);
    if (!outgoing.has(key) && !references(r.resource_raw).has(currentKey)) continue;

    let label = GROUPS[type] || resourceTypeLabel(type);
    if (type === 'Encounter') {
      if (key === parent) label = 'Parent visit';
      else if (referenceKey((r.resource_raw as any)?.partOf?.reference) === currentKey) label = 'Child visits';
    }
    if (!groups.has(label)) groups.set(label, {label, records: []});
    groups.get(label)!.records.push({
      resource: r,
      key,
      title: r.sort_title || resourceTypeLabel(type),
      link: ['/explore', r.source_id || current.source_id, 'resource', r.source_resource_id],
    });
  }

  const rank = (label: string) => {
    const i = ORDER.indexOf(label);
    return i < 0 ? ORDER.length : i;
  };
  return Array.from(groups.values()).sort((a, b) => rank(a.label) - rank(b.label));
}
