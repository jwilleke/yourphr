# Design: a health dashboard for the records you import

Issue: [#1094](https://github.com/jwilleke/yourphr/issues/1094), part of epic [#1093](https://github.com/jwilleke/yourphr/issues/1093). Requirements: [`docs/requirements/phr-health-dashboard.md`](../requirements/phr-health-dashboard.md) (11 requirements, confirmed by Jim on 2026-12-05). Status: draft for Jim's review.

## Prior work

Checked on 2026-12-05 before designing:

- __docs/__ in this repo: `docs/your-phr-dashboard/*` is the legacy (Angular) dashboard's design, which this design reuses. Nothing else designs a dashboard for the `phr` add-on. `git grep` for `dashboard` under `addons/phr/` finds only the Admin dashboard card in `index.ts`.
- __Pull requests__ (`gh pr list --state all`, yourphr and ngdpbase): only [#1096](https://github.com/jwilleke/yourphr/pull/1096), the requirements doc this design sits on. Nothing else builds a phr dashboard or a source filter.
- __Issues__, open and closed, in jwilleke/yourphr and jwilleke/ngdpbase: only #1093, #1094 and #1095 cover the dashboard. Two open issues touch what a "source" is, and this design is meant to fit them, not replace them:
  - [#1069](https://github.com/jwilleke/yourphr/issues/1069) treats a provider export as one source and dedupes a zip against its extracted folder. Option A below follows that: a provider's export lands under one origin.
  - [#939](https://github.com/jwilleke/yourphr/issues/939) is the "my records folder" source, which is upload-only by Jim's decision of 2026-10-19. It is where the single `folder` source id comes from.
  - Also related, but not overlapping: [#938](https://github.com/jwilleke/yourphr/issues/938) (duplicates across sources), [#908](https://github.com/jwilleke/yourphr/issues/908) (the legacy dashboard scanned the whole table) and [#784](https://github.com/jwilleke/yourphr/issues/784) (phr ids and Provenance).
- __ngdpbase__: no core API lets an add-on save a per-user preference other than its on/off switch. `AddonHost` has only `setEnabledForPerson` (`src/utils/addonHost.ts`). That is why the source switches are kept in phr.db (see Sources).

__The legacy widget list.__ The requirements quote 12 widgets from `docs/your-phr-dashboard/README.md`. That list describes the Go-era `default.json`, which left the tree with the Go stack. The live page is drawn from `DEFAULT_TILES` in `frontend/src/app/pages/dashboard/dashboard.component.ts`, which has 11 tiles. The page hides the Health tile when health is off on the site, which leaves 10. That matches Jim's "10", so this design takes its list from that code, not from the README.

## Data flow

```mermaid
flowchart LR
  subgraph Browser["Person's browser (trust: the signed-in person)"]
    P([Person])
    C[(Session cookie)]
  end

  subgraph Core["ngdpbase core (trust: site)"]
    S[Sign-in and session]
    CON{{"Person approves:<br/>health records on +<br/>phr terms accepted"}}
    IMP{{"Person approves:<br/>choose files to upload,<br/>keep originals or not"}}
    PDP[Policy decision point]
    AUD[(Audit log)]
    PM[PluginManager renders the page]
    FORMS{{"Person approves:<br/>source switches form<br/>(forms add-on)"}}
    ICE[Import engine ICE]
    DBM[DatabaseManager<br/>holds NGDPBASE_DATABASE_KEY]
    ATT[AttachmentManager<br/>per-user vault key, live only while signed in]
  end

  subgraph Phr["phr add-on (trust: site code, one door)"]
    PLUG["PhrRecords page plugin<br/>sections, section page, detail, technical"]
    DISP["Pure: sections.ts, display.ts,<br/>ported classifiers (no DB, no HTML escaping)"]
    REC[Receiver + FHIR/C-CDA shims]
    MGR["PhrManager: the one door<br/>PDP + owner check + opt-in + audit"]
    STORE["PhrRecordStore<br/>handle bound to one owner"]
  end

  subgraph Data["Encrypted at rest"]
    DB[("phr.db<br/>records, section + origin columns,<br/>search index, source switches")]
    VAULT[("PHR vault<br/>original files")]
  end

  subgraph Build["Build time only"]
    AG[Coding agent]
    FIX[(Synthetic fixtures + CI)]
  end

  P --> S --> CON
  C --- S
  P --> IMP --> ICE --> REC --> MGR
  ICE --> ATT --> VAULT
  P -->|"GET page, ?section= ?record= ?q="| PM --> PLUG --> MGR
  P --> FORMS --> MGR
  PLUG --> DISP
  MGR --> PDP
  MGR --> AUD
  MGR --> STORE --> DBM --> DB
  AG --> FIX
  AG -. "cannot reach" .-> DB
  AG -. "cannot reach" .-> VAULT
```

- The person approves in three places: turning health records on and accepting phr's terms (core's consent, which the door checks on every call), choosing what to upload, and switching sources on or off. Nothing in this design runs without the person's own request. No background job reads records for the dashboard.
- Credentials: the database key is held by core's DatabaseManager. The vault key exists only while the person's session is live. phr holds neither, and the page plugin never sees either.
- The plugin reaches records only through PhrManager. PhrRecordStore is the only code with SQL (`__tests__/storeDoor.test.ts` enforces this). This design keeps both rules.
- The coding agent works on synthetic fixtures and CI only. It never reads phr.db, the vault, or a real export.

## The page

### Where it lives

The dashboard replaces what `[{PhrRecords}]` draws on the existing __My Health Records__ page (`addons/phr/pages/my-health-records.md`). Keeping that page means three things stay as they are:

- `PHR_CONSENT.paths` in `index.ts`, so a new terms version is still asked there;
- the Admin dashboard card link;
- the note form below the plugin.

The plugin stays server-rendered, `volatile: true`, and escapes every value with `context.formatters.escapeHtml`. It uses no Angular and no client script. It reads three query parameters, as it already reads `q`:

| URL                                                  | What the plugin draws                                                                   |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `/view/my-health-records`                            | The dashboard: search, newest records, then every section with its count and first rows |
| `...?section=medications&page=2`                     | One section, all of its rows, 50 per page                                               |
| `...?record=MedicationStatement/p3f…`                | One record's detail, in plain words, with your notes on it                              |
| `...?record=MedicationStatement/p3f…&view=technical` | The full stored FHIR record, as JSON, with its Provenance                               |
| `...?q=glucose`                                      | Search results in place of "Newest records" (unchanged behaviour)                       |

The `record` value is checked against `^[A-Z][A-Za-z]+/[A-Za-z0-9\-.]{1,64}$` before it reaches the door, and `section` against the fixed list of section ids. Anything else draws the dashboard.

### Layout, top to bottom

1. __Search.__ The "Find in your records" box and its results stay as they are today (requirement 11). Results honour the source switches.
2. __Your sources__: one line per source, with its record count and an on/off switch (see Sources). Hidden until a person has records from more than one source.
3. __Newest records__: the 10 newest, as today.
4. __The sections__, in the live page's order. Each shows a heading, a count ("12 medications"), its first 5 rows, and "See all 12" when there are more. An empty section says so in one line and guesses nothing (requirement 6).
5. __Everything else__: every record no section above takes (requirement 9). It is always last and never hidden.
6. A count line: "All 1,204 of your records are in the sections above." (See "Proving the counts".)

### The sections

The live `DEFAULT_TILES` order and labels, with Health left out (see below). Each section is fed only by the kinds and categories listed. The "What it answers" column is the patient's question, which sets the wording of the section's rows.

| #   | Section (live label) | What it answers                    | Fed by                                                                                                                      | A row says                                                                                          |
| --- | -------------------- | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| 1   | Medical Concerns     | "What are my health problems?"     | `Condition` classified as a health problem (tiers A and B of the classification doc)                                        | "High blood pressure: active since 2019-04-02 · Self-reported" or "· Source: Example Health Portal" |
| 2   | Patient Profile      | "What do my records say about me?" | `Condition` classified as a profile item (tier C); `Observation` with category `social-history`; `Patient`                  | "Former smoker (recorded 2021-06-01)"; "Your details as Example Clinic has them"                    |
| 3   | Medications          | "What am I taking?"                | `MedicationRequest`, `MedicationStatement`, `MedicationDispense`, `MedicationAdministration`, `Medication`                  | "Lisinopril 10 mg tablet: active, prescribed 2024-01-15"                                            |
| 4   | Allergies            | "What am I allergic to?"           | `AllergyIntolerance`                                                                                                        | "Penicillin: hives (confirmed)"; "No known allergies, as recorded 2023-02-10"                       |
| 5   | Lab Results          | "What did my tests show?"          | `Observation` not taken by 2 or 7 (lab, vital signs, other measurements), `DiagnosticReport`                                | "Glucose 98 mg/dL on 2024-03-02"; "Blood pressure 120/80 mmHg on 2024-03-02"                        |
| 6   | Immunizations        | "Which vaccines have I had?"       | `Immunization`                                                                                                              | "Influenza vaccine: given 2023-10-05"                                                               |
| 7   | Visits & Notes       | "When did I see someone?"          | `Encounter`                                                                                                                 | "Office visit on 2024-01-15"                                                                        |
| 8   | Procedures           | "What was done to me?"             | `Procedure`                                                                                                                 | "Colonoscopy: completed 2022-08-30"                                                                 |
| 9   | Documents            | "What papers do I have?"           | `DocumentReference`, `Composition` (each C-CDA document), `Media`, `Binary`                                                 | "Summary of care document, 2024-01-15"                                                              |
| 10  | Practitioners        | "Who looks after me?"              | `Practitioner`, `PractitionerRole`, `CareTeam`, `Organization`                                                              | "Dr. A. Example (Family medicine)"; "Example Clinic (organization)"                                 |
| —   | Everything else      | "What else was sent?"              | Every other kind except notes (`Communication`) and `Provenance`, which `display.ts` already leaves out of lists and counts | "Insurance coverage: Example Health Plan, 2024" or the provider's own words (below)                 |

Lab Results keeps vital signs inside it, under a "Measurements" sub-heading, as the live tile does: its tile counts every `Observation`. The README's separate Vitals, Blood Pressure, Weight and Height widgets were Go-era (open question 2).

Health (wearables) is left out. The live page hides it when health is off, and phr's import drops the one kind of record it would show: 269 daily step counts with no id ([#1091](https://github.com/jwilleke/yourphr/issues/1091)). Until #1091 lands and Jim decides (open question 1), any `Observation` with category `activity` that does arrive is listed under Lab Results, so nothing is dropped.

Every row has the same shape: what it is, its date, and who it came from (requirement 3). The name comes from `recordName`, the date from `recordDate` (the date the record states, never when phr stored it), and a value from `recordValue`. The state words ("active", "completed", "confirmed") come from the legacy classifiers. No row shows a code, a FHIR kind name or an id. Rows are ordered by the record's stated date, newest first. Rows with no stated date come after the dated ones, as "date not stated".

"Who it came from" uses the legacy rule (classification doc, "Provenance resolver"): the record's own author references, then "Self-reported" for a patient-asserted record, then the floor "Source: [source label]". Slice 1 uses only the floor. The author references come in slice 5, and the page never names a clinician the record does not name.

### The detail view

One click on a row opens `?record=Type/id`, through `PhrManager.read`, which is audited per record as today. It shows:

- the plain-words summary, larger;
- each field the record states, as a labelled line: Started, Recorded and Ended kept apart (classification doc, "Codes & notes"), the dose and instructions for a medication, reactions for an allergy;
- the record's own notes (`note[]`, narrative text), shown in full and labelled "Your provider's note";
- the person's own notes on it (from `PhrManager.notes`, as the list shows today), and a link to the note form already on the page;
- "Where this came from": the source label and the date phr last received it (the Provenance's `recorded`);
- a link, "Show the full technical record", one click further (requirement 4).

The technical view (`&view=technical`) shows the stored resource as indented JSON in a `<pre>`, escaped. Below it is its Provenance, which keeps the provider's original id and server (yourphr#784). Codes appear here and only here. The Provenance is found through the existing store search on `Provenance` by `target` (indexed), so no new door is needed.

## Patient first, and never drop

### A record phr cannot put in plain words

phr has no code-to-plain-words dictionary, and this design adds none. A row's plain words are phr's own words (the section, the state, the date) around the name the record itself states. When that is not enough, the row falls back in this order, and every fallback is labelled:

1. The record states a name (`code.text`, a coding's `display`, `description`, `title`): show it. This covers most records. It is the provider's term, shown as written.
2. It states no name but has narrative (`text.div` with tags stripped, or `note[].text`): show the first 120 characters under the label __"In your provider's words:"__.
3. It states nothing readable: show "Your provider sent a [kind of record] without a name", with its date and source. The detail and technical views still open.

A kind no section takes goes to "Everything else", in the same row shape. The kind name comes from `kindName` in `display.ts`, which splits an unknown FHIR name into words ("medication dispense") instead of hiding it.

The condition rules keep the legacy safety bias: when the signals conflict, the record counts as a health problem, never as a profile item. This keeps FollowMyHealth's "Health Conditions" and "Personal Health Conditions" apart (requirement 5). A record its source marked `entered-in-error` is not dropped, which differs from the legacy app. It is listed last in its section under "Withdrawn by your provider (entered in error)" and counted there, because requirement 9 says nothing provided is hidden. A `refuted` condition is listed under "Ruled out".

### Proving the counts

Each record gets one section, from one pure, total function:

```ts
// addons/phr/sections.ts — pure: no database, no HTML.
export type SectionId =
  | "concerns"
  | "profile"
  | "medications"
  | "allergies"
  | "labs"
  | "immunizations"
  | "visits"
  | "procedures"
  | "documents"
  | "practitioners"
  | "other";
export function sectionOf(resource: Record<string, unknown>): SectionId | null; // null only for Communication, Provenance
```

The store keeps that answer in a new column, `phr_resources.section`. It is written by `put()` in the same transaction as the search index, from the same content. It is an index derived from the record, like `phr_search_index`, and the store still decides nothing: it calls a pure function. A migration adds the column and the index `(owner, deleted, section, last_updated)`, and fills existing rows by running `sectionOf` over them, as migration `20261022000000` already rewrites rows in JS. `PHR_SECTION_VERSION` is stored with each row. When `sectionOf` changes, rows built by an older version are filled again at start, in the background, as `rekeyOwners` does.

The counts then come from the same rows as the lists:

- __Section counts__ come from one query: `SELECT section, COUNT(*) … WHERE owner = ? AND deleted = 0 AND section IS NOT NULL GROUP BY section`.
- __Section lists__ use `… WHERE owner = ? AND deleted = 0 AND section = ? ORDER BY … LIMIT ? OFFSET ?`. Paging a section to its end lists exactly its count.
- __A runtime check__: the plugin also has `countsByType` for record kinds (`shownAsRecord`). It writes the count line only when the two totals agree. When they differ, the line says "Some records could not be placed in a section; they are listed under Everything else", and phr logs the two numbers (counts only, never content). A difference means the column is stale. Records stay reachable either way, because "Everything else" lists `section IS NULL` rows of record kinds too.
- __Tests__, on a synthetic fixture with every kind the shims produce, a FollowMyHealth-shaped Condition set (tiers A, B, C, `entered-in-error`) and a kind no section names:
  - every stored record appears in exactly one section;
  - the section counts add up to the `countsByType` total;
  - paging each section to its end yields its count.

With sources switched off, the same queries add `AND origin NOT IN (…)`. The page then also says how many records the switches are hiding ("312 records from 1 source are switched off"), so the person never mistakes a hidden record for a missing one.

## Sources (requirement 10)

### What exists today

- `IMPORT_SOURCE_ID = 'folder'` (`importers/receiver.ts`) is passed to `importFile`, and every imported record is stored with `source_id = 'folder'`.
- `source_id` is not only a label. It does two jobs that must not change:
  1. `put()` refuses with 409 a write to an existing id from a different `source_id` (the cross-source guard);
  2. `writeFile` passes `urn:yourphr:source:${sourceId}` to `localiseRecords` as the fallback origin, and phr's record ids are derived from it.
     Giving each upload its own `source_id` would give every re-imported record a new phr id (duplicates). For records that are already stored, it would make every re-import a 409 conflict.
- The real origin of each record is already worked out at import (`localIds.ts`): the server base of its Bundle `fullUrl`, else `meta.source`, else the fallback. It is kept only inside the record's Provenance (`entity[0].what.identifier.system`). It is not indexed, so filtering by it would mean reading every Provenance on every page view.
- The store already has an `(owner, source_id, deleted, resource_type)` index from #908's fix, but `source_id` holds one value for every imported record.

So `StoredRecord.sourceId` stays as it is: the id namespace and conflict guard. Both options below add a new column. The Provenance stays the FHIR record of where a record came from, and the new column is an index of it.

### Option A (recommended): a source is the origin a record states

A source is the provider server or portal a record says it came from. Records from a download that names no server are one source, "Files that don't say where they came from".

- __Recorded as__ a new column `phr_resources.origin` plus `StoredRecord.origin`, with the index `(owner, origin, deleted, section)`. `localiseRecords` already computes each record's origin; slice 2 makes it return that origin, and `writeFile` passes it to `put()`, which writes it even when the content is unchanged, so a re-import fills it.
- __C-CDA__: a C-CDA document has no `fullUrl`. Its records' origin is the document's custodian organization when the document states one, and the fallback otherwise. This value goes only into the `origin` column. phr ids keep using today's origin, so no record gets a new id.
- __Label__: the name of the organization the records state for that origin. Otherwise the host, from a small fixed table of known portal hosts (for example `fhir.example-portal.test` → "Example Health Portal"). Otherwise the host as written. Never a guessed name.
- __Existing records__: the migration fills `origin` from each record's own Provenance with SQLite's `json_extract`, one owner's rows at a time. Records with no Provenance get `'not-stated'`. These are dev-seed rows; the person's notes are `Communication` and never listed. Existing C-CDA records land in "Files that don't say where they came from" until their file is imported again.
- __Fits__ the person's own picture ("my hospital's portal") and #1069 (one export is one source). It stays stable across re-imports of newer exports from the same portal.
- __Cost__: a provider that has several servers shows as several sources, and two providers behind one portal show as one. Both are what the records state.

### Option B: a source is one upload

A source is one import run, the set of files a person uploaded at one time.

- __Recorded as__ `phr_resources.upload_id`: the import engine's run id (if `IceItem` carries one; this needs checking against ngdpbase) or a phr-made id per run. The label is the upload's date and its first file's name.
- __Existing records__: all go into one upload, "Imported before 2026-12".
- __Cost__: a record keeps the upload that first created it. A newer download of the same portal updates records in place, so switching off "the January upload" hides records the person last received in March. A file the engine skips as unchanged adds nothing to the new upload, so the new upload looks smaller than what was in it. The person sees uploads they never thought of as sources. It helps with testing ("what did this file add?") but misleads as a filter.

__Recommendation: Option A.__ It needs no new id, it is stable across re-imports, it uses an origin phr already computes, and it matches how #1069 defines a provider export. Option B's testing use is mostly covered already: core's import screen reports, per file, how many records were new, updated or unchanged.

### The on/off switches

- __Stored__ in phr.db, in a new table `phr_settings (owner, key, value)` where the key is `hidden-origins`, through two new door methods, `viewSettings` (`phr-read`) and `setHiddenSources` (`phr-write`, audited, the audit carrying no origins). No row means all sources are on (the default). The setting belongs to the owner of the records, so under a proxy grant the person acting sees, and changes, the owner's switches. Core has no per-user add-on preference to use instead (Prior work).
- __Shown__ as "Your sources", one checkbox per source with its count, through core's forms add-on: phr ships the form and handles it, as it does the note form (`forms/noteForm.ts`). The form's choices come from `PhrManager.sourceOptions`, called with the viewer, and its handler refuses any value it did not offer, as `toFormOptions` does. Without the forms add-on, the list still shows and says the switches are not available.
- __Changes only what is shown.__ Nothing is deleted. Re-imports, notes and the technical view of a directly opened record are unaffected. A record from a switched-off source, opened by its link, says "This source is switched off on your dashboard" above it.

### Search honours the switches (requirement 11)

`findText` gains an optional `hiddenOrigins` argument. The store adds `AND r.origin NOT IN (…)` inside the existing owner-bound FTS join, before `LIMIT`, so 25 results are still 25 shown results. When the switches hide some matches, the page says "3 more matches are in sources you switched off" from a second count over the same join.

## The one door

Everything goes through `PhrManager.access()`: PDP decision, owner check, opt-in, audit, then a store handle bound to one owner. No new code touches phr.db outside `PhrRecordStore`.

| New or changed PhrManager method        | Action                   | Audited as       | Store calls (all `owner = ?` first)                                                                                        |
| --------------------------------------- | ------------------------ | ---------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `dashboard(caller, { perSection })`     | `phr-read`               | `dashboard`      | `viewSettings`, `countsBySection(hidden)`, `countsByType`, `sectionRows(id, hidden, perSection)` × 11, `recent`, `sources` |
| `section(caller, id, page)`             | `phr-read`               | `dashboard:<id>` | `viewSettings`, `sectionRows(id, hidden, 50, offset)`, `countsBySection(hidden)`                                           |
| `read` (exists) plus `provenanceOf`     | `phr-read`               | `Type/id`        | `read`, `search('Provenance', [target = Type/id])`                                                                         |
| `findText` (exists, gains the switches) | `phr-read`               | `text-search`    | `viewSettings`, `findText(q, limit, hidden)`                                                                               |
| `sourceOptions`, `setHiddenSources`     | `phr-read` / `phr-write` | `sources`        | `sources`, `putSetting`                                                                                                    |

One page view is one door call and one audit event, as `overview` is today. The audit never carries record content, origins or search words, as today.

## Performance

A page view never reads record content beyond what it draws, and never touches another owner's rows. That is the #908 rule, which phr's owner-first indexes already follow.

- `countsBySection` and `sources` are `GROUP BY` queries on owner-first covering indexes. They read index entries, not record JSON.
- Each section reads its first 5 rows by index: 11 small `LIMIT` queries per page view. A section page reads 50.
- Classification happens once per record, at write time (`sectionOf` in `put()`), not per page view. That is the reason the section is a column. Without it, the Lab Results count would need to parse every Observation on every view, and one export can hold hundreds.
- Tests assert the plan: `EXPLAIN QUERY PLAN` for each new query uses an index whose first column is `owner`, with no `SCAN phr_resources`, as `storeDoor.test.ts` checks other store rules. A timing test on 20,000 synthetic records for one owner and 20,000 for another bounds a dashboard call at ten times the local time.

## Slices

Each slice ships alone, keeps every requirement it touches, and ends with its own check. Every slice keeps "Everything else" and the count line, so nothing provided is hidden at any point (requirement 9). Build issues, one per slice, replace placeholder #1095 and are filed before this design is marked ready.

1. __The frame and three sections: Medications, Allergies, Immunizations, plus detail.__
   - Builds: `sections.ts`, the `section` column and its migration, `dashboard` / `section` door calls, the section page, the detail and technical views.
   - Rows use today's `display.ts` with the medication, allergy and immunization state words ported from `src/medication`, `src/allergies` and `src/immunizations`. These are ported, not imported, because the add-on is its own package, as `fhirIndex.ts` was ported (operator decision 2026-10-21).
   - Search and Newest records stay. Every other record is under "Everything else".
   - These three come first because each is one FHIR kind. Health problems need the condition classifier to keep requirement 5, so they come in slice 3 (open question 3).
   - Verified when: on a synthetic fixture, the page shows the three sections with counts equal to the stored rows, "Everything else" holds every other record, a row opens its detail and then its technical record, and the plan test shows no `SCAN phr_resources`.
2. __Sources and the switches__ (Option A, if Jim picks it).
   - Builds: the `origin` column and its backfill, `localiseRecords` returning origins, the custodian for C-CDA, `phr_settings`, the sources form, and the filter on sections, counts and search.
   - Verified when: with a synthetic fixture from two portals plus one C-CDA, three sources show with correct counts. Switching one off removes exactly its records from every section, count and search result, and says how many are hidden. Switching it on restores them. A re-import changes no phr id.
3. __Medical Concerns and Patient Profile.__
   - Builds: port of `src/conditions` (tiers, states, safety bias); `entered-in-error` and `refuted` listed and labelled; `social-history` Observations and `Patient` in Profile.
   - Verified when: a synthetic FollowMyHealth-shaped Condition set puts tier A and B items in Medical Concerns and tier C in Patient Profile, a conflicting record goes to Medical Concerns, and the counts still add up.
4. __The remaining live sections__: Lab Results (with Measurements), Visits & Notes, Procedures, Documents, Practitioners.
   - Builds: port of `src/classify` (`legibleClass` for visits, report categories) and the procedure and document state words.
   - Verified when: "Everything else" holds only kinds no section names (for example `Coverage`), and every live section has a synthetic record in it and its count equals its rows.
5. __Who said it.__
   - Builds: port of `src/provenance` (author references → named Practitioner or Organization, "Self-reported", then the source floor).
   - Verified when: synthetic records with each reference shape name their author, a patient-asserted one says "Self-reported", and a record with no author says "Source: [source label]" and nothing more.

Later, each only if Jim asks: the Health section after #1091; one row per drug for Medications (the legacy reconciled model, showing "3 records" on the row so counts stay equal); Vitals as its own section.

## Requirements traceability

| Requirement                                      | Where                                                                        |
| ------------------------------------------------ | ---------------------------------------------------------------------------- |
| 1 Own records, one door, audited                 | The one door; Data flow                                                      |
| 2 Patient's words, legacy order                  | The sections (from `DEFAULT_TILES`)                                          |
| 3 Plain row: what, date, who; no codes           | The sections, row shape                                                      |
| 4 Detail, technical one click further            | The detail view                                                              |
| 5 FollowMyHealth's two condition lists not mixed | Slice 3, classifier with safety bias                                         |
| 6 Empty section says so                          | Layout, item 4                                                               |
| 7 Works on Bundle and C-CDA records              | Sections cover both shims' kinds; `Composition` under Documents              |
| 8 Patient first                                  | "What it answers" column; clinical detail only in detail and technical views |
| 9 Nothing dropped, counts match                  | Never drop; Proving the counts                                               |
| 10 Source switches, default on, nothing deleted  | Sources                                                                      |
| 11 Search stays, honours switches                | Layout, item 1; Search honours the switches                                  |

## Jim's answers (2026-12-11) and slice 1 as built

Recorded on [#1093](https://github.com/jwilleke/yourphr/issues/1093#issuecomment-7636871360). They change the plan above as follows.

1. Health (wearables): stay at the 10 live sections for now; add Health after #1091.
2. Vital signs get their own section, __Vitals__ (vitals, blood pressure, weight, height), after Allergies and before Lab Results. It is in `SECTIONS` (`addons/phr/sections.ts`) and built in a later slice; until then measurements are under "Everything else".
3. __Medical Concerns moves into slice 1__, with the condition classifier ported from `src/conditions` (tiers A, B, C and the safety bias). Tier C ("Personal Health Conditions") stays under "Everything else" until Patient Profile is built (slice 3), so it is never in Medical Concerns. Ruled-out and `entered-in-error` conditions are listed last in their section, under their own sub-headings.
4. Sources: Option A. A source is the provider or portal a record names, or __"Patient provided"__ when the patient uploaded or entered it. Slice 1 says "Patient provided" from explicit signals only (the patient asserted or recorded it, a patient note, or a file the patient uploaded) and otherwise the floor "Source: your imported records"; slice 2 names the provider.
5. The source switches apply to the current visit only and are not saved. Slice 2 therefore needs no `phr_settings` table or `setHiddenSources` door method: the switches ride on the page's query.
6. Every row and every detail view has __"Show raw data"__: the record's FHIR JSON exactly as stored in phr.db (with its Provenance on the detail and technical views). A file kept in the vault (a `DocumentReference` whose attachment is `/attachments/<id>`) also has __"Open file"__. No other URL a record carries is ever linked.

Slice 1 as built (`addons/phr`):

- `sections.ts` (pure): `SECTIONS`, `sectionOf`, `placement` (section, rank, stated date), row words, detail fields, `sourceWords`, `uploadedFileUrl`.
- `phr_resources` gains `section`, `section_rank`, `section_date` and `section_version`, written by `put()` in the record's own transaction, with the index `(owner, deleted, section, section_rank, section_date, id)`. Migration `20261211000000` places existing rows; `refillSections()` places again, at start, rows placed by an older `PHR_SECTION_VERSION`.
- Door methods `dashboard` (audited `dashboard`, search included so a page view is one door call), `section` (`dashboard:<id>`) and `recordView` (`Type/id`, with its Provenance and the user's notes).
- A search shows only its results, as the page did before, with a link back to the dashboard.

## Open questions for Jim (answered 2026-12-11, above)

1. Health (wearables) is the live page's 11th tile and is hidden when health is off. Should the phr dashboard have it once step counts import (#1091), or stay at the 10 sections you see today?
2. Should vital signs stay inside Lab Results, as the live tile does, or get their own section, as the old README listed (Vitals, Blood Pressure, Weight, Height)?
3. Is starting with Medications, Allergies and Immunizations right, with Medical Concerns and Patient Profile in slice 3 so FollowMyHealth's two condition lists are never mixed? Or do you want Medical Concerns in the first slice?
4. Sources: Option A (a source is the provider or portal a record names), or Option B (a source is one upload)?
5. Should the switches be saved for the person, as designed, or apply only to the current visit, since you said "at least for testing"?
