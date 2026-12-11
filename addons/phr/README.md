# @yourphr/phr-addon

yourPHR as an [ngdpbase](https://github.com/jwilleke/ngdpbase) add-on: "Your medical records, immediately and in your hands — for free."

__Early development.__ The "My Health Records" page is a health dashboard (yourphr#1095, slice 1 of [the design](../../docs/design/phr-health-dashboard.md)): search, the newest records, then Medical Concerns, Medications, Allergies, Immunizations and "Everything else", each row in plain words with "Show raw data" (the FHIR record exactly as stored) and, for a kept PDF, image or DICOM file, "Open file". Records are turned on per user by a "Health records" switch in their profile (off until they turn it on), and kept files go in one encrypted PHR vault per user.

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
