# @yourphr/phr-addon

yourPHR as an [ngdpbase](https://github.com/jwilleke/ngdpbase) add-on: "Your medical records, immediately and in your hands — for free."

__Early development.__ The "My Health Records" page is a health dashboard (yourphr#1095, slice 1 of [the design](../../docs/design/phr-health-dashboard.md)): search, the newest records, then Medical Concerns, Medications, Allergies, Immunizations, Procedures, Documents and "Everything else", each row in plain words with "Show raw data" (the FHIR record exactly as stored) and, for a kept PDF, image or DICOM file, "Open file". Records are turned on per user by a "Health records" switch in their profile (off until they turn it on), and kept files go in one encrypted PHR vault per user.

"My Health Trends" (`[{PhrTrends}]`, yourphr#940) draws one chart per lab or measurement across every source and year. Results are grouped only by the LOINC code and unit each record states: nothing is matched by name or converted between units, results without a LOINC code are listed on their own, entered-in-error and cancelled results are left out of the charts (and listed), a gap of more than a year breaks the line, and a normal range is drawn only when the lab stated one. Blood pressure panels (85354-9, 55284-4) pair their systolic and diastolic numbers on one chart. Every dot opens its record, every chart has a table of the exact numbers under it, and `?code=<loinc>` (or `code='<loinc>'` on the plugin) shows one test on its own. It is plain HTML and inline SVG with no script, styled by `public/css/phr-trends.css`.

The files the add-on imports, and what it stores from each, are listed in [IMPORT-FORMATS.md](IMPORT-FORMATS.md).

## Install on an ngdpbase site

Name it in the site's configuration. ngdpbase installs it pinned to the exact version and checks that its npm provenance comes from this repository:

```json
{
  "ngdpbase.addons.install.phr": {
    "package": "@yourphr/phr-addon",
    "version": "0.0.1",
    "repository": "github.com/jwilleke/yourphr"
  },
  "ngdpbase.addons.phr.enabled": true
}
```

Needs ngdpbase 5.30.1 or later (its import engine takes phr's FHIR and C-CDA readers and its document reader for PDFs, images and DICOM files, and keeps each original in the user's encrypted PHR vault; a document is typed by core's `sniffMime` and stored once, by its SHA-256, through core's AttachmentManager, so `ngdpbase.attachment.maxsize` caps it), with its database turned on (`ngdpbase.database.provider: "sqlite"`) and `NGDPBASE_DATABASE_KEY` set and Node 24.15 or later.

## Source

[github.com/jwilleke/yourphr](https://github.com/jwilleke/yourphr), folder `addons/phr/`. Licensed GPL-3.0-only.

## Page widgets

Any wiki page can show pieces of the health dashboard (yourphr#1173). Each one shows only the signed-in user's own records (or those of someone they act for), reads them through `PhrManager` in one audited call, and works without JavaScript.

| Widget | What it shows |
| --- | --- |
| `[{PhrRecords}]` | The whole health dashboard (search, newest records, sections, one record). |
| `[{PhrGlance}]` | At-a-glance tiles: active (or given) and total records per section. |
| `[{PhrNewestRecords limit='10' view='timeline'}]` | The newest records by month: `timeline` by the date each record states, `changed` by when it arrived. |
| `[{PhrSection section='concerns' view='table' status='all' limit='10'}]` | One section (`concerns`, `medications`, `allergies`, `immunizations`, `procedures`, `documents`, `other`) as `table`, `cards` or `split` (current, past, ruled out). |
| `[{PhrVisitSummary}]` | A one-page sheet to print for a visit. Anything it leaves out is counted. |
| `[{PhrBodyMap}]` | Front and back body outlines with the places the records name (yourphr#352). |

The body map places a record only from the body site it states (`Condition.bodySite`, `Procedure.bodySite`, `ImagingStudy.series.bodySite`). It never places one from a condition's name, and it shows a side only when the record states one. Records with no body site, and sites that match no region, are listed under the map, so nothing is hidden.

Record links in a widget go to `/view/my-health-records`. The add-on ships two pages that use the widgets: `my-health-at-a-glance` and `my-visit-summary`.
