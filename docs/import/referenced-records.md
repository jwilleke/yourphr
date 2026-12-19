# Doctors, places and organizations behind your records

A provider names who saw you and where through references: a visit points at the Practitioner who
saw you, the Location it took place in and the Organization that runs it; a procedure points at who
performed it, an order at who requested it. Providers serve those records __by id, not by patient__,
so the per-type searches a sync makes (`Encounter?patient=…`) never bring them in, and the records
that point at them show a bare id, or a name only when the provider wrote one onto the reference
(athenahealth does not).

## What a sync does

After a provider sync stores your records, YourPHR reads each Practitioner, PractitionerRole,
Organization and Location they reference, by id with the source's own token, and stores it beside
them ([#280](https://github.com/jwilleke/yourphr/issues/280)):

- Only references to the same FHIR server are followed. A `#contained`, `urn:` or other server's
  reference is not something the source's token can read.
- Two rounds: what a PractitionerRole or Location points at in turn (the practitioner, the
  organization) is read too.
- Only types the connection's grant covers (`patient/Practitioner.read`, a wildcard, or SMART v2
  `.rs`) are asked for.
- A record already held, by this source or another of your sources on the same server, is not read
  again.
- At most `maxReferencesPerSync` (100) are read per sync; the rest wait for the next one.
- A record the provider refuses or does not have is noted on the sync and not asked for again until
  the server restarts.

Like the document pass, it never fails a sync. The sync's Background Jobs entry says what happened,
for example `referenced records (doctors, places, organizations): 12 read, 1 refused or missing`.
