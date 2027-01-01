---
name: FHIR records developer guide
description: How records arrive, how they are stored, and how they become what a patient reads — the no-guessing rules, FHIR coding as the source gave it, and medications in particular
dateModified: 2026-12-21
category: guides
relatedModules: [RecordsManager, SourcesManager, SqliteFhirRepository, medication, conditions, classify, provenance, ips, patient-entry, upload]
---

# FHIR records developer guide

How a FHIR record gets into yourPHR, how it is kept, and how it becomes something a patient can read. yourPHR is a display-only client of __FHIR R4__ (types from `@medplum/fhirtypes`, FHIRPath from `fhirpath`), not a FHIR server and not an EHR. The display principles and their history are in [your-phr-dashboard/](../your-phr-dashboard/README.md); this page is the code map and the rules a change must keep.

## Standing rules

- __Raw FHIR is stored as received and never rewritten.__ Everything a page shows is derived at read time. A fix for a vendor quirk is a read-time fallback, not an edit to the stored record.
- __No guessing.__ Display only what the record states. An unstated status is `Unknown` (shown, never assumed `Active`); a nameless record is an honest "Unnamed …"; a missing value is omitted, never `null` or a placeholder.
- __Meaning first.__ The label a person reads is the record's own display text or a legible word for a known code, never a raw vendor code (`src/classify/index.ts`; the canonical case is Epic's `Encounter.class` "HOV").
- __Entered-in-error is excluded__ from every view.
- __Codings are kept exactly as the source sent them.__ Never invent a code, never add a `system` to a coding or a UCUM system to a `Quantity` that lacked one, never translate one code system into another in the stored record. Derived views carry the original codings alongside the legible text.
- __Use the canonical system URIs__ when code compares or writes a coding: RxNorm `http://www.nlm.nih.gov/research/umls/rxnorm` (`RXNORM`, `src/medication/index.ts`), LOINC `http://loinc.org`, UCUM `http://unitsofmeasure.org`, SNOMED CT `http://snomed.info/sct`, NPI `http://hl7.org/fhir/sid/us-npi`, NDC `http://hl7.org/fhir/sid/ndc`. Import the constant where one exists rather than retyping the string.
- __Every record belongs to one account and one source.__ The store keys on resource type, id, account and source; a record already held from a __different__ source is refused (`SqliteFhirRepository.COLLISION`), never overwritten.
- __Identity is asserted, never inferred.__ yourPHR holds one `Patient` per source; the person confirms which are them (`src/app/managers/identity.ts`, `RecordsManager.assertIdentity`).
- __Patient-generated data says so.__ Anything the patient or a device enters carries the PGHD tag (`PGHD_TAG`, system `https://yourphr.org/fhir/CodeSystem/record-origin`, code `pghd`; `withPghdTag` in `src/patient-entry/shared.ts`) and is filed under the person's own manual source or the device's own source, never mixed with what a clinician recorded. A typed entry also carries `meta.source` `yourphr://patient-ui`; a device Observation names the device.

## How records arrive

All writes go through `RecordsManager` (directly, or through the writer `RecordsManager.writer` hands to a source), so every path is as idempotent as a re-sync.

| Path | Code | Route |
| --- | --- | --- |
| File upload: a Bundle (`urn:uuid:` references rewritten to `Type/id`), a `List` with `contained` resources, a single resource, or NDJSON; a portal's zip (IHE XDM) | `src/upload/index.ts`, `src/upload/zip.ts`, `SourcesManager.startUpload` | `POST /api/secure/source/manual` |
| C-CDA (XML), converted to a FHIR Bundle first by the converter sidecar (`yourphr.cda-converter.*`) | `CdaSidecarConverterProvider` | the same upload route; see [import/c-cda.md](../import/c-cda.md) |
| SMART on FHIR sync from a catalog provider | `src/sources/` (fetch, query plan, US Core search), `src/sync/index.ts` (store), `SourcesManager.startSync`, `SmartSourceClientProvider` | `POST /api/secure/provider-catalog/:id/authorize` and `…/connect`, `POST /api/secure/source/:id/sync` |
| A record the patient types (a home vital, an allergy, a medication, a condition, an immunization, a procedure, family history, a lab result, a visit, a symptom, a lifestyle fact, a goal, insurance or a document) | `src/patient-entry/`, `RecordsManager.savePatientRecord` | `POST /api/secure/resource/patient-entry` |
| A correction to a vital, allergy, medication, condition, immunization, procedure, family history, lab result, visit, symptom, lifestyle fact, goal, insurance or document the patient typed | `src/patient-entry/`, `RecordsManager.editPatientEntry` | `PUT /api/secure/resource/patient-entry/:resourceType/:id` (same fields as a new entry; an omitted date keeps the original date) |
| A connected device's daily and spot Observations | `HealthManager`, `RecordsManager.saveDeviceRecord` | `POST /api/secure/health/samples`; see [devices-developer-guide.md](devices-developer-guide.md) |
| A Go v1/v2 instance | `src/migrate/` | `yourphr migrate` |

A SMART connection's token requests (the code exchange and every refresh) authenticate the way its catalog entry says: a public client, a client secret, or `private_key_jwt` with the instance key ([#1050](https://github.com/jwilleke/yourphr/issues/1050)). See [smart-connections-developer-guide.md](smart-connections-developer-guide.md).

When a server refuses a plain patient search because it wants more parameters (a `400` with an issue code `required`, a `400` whose issue text says "must be provided", as Oracle Health (Cerner) refuses `Appointment?patient=` under code `invalid` ([#1210](https://github.com/jwilleke/yourphr/pull/1210)), or a `403` whose text names a required parameter combination), `src/sources/query-plan.ts` asks once more (`searchesAfterRefusal`): once per US Core category for `Observation` and `Condition` ([#754](https://github.com/jwilleke/yourphr/issues/754)); or, for `MedicationRequest`, one search naming every R4 `intent` code as a comma-separated list (`INTENT_CODES` in `src/sources/us-core-search.ts`, [#1045](https://github.com/jwilleke/yourphr/pull/1045)), which matches the same records as a plain patient search; or, for `Appointment` (`DATE_WINDOW_TYPES`), one search with `date=ge1900-01-01T00:00:00Z` (`DATE_WINDOW_START`, with the time Cerner requires), which answers every appointment, past and upcoming. The words, not the issue code, mark a `400` "must be provided" (`refusalWantsMoreParameters`). Any other `403`, such as an ungranted scope, is not retried.

Sync budgets: `yourphr.sync.max-pages` per resource type, `yourphr.sync.max-pages-per-sync` per source, `yourphr.sync.interval-seconds` for the worker.

### Documents behind the records

A `DocumentReference` or `DiagnosticReport` is metadata; the document is a `Binary` the provider serves separately ([#776](https://github.com/jwilleke/yourphr/issues/776)). After a sync stores the records, `SourcesManager.documentPass` reads the attachments off the stored records and keeps each one:

| Step | Code |
|---|---|
| Find the attachments: `DocumentReference.content[].attachment` and `DiagnosticReport.presentedForm[]` that carry a `url` and no inline `data`. Only a `Binary` on the provider's own origin is followed, because the source's token is sent with the request | `attachmentRefs`, `resolveBinaryUrl` in `src/sources/attachments.ts` |
| Fetch one, as the native file or as a FHIR `Binary`, checked against the attachment's `size` and `hash`, capped at `yourphr.sync.max-document-bytes` | `fetchAttachment`, through `SmartSourceClientProvider.fetchDocument` |
| Store it as a `Binary` under the id the attachment URL names, through the same writer as every record, and record what happened | `fetchDocuments` in `src/sync/documents.ts`, the `document_fetches` table behind `BaseSourcesProvider.documentStatuses` |

The stored shape is a FHIR `Binary` (`contentType` and base64 `data`) in `records.db`, which is what the Angular app opens (`FastenApiService.getBinaryModel`) and what an uploaded PDF, DICOM file or image ([#737](https://github.com/jwilleke/yourphr/issues/737)) is stored as. `src/sync/binary.ts` is the one place that builds it.

- __Idempotent.__ A document already held under this source is not fetched again. A Binary held under another of the account's sources is reported and never overwritten.
- __One document never fails the sync.__ A refusal (403), a vanished document (404/410), a timeout, a hash mismatch and an oversized document each get a status and the pass goes on. Only a refused token (401) ends the pass, and a provider that refuses the first five documents outright is not asked for the rest.
- __Retries are paced.__ A transient failure is asked again after 15 minutes, doubling to a day. A refusal is asked again after a week, and at once when a token refresh restates the grant. A document over the size limit is asked again only when the limit is raised.
- __Backlogs are paced.__ `yourphr.sync.max-documents-per-sync` documents and `yourphr.sync.max-document-seconds` seconds per sync; the rest wait for the next one. `0` turns document fetching off.
- __The grant decides.__ With a stated grant that has no `Binary` read (`patient/Binary.read`, `.rs`, or a wildcard), the pass says so and asks for nothing. `Binary` is never searched by patient.
- __Storage.__ The document is stored as base64 in `resources` only, which measures about 1.34 times its size on disk and in a backup (20 files of 500 KB: 10.0 MB of content, 13.4 MB of database growth). `resource_history` keeps a summary row for it — id, version, when stored, source, content type, size and SHA-1 — and never the bytes (`binaryHistoryContent`); a first build of this feature copied them there and measured 2.67 times. `yourphr compact` rewrites any full copy an earlier build left behind. Provenance (first received, versions) reads those summary rows as it reads any other.

A patient-entered document (`kind: "document"`) names a document already in the person's records with `document` (the id of its `DocumentReference`), and may name the document's original author with `original_author`. The entry points at the same file and leaves the original unchanged. Without a document, the entry is kept for review.

### Doctors, places and organizations the records point at

Providers serve `Practitioner`, `PractitionerRole`, `Organization` and `Location` by id, not by patient, so a sync's per-type searches never bring them in and the records that point at them show a bare id, or a name only when the provider wrote one onto the reference ([#280](https://github.com/jwilleke/yourphr/issues/280), [#1213](https://github.com/jwilleke/yourphr/pull/1213)). After a provider sync stores the records, on both the `Patient/$everything` and the per-type path, `SourcesManager.referencePass` reads each referenced record of those types (`REFERENCED_TYPES` in `src/sources/references.ts`) by id with the source's token (`SmartSourceClientProvider.readReferenced`, `GET {base}/{type}/{id}`) and stores it through the source's writer.

- __Same server only.__ Only references to the source's own FHIR server are followed (`referencedRecord`); a contained (`#id`), `urn:` or other server's reference is not something the source's token can read.
- __Two rounds.__ What a `PractitionerRole` or `Location` points at in turn (the practitioner, the organization) is read too, including for ones read on an earlier sync.
- __The grant decides.__ Only a type the stated grant covers (`grantsRead`: `patient/<type>.read`, a wildcard, or SMART v2 `.rs`) is asked for. A server that stated no grant is not a no: the read is tried and a refusal says so.
- __Already held is not read again__, whether this source or another of the account's sources holds it.
- __Budget.__ At most `maxReferencesPerSync` records per sync (a `SourcesManager` option, default 100; `0` reads none). It is not a configuration key. The rest wait for the next sync.
- __Never fails the sync.__ A record the provider refuses or does not have is remembered per source for the life of the process and not asked for again. Only a refused token (`401`) stops the pass, with a note.
- The sync's Background Jobs entry and the log say what happened, for example `referenced records (doctors, places, organizations): 12 read, 1 refused or missing`, with refusals counted by type and status and the first refusal's own words. At debug, one line per read. Details: [import/referenced-records.md](../import/referenced-records.md).

### Debug probes

With `yourphr.debug.source-probe.enabled` on (off by default, [#1212](https://github.com/jwilleke/yourphr/pull/1212)), a source's owner can find out what its provider will serve without taking a token out of the store:

| Route | Answers |
| --- | --- |
| `GET /api/secure/source/:id/debug-probe?path=…&accept=…` | One read-only `GET` on the source's own FHIR server with its current token; the status, content type and body as the provider sent them (base64 when not text). Nothing is stored. |
| `GET /api/secure/source/:id/debug-documents` | Every document of the source and where it stands, with the HTTP status and the provider's reason, as the document pass stored them. |

Both are `SourcesManager.debugProbe` and `debugDocuments`. The guardrails (owner only, no agent tokens, the URL check, the log line) are in [security-developer-guide.md](security-developer-guide.md#other-guards).

## How records are kept

`records.db`, through `SqliteRecordsProvider` over `SqliteFhirRepository`: the raw resource, a version in `resource_history` each time it changes, and a generic search index built by evaluating every FHIR-defined `SearchParameter`'s FHIRPath expression. Chained parameters, `_include`/`_revInclude` and composite parameters throw rather than return a partial answer. Details: [storage-developer-guide.md](storage-developer-guide.md).

## How records are read

Each view is a pure derivation over raw FHIR, reached through a `RecordsManager` method (so it is behind the door and the access log):

| View | Code | Route | Access category |
| --- | --- | --- | --- |
| Conditions: tier, category and state; duplicates across sources collapse on SNOMED, then ICD, then title | `src/conditions/index.ts` | `GET /api/secure/conditions/reconciled` | Conditions |
| Clinical & Social History Findings: social-history / SDOH Observations and SDOH Conditions, grouped by stated SDOH domain, US Core profile or LOINC LG51306-5 ([#1113](https://github.com/jwilleke/yourphr/issues/1113)) | `src/sdoh/` | `GET /api/secure/social-history/findings` | Social history |
| Allergies, immunizations, classified | `src/allergies/`, `src/immunizations/` | `GET /api/secure/allergies/classified`, `GET /api/secure/immunizations/classified` | Allergies, Immunizations |
| Medications, reconciled across sources | `src/medication/` | `GET /api/secure/medications/reconciled` | Medications |
| International Patient Summary (a FHIR `document` Bundle) | `src/ips/` | `GET /api/secure/summary/ips` | Summary (IPS) |
| Where a record came from | `src/provenance/` | `GET /api/secure/resource/provenance/:type/:id` | Records (FHIR) |
| Patient entry creates and corrections store a FHIR Provenance in the same manual source; deleting or discarding the entry removes it ([#1298](https://github.com/jwilleke/yourphr/issues/1298)) | `RecordsManager.createPatientEntry`, `RecordsManager.editPatientEntry` | `POST /api/secure/resource/patient-entry`, `PUT /api/secure/resource/patient-entry/:type/:id` | Records (FHIR) |
| One record, a list of a type | `RecordsManager.detail`, `RecordsManager.list` | `GET /api/secure/resource/fhir/:sourceId/:resourceId`, `GET /api/secure/resource/fhir?sourceResourceType=…` | Records (FHIR) |
| Words across every record | `RecordsManager.searchText` | `GET /api/secure/resources/search` | Record search |

## Medications and their coding

`reconcile()` in `src/medication/index.ts` collapses `MedicationRequest`, `MedicationStatement` and `MedicationDispense` (and referenced `Medication`) into one current-medications list:

- __State__ comes only from an explicit `status` (`active` → Active, `on-hold` → Suspended, `completed`/`stopped`/`cancelled`/`not-taken` → Past) or an explicit past end date; anything else is Unknown.
- __Dedup__ is at the clinical-drug level: the __RxNorm__ code when a coding with the RxNorm system has one (key `rxnorm:<code>`), else the exact normalized display text (`text:<name>`), else the record itself (`self:<type>/<id>`). Never fuzzy: under-merging is safe, wrong-merging is not.
- __Precedence__: prescribed (Request) over self-reported (Statement) over dispensed.
- __Conflicts are surfaced__: when sources disagree on state, the row is flagged, the badge follows the most recently dated stated contributor, and every contributor stays visible.
- __Codings travel intact.__ Each row carries `rxNormCode` and `originalCodings` (every coding the contributors gave: RxNorm, NDC, SNOMED, as recorded). Each contributor carries `medicationDetails()` from `src/medication/details.ts`: frequency, sig, purpose, prescriber and strength as legible strings __and__ the FHIR behind them (`dosageInstruction`, `reasons`, `prescriberReference`, `ingredients`, `medication`), with timing codes in their own system (`GTS_ABBREVIATION`), quantities in UCUM only where the record said so, and prescribers' NPI identifiers. R4 shapes first; R5 shapes (`medication` as a CodeableReference, `reason[]`, `ingredient.item`) are accepted.
- The wire shape is mapped in one place, `toWireMedication`, called by the route. `src/medication/__tests__/wire-contract.test.ts` and `npm run medication` are its contract tests.

A medication the patient adds (`buildPatientMedication`, `src/patient-entry/medication.ts`) is a `MedicationStatement` with `medicationCodeableConcept.text` exactly as typed and __no coding__, `status` from the form or `unknown`, `subject` and `informationSource` the person, the PGHD tag, and a `needs-review` tag explaining that nothing has matched the name to a known medication.

## How to change a view

1. Change the pure function and its unit test first; keep it free of store and network access.
2. Keep every rule above: nothing guessed, codings intact, entered-in-error excluded.
3. Change the wire mapping only at the route's mapper (`toWireMedication`, `toResourceFhir`), and check the Angular page that reads it.
4. Add a synthetic fixture for the quirk you handle, never a real export.

## How you know you are done

- The module's unit tests, its harness (`npm run medication`, `npm run ips`, `npm run provenance`, `npm run classify`, `npm run records`), and `npm run check:routes` pass.
- A new vendor quirk has a synthetic fixture and a human-written expected output.

## See also

- [your-phr-dashboard/classification-and-display-architecture.md](../your-phr-dashboard/classification-and-display-architecture.md), [patient-legible-display.md](../your-phr-dashboard/patient-legible-display.md): the display model
- [us-core/README.md](../us-core/README.md), [FHIR/](../FHIR/): conformance and FHIR edge cases
- [planning/medications-brainstorm-session.md](../planning/medications-brainstorm-session.md): medication design notes

## Known gaps

- __Patient-entered medications carry no RxNorm coding__ ([#763](https://github.com/jwilleke/yourphr/issues/763) put coding out of scope), so they dedup only by exact name and never merge with a coded prescription for the same drug. Patient-entered allergies likewise carry no substance coding. Home vitals are coded (LOINC, UCUM).
- The Angular app has an RxTerms typeahead (`NlmClinicalTableSearchService.searchMedication`) that would code a medication as `http://hl7.org/fhir/sid/rxnorm`, which is not RxNorm's canonical system URI; `reconcile()` would not recognise it. No page uses that typeahead today.
- `src/patient-entry/index.ts`'s header still says patient entries are tagged `patient-reported`; `shared.ts` replaced that tag with the PGHD tag.
- [development/testing-and-data.md](../development/testing-and-data.md) tells you to commit fixtures under `backend/pkg/database/testdata/`, which no longer exists.
- Provenance's clinician attribution (the Go resolver) is not ported to the conditions view.
