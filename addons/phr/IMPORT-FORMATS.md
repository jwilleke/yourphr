# Health record import formats

The phr add-on registers these readers with ngdpbase's import engine. The engine opens ZIP archives and hands each file to the reader that accepts it. Every reader below passes its result to the `phr.health-records` receiver.

| Format | Extensions | Reader | What phr stores |
| --- | --- | --- | --- |
| FHIR JSON: one resource or a Bundle | `.json` | `phr.fhir` | Each FHIR resource, with references inside a Bundle rewritten to the stored records |
| FHIR NDJSON: one resource or Bundle per line | `.ndjson` | `phr.fhir` | Each FHIR resource |
| C-CDA (XML) | `.xml` | `phr.ccda` | The document converted to FHIR resources: patient, conditions, medications, allergies, immunizations, observations and others |
| CCR (Continuity of Care Record, XML) | `.xml` | `phr.ccda` | Problems, medications, allergies, results, immunizations and procedures as the same FHIR resources as C-CDA, and a DocumentReference holding the original file ([CCR import](../../docs/import/ccr.md)) |
| Documents and images: PDF, PNG, JPEG, GIF, WebP, DICOM | `.pdf`, `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.dcm`, `.dicom` | `phr.document` | A DocumentReference to the original file kept in the user's encrypted PHR vault. A DICOM file can also have no extension. |

| Wearable readings: a JSON object with a `samples` list, as the yourPHR companion apps send it | `.json` | `phr.wearables` | Raw readings, and daily, sleep and spot Observations. HealthKit and Health Connect readings are mapped to LOINC and UCUM |

CSV, plain text and generic JSON or XML are not converted to health records. A DICOM directory index (`DICOMDIR`) and imaging CD viewer files are not stored as images.

## What happens to records

- Records are written for the user the import runs for. The user must have health records turned on, have accepted the current terms and privacy policy, and have permission to write health records.
- Each record gets an id derived from its source, type and original id, and a Provenance record naming its origin. Two servers can use the same resource id without colliding. A record with no id gets one derived from its content.
- Importing the same content again stores nothing new. Changed content from the same source updates the record.
- FHIR date-times keep the time zone offset the file states.
- Original files are kept in the user's encrypted PHR vault by default; the user can choose not to keep them. A document needs its original, so it is refused when originals are not kept.
- The receiver reports how many records are new, updated, unchanged, skipped or in conflict. Errors for unreadable files do not quote the file's content.

## Damaged files

The readers for FHIR, C-CDA, CCR and documents refuse to create health records from a file that contains only or almost only zero bytes, or from an incomplete PDF or DICOM file. The import result names the file and the reason; copy or download the file again and import it again. DICOM images are checked by their structure, because a dark image can be mostly zero pixels. The import engine keeps originals before it reads a file, according to the person's choice; a kept original does not become a health record when the reader refuses it. Restoring a previously deleted document keeps that document as it was. Files that no phr reader recognises are still listed by the import engine as unreadable.

## Removing and restoring documents

The owner can choose __Remove document__ on a document's page in My Health Records ([#1168](https://github.com/jwilleke/yourphr/issues/1168)). The action needs the `phr-delete` permission and is recorded in the health-record audit log.

- A file in the user's own PHR vault is deleted when no other current health record and no vault page uses it. Otherwise the document is removed and the shared file is kept.
- Links to files outside the user's PHR vault are removed with the document; those files are not deleted.
- If the PHR vault is locked, nothing is removed. If deleting the file fails, the document is kept when its file is still there.
- While a current health record names a PHR vault file, ngdpbase does not list that file under `Unused files in your vaults` and refuses to delete it there (ngdpbase [#2838](https://github.com/jwilleke/ngdpbase/issues/2838)). This also applies when the user has turned health records off.

A removed document stays removed when the same file or the same record from the same source is imported again, in the original import scope or in a new one. To bring it back, the user opens __Deleted documents__ from the health dashboard. For an uploaded document, the user uploads the original file; phr checks that it is the same file and restores it through the import engine. A removed document that had no vault file can be restored directly.

## Wearable readings

A wearable file and a direct call to `PhrManager.importWearables` use the same processing. Direct uploads do not pass through the import screen. Both write for the user their context names; nothing in the upload chooses the user.

- Each reading has the sender's own identifier. Sending the same identifier again with the same content changes nothing; corrected content updates it, and a deletion marks it withdrawn. A file and a direct upload share these identifiers.
- Each raw reading is kept in `phr.db`, under the site's database key, as its original. Daily and spot Observations are derived from those raw readings in the same transaction.
- Invalid readings are reported by position and skipped; if none can be read, the file fails. If the database can't be written, the whole upload is rolled back and the same upload can be sent again.
- Heart rate, resting heart rate, heart rate variability, steps and oxygen saturation become daily Observations; blood pressure, weight and temperature are single Observations; sleep becomes hours per stage. A reading of a metric not in the catalog is kept as its own Observation.
- The current yourPHR app's wearable intake uses the same normalization and rollup code, which lives in `importers/wearable/`. The files of that name under `src/app/health/` link to it.

Device sign-in for phr is separate: this adds no device upload route.

`__tests__/importFormats.test.ts` runs synthetic files from `__tests__/fixtures/` through the readers and the receiver into a test database.
