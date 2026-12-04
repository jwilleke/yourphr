# Health Connect Medical Records compared with Apple Health Records

Research note for yourPHR, 4 December 2026 (America/New_York). This is a reading of official Android, Google, and Apple documentation, plus how it lines up with the existing device work. It does not change any live behaviour. Facts below are from the cited pages as they stood on that date. Anything not confirmed in a primary source is marked __unverified__.

Related: [#996](https://github.com/jwilleke/yourphr/issues/996) (Android Health Connect companion), [#314](https://github.com/jwilleke/yourphr/issues/314) (wearables epic), [#251](https://github.com/jwilleke/yourphr/issues/251) (Apple Health Records supported-institution list), [connected-devices.md](../devices/connected-devices.md), [devices-developer-guide.md](../guides/devices-developer-guide.md), and the [30 September 2026 device review](2026-09-30-yourphr-314-device-review.md).

## Recommendation

Keep [#996](https://github.com/jwilleke/yourphr/issues/996) scoped to Health Connect fitness and vital data: steps, sleep, heart rate, weight, oxygen, and the other types already described in the connected-devices contract. That remains the viable first Android companion path.

Health Connect Medical Records does __not__ yet make an Android companion a reliable path for clinical records, even though a companion can, with the user's permission, read FHIR resources that another app has already written into Health Connect.

The gap is not the read API. Official Android documentation says a third-party app can read `MedicalResource` records written by other apps. The gap is population and maturity:

- Health Connect itself does not connect to hospitals or fetch records. Another app has to write them in.
- The Medical Records APIs are still marked experimental in the Jetpack SDK, including in the 1.1.0 stable client.
- Changelog (incremental-change) APIs for medical records have not been built yet.
- I could not find a primary source that names a US hospital portal or EHR app that is actually writing Medical Records into Health Connect today, nor an official statement that Google Health writes the records it fetches from providers into Health Connect.

Clinical records should continue to come in through SMART on FHIR, provider exports, and, on iPhone, Apple Health Records. An optional Medical Records read on the Android companion can be considered later, after the APIs leave the experimental annotation, Play review for those permissions is proven, and we have checked on a real Pixel whether any writer has actually filled the store.

## What Health Connect Medical Records is

Health Connect is Android's on-device store that lets health and fitness apps share data, with the user deciding which apps may read or write each type. [Medical Records](https://developer.android.com/health-and-fitness/health-connect/medical-records) extends that store to basic clinical data in [FHIR](https://www.hl7.org/fhir/) form.

It has three parts:

1. A write API, so an app can create a `MedicalDataSource` (a user-visible source such as a hospital or an API) and upsert `MedicalResource` records into it.
2. A user-facing browser in Health Connect, with its own permissions screen, so the person can see medical data and allow downstream reads.
3. A read API, so another app can read those resources if the user grants the matching permissions.

A `MedicalDataSource` holds a display name, a FHIR base URI (the FHIR server URL, or an app-defined URI such as a deep link if there is no FHIR URL), the writing app's package name, and a FHIR version. Each `MedicalResource` is a JSON FHIR resource plus metadata, and is mapped automatically to a user-facing Medical Resource Type that lines up with a read permission.

Health Connect is intended to hold medical records for a single person at a time. Unsupported Observation categories are not written. Contained (nested) FHIR resources are rejected.

## Versions, SDK, and status

As of 4 December 2026:

- The Jetpack client is `androidx.health.connect:connect-client`. [Release notes](https://developer.android.com/jetpack/androidx/releases/health-connect) (last updated 26 August 2026) list __1.1.0 as the stable release__ and __1.2.0-alpha06 as the current alpha__.
- The Medical Records guides are written for __Health Connect version 1.1.0-beta02 or later__. Updating to that Jetpack version requires the app to be compiled against the __Android 16 SDK__.
- The APIs are still annotated [`@ExperimentalPersonalHealthRecordApi`](https://developer.android.com/reference/androidx/health/connect/client/feature/ExperimentalPersonalHealthRecordApi). The annotation message says they are experimental and could change. That annotation was still present in the API reference last updated 26 October 2026, including on the stable 1.1.0 surface.
- A device may have Health Connect without Medical Records. Apps must check `HealthConnectFeatures.getFeatureStatus(FEATURE_PERSONAL_HEALTH_RECORD)` and only use the APIs when the result is `FEATURE_STATUS_AVAILABLE`. See [Check for feature availability](https://developer.android.com/health-and-fitness/health-connect/features/availability).
- [Health Connect itself](https://developer.android.com/health-and-fitness/health-connect/availability) needs Android 9 or higher with Google Play services. On Android 14 and higher it is a system component (Settings). On Android 13 and lower it is a Play Store app. It is not supported on work profiles.
- A 18 March 2025 [Google product blog](https://blog.google/innovation-and-ai/technology/health/the-check-up-health-ai-updates-2025/) said Medical Records APIs had been "launched globally" in Health Connect. That is a product announcement. It does not override the experimental SDK annotation still on the APIs in late 2026.

The [Medical Records overview](https://developer.android.com/health-and-fitness/health-connect/medical-records) also still lists these limits: the Play policy for Medical Records access "is still being developed", and changelog-based APIs have not been developed for Medical Records yet. Play did publish Health Connect health-records policy updates on 5 March 2025 (see [Play Store policy](#play-store-policy) below). Treat the overview sentence as possibly stale, and the experimental annotation and missing changelogs as current.

## Supported FHIR versions and resource types

[Medical Records data format](https://developer.android.com/health-and-fitness/health-connect/medical-records/data-format) supports FHIR __R4 (v4.0.1)__ and __R4B (v4.3.0)__. Supported resource types are based roughly on International Patient Summary sections. Observations are classified by LOINC codes and FHIR categories.

| Health Connect Medical Resource Type | FHIR resource(s) | Read permission |
|---|---|---|
| Allergies | AllergyIntolerance | `READ_MEDICAL_DATA_ALLERGIES_INTOLERANCES` |
| Conditions | Condition | `READ_MEDICAL_DATA_CONDITIONS` |
| Laboratory | Observation, `laboratory` category | `READ_MEDICAL_DATA_LABORATORY_RESULTS` |
| Medications | Medication, MedicationRequest, MedicationStatement | `READ_MEDICAL_DATA_MEDICATIONS` |
| Personal details | Patient | `READ_MEDICAL_DATA_PERSONAL_DETAILS` |
| Practitioner details | Practitioner, PractitionerRole | `READ_MEDICAL_DATA_PRACTITIONER_DETAILS` |
| Pregnancy | Observation, pregnancy LOINC codes | `READ_MEDICAL_DATA_PREGNANCY` |
| Procedures | Procedure | `READ_MEDICAL_DATA_PROCEDURES` |
| Social history | Observation, social-history category / LOINC codes | `READ_MEDICAL_DATA_SOCIAL_HISTORY` |
| Vaccines | Immunization | `READ_MEDICAL_DATA_VACCINES` |
| Visits | Encounter, Location, Organization | `READ_MEDICAL_DATA_VISITS` |
| Vital signs | Observation, vital-signs category / LOINC codes | `READ_MEDICAL_DATA_VITAL_SIGNS` |

Each permission is in the `android.permission.health.*` namespace. There is a single write permission, `WRITE_MEDICAL_DATA`, covering all medical types.

Not present in this list, compared with Apple Health Records: clinical notes, and insurance coverage. Android has types Apple does not list as separate clinical identifiers, including pregnancy, social history, practitioner details, personal details, and visits (Encounter / Location / Organization).

## How data gets into Health Connect

Health Connect does not fetch records from hospitals. The [write guide](https://developer.android.com/health-and-fitness/health-connect/medical-records/write-data) is for applications that already have FHIR data: check feature availability, request `WRITE_MEDICAL_DATA`, create a `MedicalDataSource`, then upsert JSON. An app can delete only what it wrote. Official help for Google Health says the same in different words: when using the Health Connect path, "you’ll need to set up Health Connect and review your app permissions so your healthcare provider apps can sync with Health Connect."

There are two documented ways records could appear:

1. __A healthcare provider's own app or portal writes them.__ Google's [Health Connect help for Google Health](https://support.google.com/googlehealth/answer/16998660) tells people they also need to set permissions in their medical-record app so it can share with Health Connect. It does not name any US hospital, Epic, MyChart, or similar app that does this. __Unverified:__ whether any widely used US provider portal actually writes Medical Records into Health Connect today.
2. __Another third-party app writes them__, after it has obtained the FHIR data some other way (its own provider connection, a file, or a partner).

[Google Health](https://support.google.com/googlehealth/answer/16998660) can connect to US healthcare providers on its own, separately from Health Connect. That flow is the closest Android counterpart to Apple's "add a hospital in the Health app":

- The person must be 18 or older (or the age required in their country), signed in with a Google account, and have records with a provider in the United States. They may sync only their own records.
- They can connect a provider directly (search, then sign in to that provider's patient portal) or, after verifying identity with CLEAR, have Google Health search for past providers. They may still need to sign in to each provider.
- Google says this US sync often goes through a partner, [b.well](https://support.google.com/googlehealth/answer/16998660), which Google quotes as offering "100% of US patient coverage through connections to over 2.4 million providers, more than 330 payers, and 10 HIEs." That coverage claim is Google's restatement of the partner's claim. It is __not independently verified__ here.
- Once synced this way, "your records are securely stored on Google Health’s servers." The official help does not say those provider-fetched records are also written into on-device Health Connect.
- A third path on Android is the reverse direction: Google Health reads medical records that are already in Health Connect. Google's [Health Connect with Google Health](https://support.google.com/googlehealth/answer/14506680) page lists the same 12 medical types as types Google Health can both read from and write to Health Connect.

So: Google Health can fetch US provider records into the Google Health app, and it is technically able to write those medical types into Health Connect. Official Google documentation does not clearly state that connecting a hospital in Google Health also populates Health Connect. A 23andMe support article ([Connecting Your Health Records… using Google Health for Android](https://support.23andme.org/hc/en-us/articles/43713786654231-Connecting-Your-Health-Records-to-your-23andMe-Profile-using-Google-Health-for-Android)) tells people to connect providers in Google Health and then grant Google Health write permission to Health Connect so other apps can read the records. That is a third-party how-to, not a Google developer or Google Health help page. Treat it as a hint, not a confirmed platform behaviour.

## Read and write permissions, including other apps' data

- __Write:__ `android.permission.health.WRITE_MEDICAL_DATA`. Declare it in the app manifest and in the Play Console, then request it from the user. With that permission, create, upsert, and delete may run in the foreground or the background. An app still cannot delete another app's data. API: [`HealthConnectClient`](https://developer.android.com/reference/androidx/health/connect/client/HealthConnectClient).
- __Read:__ one permission per Medical Resource Type, listed in the table above. The [read guide](https://developer.android.com/health-and-fitness/health-connect/medical-records/read-data) is explicit: "You can read any medical resource (`MedicalResource`) written to Health Connect for the user, including those added by other apps." The same is true of `MedicalDataSource` records. Reads are paged (the sample uses 100 resources per page) and should respect rate limits. There is no changelog / delta API yet, so a sync has to page through types.
- __Background read of other apps' medical data:__ the [`HealthConnectClient` reference](https://developer.android.com/reference/androidx/health/connect/client/HealthConnectClient) is precise. A caller that only holds a medical read permission, and is in the background, may read only __its own__ `MedicalResource` records of that type. To read records written by other apps while in the background, the caller must also hold `PERMISSION_READ_HEALTH_DATA_IN_BACKGROUND` (or be in the foreground). A yourPHR companion that only syncs when the person taps Sync now can read other apps' clinical records with the category permissions alone. Unattended background sync of those records needs the extra background-read permission, and that feature must also be available (`FEATURE_READ_HEALTH_DATA_IN_BACKGROUND`).
- __History limit:__ for ordinary Health Connect fitness data, read permission alone covers about the previous 30 days; older data needs `PERMISSION_READ_HEALTH_DATA_HISTORY`. See [Read raw data](https://developer.android.com/health-and-fitness/health-connect/read-data) and the 12 March 2025 [Android Developers Blog](https://android-developers.googleblog.com/2025/03/health-connect-jetpack-sdk-now-in-beta.html). I did not find official text applying that 30-day default to `MedicalResource` reads. __Unverified__ whether a medical read is limited to 30 days without the history permission.

## Play Store policy

Apps that use Health Connect must [declare the data types](https://developer.android.com/health-and-fitness/health-connect/publish) in the Play Console Health apps form, request only the types they need, and publish a privacy policy that matches the one Health Connect shows. Each type needs a clear, user-benefit justification.

The [Play policy on permissions](https://support.google.com/googleplay/android-developer/answer/16558241) treats Health Connect data, including health records, as personal and sensitive. Approved use cases include fitness and wellness, medical care, and health research, and include apps that journal, monitor, or analyse health records, or help manage chronic conditions or care. Limits include: no headless apps, no apps that solely target children, no sale or use for advertising or credit decisions, encryption in transit, and a privacy policy that explains access, use, sharing, and deletion. Health Connect data may be transferred to a third party only with explicit user consent (or for security, law, or a merger). Uploading clinical records to a self-hosted yourPHR instance would need that consent to be clear in the companion.

On [5 March 2025](https://support.google.com/googleplay/android-developer/answer/15931464) Play announced extra Health Connect rules for health records: tighter eligibility, a new Play Console section for justifying each health-record type, and stricter limits on sharing, use, and consent. The Medical Records API overview still says that policy "is still being developed." Both statements were visible on 4 December 2026. A companion should plan for the March 2025 justification rules, and should expect review to be stricter than for fitness types alone.

__Unverified:__ whether Play would approve a small, self-hosted PHR sync utility for medical-record read permissions, and what extra evidence would be asked for.

## Pixel availability

Jim's phone is a Pixel 11 Pro. Official [Pixel hardware specs](https://support.google.com/pixelphone/answer/7158570) list the Pixel 11 Pro in the 2026 Pixel 11 family and say those phones launched with __Android 17__. Health Connect is a system component on Android 14 and higher, so the phone has Health Connect.

Medical Records is a separate, runtime-gated feature (`FEATURE_PERSONAL_HEALTH_RECORD`). I found no official Google device list that says the feature is, or is not, enabled on Pixel 11 Pro. A companion must check that flag on the device. Compiling the Jetpack client that contains these APIs requires the Android 16 SDK; Android 17 is newer than that compile requirement.

## Apple Health Records, for comparison

[Apple Health Records](https://support.apple.com/guide/healthregister/health-records-directory-listing-faq-apd261e67474/web) lets a person download clinical records from participating healthcare organisations in the Health app on iPhone or iPad. Apple describes the download as going over an encrypted connection __directly from the organisation to the Health app__. The data does not traverse Apple's network. It is then stored, encrypted, in the on-device HealthKit database, and "the system then updates the records in the background on a regular basis" ([Accessing Health Records](https://developer.apple.com/documentation/healthkit/accessing-health-records)).

That provider connection is Apple's, not a third-party app's. Organisations in Canada, the United Kingdom, or the United States register through Apple Business Register, expose a patient-facing FHIR API, and use OAuth 2.0 (usually the patient-portal login). [Prerequisites](https://support.apple.com/guide/healthregister/prerequisites-apd380e106a1/web) say Health Records supports FHIR __R4 (v4.0.1)__ and __DSTU2__, and list supported EHR systems (in the US, for R4, these include Epic, Cerner, athenahealth, eClinicalWorks, NextGen, Veradigm, and others). Apple recommends US Core Implementation Guide v3.1.1 for new R4 registrations.

Third-party apps may __read__ those records from HealthKit, not write them. Clinical record types are read-only; an app cannot create `HKClinicalRecord` objects. The app must enable the Clinical Health Records capability, provide a Health Records Usage string, request each [`HKClinicalTypeIdentifier`](https://developer.apple.com/documentation/healthkit/hkclinicaltypeidentifier) it needs, and have a working privacy-policy URL. HealthKit shows clinical types on a separate permission sheet. Each `HKClinicalRecord` exposes `fhirResource.data` as JSON.

Documented clinical type identifiers include allergy, condition, immunization, lab result, medication, procedure, vital sign, clinical note, and insurance coverage. Medication queries can return several FHIR medication resource types. Observations are split into lab-result and vital-sign clinical types.

[#251](https://github.com/jwilleke/yourphr/issues/251) already treats Apple's supported-institution list as a possible prioritisation aid for yourPHR's own SMART-on-FHIR catalog, not as a way to skip app registration. This note does not reopen that spike. Android does not appear to publish an equivalent public institution directory for Health Connect Medical Records.

## Comparison

| | Health Connect Medical Records | Apple Health Records (HealthKit clinical records) |
|---|---|---|
| What it is | On-device FHIR store that apps can write to and, with permission, read from | On-device FHIR store filled by the Health app from participating institutions |
| Who connects to the hospital | Health Connect does not. A writer app must already have the data. Google Health can connect to US providers for its own app; official docs do not confirm that this also fills Health Connect | Apple Health app does, directly from the organisation |
| Who can write | Any app with `WRITE_MEDICAL_DATA` and user permission | Third-party apps cannot write clinical records |
| Who can read other apps' records | Yes, with the matching medical read permission, in the foreground; background reads of other apps' records also need `READ_HEALTH_DATA_IN_BACKGROUND` | Yes, with per-type HealthKit clinical read permission |
| API status (4 Dec 2026) | Still `@ExperimentalPersonalHealthRecordApi` in Jetpack 1.1.0 / 1.2.0-alpha06 | Shipping HealthKit API (clinical records since iOS 12) |
| FHIR versions | R4 4.0.1 and R4B 4.3.0 | R4 4.0.1 and DSTU2 |
| Clinical types | Allergies, conditions, labs, medications, personal and practitioner details, pregnancy, procedures, social history, vaccines, visits, vital signs | Allergies, conditions, immunizations, labs, medications, procedures, vital signs, clinical notes, insurance coverage |
| Incremental sync | Changelog APIs not yet available | Health app refreshes in the background; apps query HealthKit |
| Background | Other apps' medical data: need background-read permission. Write of own data may run in the background | Health app updates records in the background; apps follow ordinary HealthKit background rules |
| Store policy | Play Health apps declaration, plus March 2025 health-records justifications; overview still says policy is being developed | App Store Health and Health Research rules, Clinical Health Records capability, usage string, privacy-policy URL |
| Geography of provider fetch | Google Health's own provider sync is documented for US providers; Health Connect storage is a device API | US, Canada, and United Kingdom institutions that register with Apple |

## What this means for yourPHR and the Android companion

Existing docs already treat iPhone (HealthKit) and Android (Health Connect) as matching __phone companions for wearable and vital data__, living in separate repositories under MIT or Apache-2.0. That is the contract in [connected-devices.md](../devices/connected-devices.md), the decisions in the [30 September 2026 review](2026-09-30-yourphr-314-device-review.md), and the scope of [#996](https://github.com/jwilleke/yourphr/issues/996). Those documents do not claim that Health Connect is a source of provider clinical records. This note fills that gap. It does not change the connected-devices upload contract.

If a later companion slice reads Medical Records, it would need:

- Jetpack Health Connect 1.1.0 or later, compiled against the Android 16 SDK, with an opt-in to `@ExperimentalPersonalHealthRecordApi` until Google removes that annotation.
- A runtime check for `FEATURE_PERSONAL_HEALTH_RECORD`, and a clear "not available on this device" state.
- Per-type medical read permissions, requested only for types the person chooses, declared in the manifest and in the Play Console with a health-records justification and a matching privacy policy.
- Foreground Sync now as the first medical-read path. Background sync of records written by Google Health or a provider app would also need `READ_HEALTH_DATA_IN_BACKGROUND`.
- Paged reads by Medical Resource Type, because there is no changelog API. Preserve source package name, `MedicalDataSource` identity, FHIR resource type and id, and FHIR version.
- Honest empty-store handling: if no writer has put records in Health Connect, the companion will see nothing, even when the person has records in Google Health or a patient portal.
- A design decision before upload: these are already FHIR clinical resources, not high-frequency wearable samples. They should not be forced through the PGHD daily-rollup path used for steps and heart rate in [#314](https://github.com/jwilleke/yourphr/issues/314). Whether they are tagged as provider records, as device-mediated copies, or refused until a dedicated intake exists should be decided explicitly. This note does not decide that.
- No promise that Android Medical Records replaces SMART on FHIR, a provider export, or Apple Health Records.

## What is unverified

- Whether Google Health writes the clinical records it fetches from US providers into on-device Health Connect, or only stores them in the Google Health app and on Google Health's servers.
- Whether any named US hospital portal, EHR patient app, or payer app writes Medical Records into Health Connect today.
- The accuracy of b.well's "100% of US patient coverage" wording, as quoted by Google.
- Whether `FEATURE_PERSONAL_HEALTH_RECORD` is actually enabled on a given Pixel 11 Pro right now (it must be checked on the device).
- Whether the 30-day Health Connect history limit and `PERMISSION_READ_HEALTH_DATA_HISTORY` apply to `MedicalResource` reads.
- Whether Play would currently approve medical-record read permissions for a yourPHR companion.

## Sources

- [Medical Records](https://developer.android.com/health-and-fitness/health-connect/medical-records), [data format](https://developer.android.com/health-and-fitness/health-connect/medical-records/data-format), [write medical data](https://developer.android.com/health-and-fitness/health-connect/medical-records/write-data), [read medical data](https://developer.android.com/health-and-fitness/health-connect/medical-records/read-data)
- [`HealthConnectClient`](https://developer.android.com/reference/androidx/health/connect/client/HealthConnectClient), [`ExperimentalPersonalHealthRecordApi`](https://developer.android.com/reference/androidx/health/connect/client/feature/ExperimentalPersonalHealthRecordApi), [Health Connect releases](https://developer.android.com/jetpack/androidx/releases/health-connect)
- [Check for feature availability](https://developer.android.com/health-and-fitness/health-connect/features/availability), [Check Health Connect availability](https://developer.android.com/health-and-fitness/health-connect/availability), [Read raw data](https://developer.android.com/health-and-fitness/health-connect/read-data), [Publish your health app](https://developer.android.com/health-and-fitness/health-connect/publish)
- [Permissions and APIs that Access Sensitive Information](https://support.google.com/googleplay/android-developer/answer/16558241) (Health Connect section), [Policy announcement: 5 March 2025](https://support.google.com/googleplay/android-developer/answer/15931464)
- [Sync your medical records with the Google Health app](https://support.google.com/googlehealth/answer/16998660), [How do I use Health Connect with the Google Health app?](https://support.google.com/googlehealth/answer/14506680)
- [6 Google Health AI updates from The Check Up event 2025](https://blog.google/innovation-and-ai/technology/health/the-check-up-health-ai-updates-2025/), [Health Connect Jetpack SDK is now in beta](https://android-developers.googleblog.com/2025/03/health-connect-jetpack-sdk-now-in-beta.html)
- [Pixel phone hardware tech specs](https://support.google.com/pixelphone/answer/7158570)
- [Accessing Health Records](https://developer.apple.com/documentation/healthkit/accessing-health-records), [`HKClinicalTypeIdentifier`](https://developer.apple.com/documentation/healthkit/hkclinicaltypeidentifier), [Prerequisites for Health Records](https://support.apple.com/guide/healthregister/prerequisites-apd380e106a1/web), [Health Records Directory Listing FAQ](https://support.apple.com/guide/healthregister/health-records-directory-listing-faq-apd261e67474/web)
- Third-party, not a primary source: [23andMe, Connecting Your Health Records using Google Health for Android](https://support.23andme.org/hc/en-us/articles/43713786654231-Connecting-Your-Health-Records-to-your-23andMe-Profile-using-Google-Health-for-Android)
