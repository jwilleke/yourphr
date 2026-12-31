import {ReferenceModel} from '../models/datatypes/reference-model';

/**
 * A location row value. Only a relative Type/id reaches the shared table as a reference, so the
 * table links it only when that record is stored. A contained location (#id) or another identifier
 * stays plain text, named by its display or the contained record.
 */
export function toLocationReference(location: ReferenceModel | undefined, contained?: any[]): ReferenceModel | undefined {
  if (!location) { return undefined }
  const reference = typeof location.reference === 'string' ? location.reference : ''
  if (/^[A-Z][A-Za-z]+\/[^/#]+$/.test(reference)) { return location }
  let display = location.display
  if (!display && reference.startsWith('#') && Array.isArray(contained)) {
    const local = contained.find((r: any) => r?.resourceType === 'Location' && '#' + r.id === reference)
    if (typeof local?.name === 'string') { display = local.name }
  }
  if (!display && reference) { display = 'Location record' }
  return display ? {reference: '', display} : undefined
}

