# Importing CCR (Continuity of Care Record) documents

CCR (ASTM E2369) is an XML health summary older than [C-CDA](./c-cda.md). The phr add-on on ngdpbase reads CCR files named with the `.xml` extension, including those inside a ZIP archive, through __Add records from a download__ on My Health Records. The file is read by the add-on itself; no converter service is needed. This page describes the phr add-on; the standalone YourPHR Sources page does not convert CCR files.

## What is imported

| CCR section | FHIR resource |
| --- | --- |
| Problems | Condition |
| Medications | MedicationRequest |
| Alerts that are allergies, intolerances or adverse reactions | AllergyIntolerance |
| Results | Observation |
| Immunizations | Immunization |
| Procedures | Procedure |

The patient's details become a Patient. A DocumentReference keeps the original XML file inside the record, and links to the records read from it. Importing the same file again does not create duplicate records.

## Codes and dates

- Codes and coding systems are kept as the file states them. A named coding system is translated to the equivalent FHIR system identifier. A description without a code stays text only.
- Dates keep the precision the file states. A time without a time zone is stored as its date, and the original time is kept in a note.
- Approximate dates, ages and other free-text dates are kept as the original text. No date is inferred, and an undated document is not dated with the day of import.

## Parts that are not converted

An alert without a type is imported as an allergy only when it has an Agent element. Other CCR sections, such as SocialHistory or VitalSigns, and alerts that are not allergies stay available in the original document. The import result names the sections that were not converted and counts their entries, without quoting the file's content.

Malformed XML and files with a document type declaration are refused. Download the records again from your provider and import the new file.

See [health record import formats](../../addons/phr/IMPORT-FORMATS.md) for the other formats the phr add-on reads.
