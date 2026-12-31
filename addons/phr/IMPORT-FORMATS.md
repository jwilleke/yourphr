# Health record import formats

The phr add-on registers these readers with ngdpbase's import engine. The engine opens ZIP archives and hands each file to the reader that accepts it. Every reader below passes its result to the `phr.health-records` receiver.

| Format | Extensions | Reader | What phr stores |
| --- | --- | --- | --- |
| FHIR JSON: one resource or a Bundle | `.json` | `phr.fhir` | Each FHIR resource, with references inside a Bundle rewritten to the stored records |
| FHIR NDJSON: one resource or Bundle per line | `.ndjson` | `phr.fhir` | Each FHIR resource |
| C-CDA (XML) | `.xml` | `phr.ccda` | The document converted to FHIR resources: patient, conditions, medications, allergies, immunizations, observations and others |
| Documents and images: PDF, PNG, JPEG, GIF, WebP, DICOM | `.pdf`, `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.dcm`, `.dicom` | `phr.document` | A DocumentReference to the original file kept in the user's encrypted PHR vault. A DICOM file can also have no extension. |

CCR XML, CSV, plain text and generic JSON or XML are not converted to health records. A DICOM directory index (`DICOMDIR`) and imaging CD viewer files are not stored as images.

## What happens to records

- Records are written for the user the import runs for. The user must have health records turned on, have accepted the current terms and privacy policy, and have permission to write health records.
- Each record gets an id derived from its source, type and original id, and a Provenance record naming its origin. Two servers can use the same resource id without colliding. A record with no id gets one derived from its content.
- Importing the same content again stores nothing new. Changed content from the same source updates the record.
- FHIR date-times keep the time zone offset the file states.
- Original files are kept in the user's encrypted PHR vault by default; the user can choose not to keep them. A document needs its original, so it is refused when originals are not kept.
- The receiver reports how many records are new, updated, unchanged, skipped or in conflict. Errors for unreadable files do not quote the file's content.

Not yet part of this import path: wearable API intake sharing this processing.

`__tests__/importFormats.test.ts` runs synthetic files from `__tests__/fixtures/` through the readers and the receiver into a test database.
