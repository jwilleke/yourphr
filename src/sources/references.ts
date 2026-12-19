/**
 * The people, places and organizations a patient's records point at (yourphr#280).
 *
 * A provider names who saw the patient and where through references — `Encounter.participant` to a
 * Practitioner, `Encounter.location` to a Location, `serviceProvider` to an Organization,
 * `Procedure.performer`, `ServiceRequest.requester`, and so on — and serves those records by id,
 * not by patient. A per-type `?patient=` search therefore never brings them in (capability.ts drops
 * them as "served but not by patient"), and every record that points at one shows a bare id, or
 * whatever display the provider happened to put on the reference (athenahealth puts none).
 *
 * This finds those references in what a sync stored, so the sync can read each target by id. Only
 * references to THIS server count: a contained (`#id`), `urn:` or other server's reference is not
 * something the source's token can read.
 */

/** What is read by id after a sync. PractitionerRole carries the practitioner's organization and place. */
export const REFERENCED_TYPES = ['Practitioner', 'PractitionerRole', 'Organization', 'Location'] as const;
export type ReferencedType = (typeof REFERENCED_TYPES)[number];

export interface ReferencedRecord {
  type: ReferencedType;
  id: string;
}

const TYPES = new Set<string>(REFERENCED_TYPES);
// "Type/id", optionally "/_history/v" — FHIR ids are [A-Za-z0-9-.]{1,64}.
const RELATIVE = /^([A-Z][A-Za-z]+)\/([A-Za-z0-9\-.]{1,64})(?:\/_history\/[^/]+)?$/;

/**
 * Where `reference` points on `fhirBaseUrl`'s server, when it is a type this reads. Relative
 * references are this server's by definition; an absolute one counts only under this base.
 */
export function referencedRecord(reference: unknown, fhirBaseUrl: string): ReferencedRecord | undefined {
  if (typeof reference !== 'string' || reference === '' || reference.startsWith('#') || reference.startsWith('urn:')) return undefined;
  let relative = reference;
  if (/^https?:\/\//i.test(reference)) {
    const base = fhirBaseUrl.replace(/\/+$/, '');
    if (base === '' || !reference.toLowerCase().startsWith(`${base.toLowerCase()}/`)) return undefined;
    relative = reference.slice(base.length + 1);
  }
  const m = RELATIVE.exec(relative);
  if (!m || !TYPES.has(m[1]!)) return undefined;
  return { type: m[1] as ReferencedType, id: m[2]! };
}

/** Every reference in `resource` (at any depth) to a Practitioner, PractitionerRole, Organization or Location on this server. */
export function referencedRecords(resource: unknown, fhirBaseUrl: string): ReferencedRecord[] {
  const found = new Map<string, ReferencedRecord>();
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (!node || typeof node !== 'object') return;
    const obj = node as Record<string, unknown>;
    const target = referencedRecord(obj['reference'], fhirBaseUrl);
    if (target) found.set(`${target.type}/${target.id}`, target);
    for (const [key, value] of Object.entries(obj)) {
      // A contained resource's references are the container's, and still this server's.
      if (key !== 'reference') walk(value);
    }
  };
  walk(resource);
  return [...found.values()];
}

/**
 * Whether a grant lets the app read `type` — `patient/<type>.read`, a wildcard, or SMART v2's
 * `.rs`. '' (a server that never stated its grant) is not a no: the read is tried and a refusal says so.
 */
export function grantsRead(grantedScopes: string, type: string): boolean {
  if (grantedScopes.trim() === '') return true;
  const want = new RegExp(`^(patient|user|system)/(${type}|\\*)\\.(read|\\*|[cruds]*r[cruds]*)$`);
  return grantedScopes.split(/\s+/).some((scope) => want.test(scope));
}
