# Keeping PDFs, DICOM files and images

Upload a PDF, a DICOM file or a picture (PNG, JPEG, GIF or WebP) on the Sources page, the same way you upload a FHIR or C-CDA export. YourPHR keeps the file as it is. It does not try to read facts out of it.

This brings back what v2 did ([#255](https://github.com/jwilleke/yourphr/issues/255)). It was missing from v3.0.0 until [#737](https://github.com/jwilleke/yourphr/issues/737).

## What happens to the file

- __The type comes from the file's content__, not its name. A scan called `letter.pdf` that is really a web page is refused. A DICOM file from an imaging CD with no extension (`IM0001`) is recognised. SVG images are not accepted, because an SVG can carry script.
- __It is stored as two FHIR records__: a `Binary` holding the bytes, and a `DocumentReference` that names the file and points at it. The `DocumentReference` is about you: its subject is your own person record.
- __It lands in one source per account__, called __Uploaded documents__. Remove that source to remove every document you uploaded.
- __The same file twice is one document.__ Record ids come from the file's SHA-256, so uploading it again changes nothing.
- __Open it from your records.__ The document's page shows a PDF or image in the browser and has a Download button. A DICOM file opens in the basic image viewer.
- __DICOM__: YourPHR reads a few study fields from the file header: date, modality, body part, the study and series descriptions, and the study UID. They label the document. It never reads the patient's name or other identifying tags. Listing whole studies is [#942](https://github.com/jwilleke/yourphr/issues/942), and a full viewer is [#1067](https://github.com/jwilleke/yourphr/issues/1067).

## Where it is stored

Documents are stored like every other record: inside the instance's encrypted records database, under the account that uploaded them. Nothing else is needed. There is no new folder, volume or setting, so it works the same on bare metal, Docker and Kubernetes. Documents are included in backups and restores with the rest of the record. A file takes about 1.34 times its size in the database (base64, once): the record's history keeps a summary of it — id, version, when stored, source, type, size and SHA-1 — not a second copy of the bytes, the same as for documents fetched from a connected source (yourphr#776).

## Size limit

| Setting | Default | What it does |
| --- | --- | --- |
| `yourphr.sources.upload.document-max-bytes` | 33554432 (32 MB) | The largest file kept as a document. A larger one is refused with a message naming this setting. |
| `yourphr.sources.upload.max-bytes` | 104857600 (100 MB) | The largest upload of any kind. It applies first. |

A document is stored whole in one record and sent whole to the browser that opens it. That is why its limit is lower than the general upload limit. Change either one on Admin → Configuration. No restart is needed.

## Damaged files uploaded on their own

When you upload a single file, YourPHR refuses it before storing anything if it contains only or almost only zero bytes, is an incomplete PDF or DICOM file, or cannot be read as the PDF, zip or DICOM file its name says. The error names the file and the reason, so you can copy or download it again and upload it on the Sources page. DICOM images are checked by their structure, because a dark image can contain mostly zero pixels. A complete PDF with zero padding after its end is still kept. Existing stored records are not changed.

## Damaged files inside a zip

When you upload a zip, YourPHR checks the files inside it for zero-filled or almost entirely zero-filled content, incomplete PDFs, DICOM files and nested zip archives, and imaging files without a valid DICOM header. The import result lists each flagged file and why it was flagged, so you can copy or download that file again. Readable health records in the same zip are still imported. Nothing already stored is deleted because of these checks.

## What is not included yet

- PDFs and pictures inside a portal's download zip are skipped, as before. They are usually the portal's printable copy and its viewer's images. Importing a folder of your own documents is [#939](https://github.com/jwilleke/yourphr/issues/939).
- Text from scans and photos is not read. That is OCR, [#936](https://github.com/jwilleke/yourphr/issues/936).
