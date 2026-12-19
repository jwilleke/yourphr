import { describe, expect, it } from 'vitest';
import { grantsRead, referencedRecord, referencedRecords } from '../references.js';

const BASE = 'https://fhir.example.org/r4';

describe('referenced records (yourphr#280)', () => {
  it('reads relative references, and absolute ones only on this server', () => {
    expect(referencedRecord('Practitioner/pr-1', BASE)).toEqual({ type: 'Practitioner', id: 'pr-1' });
    expect(referencedRecord('Location/l.2/_history/3', BASE)).toEqual({ type: 'Location', id: 'l.2' });
    expect(referencedRecord(`${BASE}/Organization/o-1`, BASE)).toEqual({ type: 'Organization', id: 'o-1' });
    expect(referencedRecord(`${BASE.toUpperCase()}/Organization/o-1`, `${BASE}/`)).toEqual({ type: 'Organization', id: 'o-1' });
    expect(referencedRecord('https://other.example.org/r4/Practitioner/pr-1', BASE)).toBeUndefined();
    expect(referencedRecord('#pr-1', BASE)).toBeUndefined();
    expect(referencedRecord('urn:uuid:0b9a6f0e-3c1d-4e8a-9f2b-7d6c5b4a3210', BASE)).toBeUndefined();
    expect(referencedRecord('Patient/p-1', BASE)).toBeUndefined(); // not a type this reads
    expect(referencedRecord(42, BASE)).toBeUndefined();
  });

  it('finds every distinct target at any depth, once', () => {
    const encounter = {
      resourceType: 'Encounter',
      subject: { reference: 'Patient/p-1' },
      participant: [{ individual: { reference: 'Practitioner/pr-1' } }, { individual: { reference: 'Practitioner/pr-1' } }],
      location: [{ location: { reference: 'Location/loc-1', display: 'Clinic' } }],
      serviceProvider: { reference: `${BASE}/Organization/org-1` },
      contained: [{ resourceType: 'PractitionerRole', practitioner: { reference: 'Practitioner/pr-2' } }],
    };
    expect(referencedRecords(encounter, BASE).map((r) => `${r.type}/${r.id}`).sort())
      .toEqual(['Location/loc-1', 'Organization/org-1', 'Practitioner/pr-1', 'Practitioner/pr-2']);
  });

  it('reads the grant per type: the type, a wildcard, or v2 .rs; an unstated grant is not a no', () => {
    expect(grantsRead('patient/Practitioner.read openid', 'Practitioner')).toBe(true);
    expect(grantsRead('patient/*.read', 'Location')).toBe(true);
    expect(grantsRead('patient/Organization.rs', 'Organization')).toBe(true);
    expect(grantsRead('patient/Observation.read', 'Practitioner')).toBe(false);
    expect(grantsRead('', 'Practitioner')).toBe(true);
  });
});
