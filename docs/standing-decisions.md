# Standing decisions

This page records product decisions for yourPHR. Rules about how work is planned, reviewed and merged are in [mjs-project-template docs/workflow.md](https://github.com/jwilleke/mjs-project-template/blob/master/docs/workflow.md).

## Who it is for

- yourPHR is aimed at a family group on its own self-hosted instance, not at large scale. Designs, limits and features are sized for a household. Decided by jwilleke on 2026-12-07.
- yourPHR's data rule is private, self-hosted data, not data kept on someone else's computers. Several data-access approaches are pursued in parallel: direct SMART, an iPhone Health Records companion, Android Health Connect, and patient files. Clarified by jwilleke on 2026-12-02.
- Design for the user's actual condition. Older adults are a core audience, not an afterthought. Plan for language translation, while shipping English for now. Focus on health, including fitness, wellness, monitoring and behavior change, not only reactive medical care. Decided by jwilleke on 2026-12-11.

## Clinical data

- A user should generally be able to make any clinical entry, and each such entry is marked with the FHIR-consistent term, patient-reported. Decided by jwilleke on 2026-12-31 ([#1261](https://github.com/jwilleke/yourphr/issues/1261); originally [#305](https://github.com/jwilleke/yourphr/issues/305)).
- Patient-facing views translate clinical data into plain-language meaning, visual context and trends, unified timelines, and what is active now or what changed, rather than raw chart dumps. They never embellish or diminish the clinical facts, and the raw provider FHIR data stays intact and accessible as provided. Decided by jwilleke on 2026-12-11.
- Clinical cards keep the FHIR the provider sent as the source of truth. Show factual patient-friendly fields, and do not invent meaning from vendor side fields. Dates default to ISO form, with a date-format preference on the account profile. Decided by jwilleke on 2026-11-29.
- Personal and social information is clinical social-determinants data from providers, not patient-editable personal statements. Follow the US Core SDOH guidance and the LOINC SDOH panel. The only patient-entered content allowed is comments. Show Active or Resolved only when the source says resolved or gives an end date. Show SNOMED, ICD-10 or LOINC codes, and a dash when there are none. Decided by jwilleke on 2026-12-06 ([#1113](https://github.com/jwilleke/yourphr/issues/1113)).
- Use proper FHIR coding for all medications. Decided by jwilleke, recorded 2026-11-22.
- Incomplete or unparsed clinical source data, such as systolic-only blood pressure, a weight with no value, the wrong kind, or unparsed dates, is quarantined for review and must not invent or auto-promote clinical facts. Recorded 2026-11-23.
- For inbound FHIR copies, assign a new yourPHR-owned resource id and never reuse the source id. Track merges with Provenance: the target is the new id and the entity is the original. Recorded 2026-11-23.
- Stored files, such as PDFs and DICOM, are kept once in the records store, not copied again into the history table. The document's details, such as title, date and author, still keep full history. This applies to both sync and uploads. Decided by jwilleke on 2026-12-07 ([FHIR records developer guide](guides/fhir-records-developer-guide.md#documents-behind-the-records)).

## Data sources and export

- Insurer explanation-of-benefits data uses file-based imports, not a direct insurer Patient Access FHIR API, because the insurer's legal-entity requirements are an excessive barrier for a self-hosted open-source app. Decided by jwilleke on 2026-12-13.
- yourPHR should support ETL tools that pull read-only FHIR bundles and documents on a schedule, keeping yourPHR's side generic. Unattended export authentication is solved by the one primary OAuth 2.x system in [ngdpbase #2639](https://github.com/jwilleke/ngdpbase/issues/2639), not by a new token system in standalone yourPHR 3.x. Agreed by jwilleke on 2026-12-20.

## Releases and deployment

- Approving a yourPHR release is also the OK to ship it. Each approved release ships to live and demo right away, outside the maintenance window, without a separate Flux pull request. Decided by jwilleke on 2026-12-09.
- Demo and live run the same version and stay current. Whenever a release ships to live, demo ships too, in the same way. Decided by jwilleke on 2026-12-07.
- yourPHR secrets live in the app data environment file, not in a separate secrets store or in Flux. A sign-in proxy in front of live is a deploy condition, and the app must run on bare metal, Docker and Kubernetes without assuming that proxy. Decided by jwilleke on 2026-11-29.
- For the encrypted database, the ready-made pre-derived key form is the fix for unlock performance, rather than only keeping the database connection open. A live key switch waits for the Saturday maintenance window, with a backup first. Decided by jwilleke on 2026-11-26 ([#1040](https://github.com/jwilleke/yourphr/issues/1040)).

## Priorities and docs

- The milestone "v3.25: Security and stability" is always the highest priority, and every issue in it carries the P1 label. Decided by jwilleke on 2026-12-04.
- Developer guides under `docs/guides` are the source of truth and must match current code. Add-ons are excluded. The ngdpbase guides are a layout model only. Recorded 2026-11-23.

## Move to ngdpbase

- The cutover from yourPHR to ngdpbase is planned as several epics. Current users' functionality keeps working throughout. Pieces move into ngdpbase phr add-ons that together reach parity, not necessarily all at once, and the old code is dropped. The Angular frontend is replaced at cutover. The iPhone and Android sync companion apps are in scope for a household. Decided by jwilleke on 2026-12-09.
- Patient help content in [#633](https://github.com/jwilleke/yourphr/issues/633) is written for the live standalone yourPHR app first, and moved to the phr add-on once the add-on has the same features, including full export and provider connections. Decided by jwilleke on 2026-12-30.
- The phr add-on health dashboard aligns with the patient UX principles and the dashboard design docs. Decided by jwilleke on 2026-12-12.
