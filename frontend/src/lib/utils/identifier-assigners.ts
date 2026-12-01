import * as _ from 'lodash';

/**
 * Who issued a record's identifiers, by name — Veradigm/FollowMyHealth ships
 * identifier[].assigner.display = "FollowMyHealth". Only stated display names, trimmed and
 * de-duplicated (several identifiers from one assigner show it once). The identifier VALUES are not
 * returned; they stay in Show Raw. Undefined when no identifier names an assigner (never guessed
 * from the system URL).
 */
export function identifierAssigners(fhirResource: any): string[] | undefined {
  const names = _.uniq(
    (_.get(fhirResource, 'identifier') || [])
      .map((id: any) => (_.get(id, 'assigner.display') || '').toString().trim())
      .filter(Boolean)
  ) as string[];
  return names.length ? names : undefined;
}
