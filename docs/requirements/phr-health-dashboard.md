# Requirements: a health dashboard for the records you import

Issue: [#1093](https://github.com/jwilleke/yourphr/issues/1093). Status: confirmed by Jim on 2026-12-05 (Slack #clara-ops, "Yes, confirm them"; requirement 11 added at his request the same minute).

## Problem

Jim, 2026-12-05: "we want this data to show in the health dashboard, similar to yourphr.nerdsbythehour.com/dashboard."

Today the add-on's My Health Records page shows counts by kind, the 10 newest records and a search box (`addons/phr/plugins/PhrRecordsPlugin.ts`). Nothing lists a kind and nothing opens one record. A FollowMyHealth export loaded for a patient on 2026-12-05 (18 files imported, 46 C-CDAs partly read) cannot be browsed. The legacy app's dashboard organises the same data the way a patient thinks, in plain words.

## Source material

- The legacy default dashboard and its widgets: `docs/your-phr-dashboard/README.md`.
- The patient-legible principle (#262) and the two-layer design, including the FollowMyHealth classification rules: `docs/your-phr-dashboard/classification-and-display-architecture.md`.
- The add-on renders through ngdpbase page plugins, not Angular (epic #958 keeps new Angular screens out of scope).

## Jim's decisions (2026-12-05, Slack #clara-ops)

- Start with the widgets the legacy dashboard has today and what each displays, then build on that. Jim said 10; the docs list 12 (Medications, Problems, Allergies, Immunizations, Procedures, Clinical Notes, Vitals, Blood Pressure, Weight, Height, Recent Encounters, Care Team). The design doc fixes the exact list from the live page, which I could not open (network refusal, and it is behind a sign-in).
- Focus on the patient, not the doctor.
- Always report what was provided, in a patient-friendly manner.
- The viewer can turn sources on and off, at least for testing; the default is all sources on.

## Requirements 1 to 7

1. A signed-in owner with health records on sees a dashboard page in the add-on, built only from their own records through PhrManager (the one door; audited).
2. It is organised by the patient's own words (Medications, Problems, Allergies, Vitals ...), not by FHIR resource type, in the legacy order above.
3. Each section shows a plain-language summary per row: what it is, its date, who it came from. No raw codes shown to the patient.
4. A row opens a detail view; the full technical record is one click further.
5. FollowMyHealth's "Health Conditions" and "Personal Health Conditions" are not mixed (classification doc, Layer 1).
6. A section with nothing in it says so. Nothing is guessed or filled in.
7. It works on what the import keeps today: Bundle and C-CDA records. Gaps in the import are tracked separately (#1091, #1092).

## Requirements 8 to 11

- Requirement 8: Patient first: wording and order follow what a patient asks ("what am I taking?", "what are my problems?"), not what a clinician needs. Clinical detail stays one click away (requirement 4).
- Requirement 9: Nothing provided is hidden or dropped. A record that cannot be turned into plain words is still listed, in the provider's own words and labelled as such. A section's count matches what was provided.
- Requirement 10: A source filter on the dashboard: each source (for example one upload or one provider) can be switched on or off, default all on. It changes only what is shown; it deletes nothing.
- Requirement 11: Search stays (Jim, 2026-12-05: "keep the search items"): the "Find in your records" box and its results, as the page has today, on the dashboard page. Search honours the source filter in requirement 10.

## Known constraint for the design doc

Today every import is stored under one source id, `folder` (`addons/phr/importers/receiver.ts`, `IMPORT_SOURCE_ID`). Requirement 10 needs a source that tells one export, provider or upload from another. The design doc decides what a source is.

## Next

Design doc: [#1094](https://github.com/jwilleke/yourphr/issues/1094). Build slices wait behind it ([#1095](https://github.com/jwilleke/yourphr/issues/1095)).
