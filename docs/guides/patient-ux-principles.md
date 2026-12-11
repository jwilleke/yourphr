---
name: Patient-facing UX principles
description: The guiding UX and product principles for yourPHR's patient-facing views — clarity, context and control over clinical chart dumps, the hard guardrail that facts are never embellished or diminished and raw FHIR stays as provided, the four pillars, who and what the views are designed for (the user's actual condition, older adults, English now with translation later, and Health beyond sickness), and further guidance on honest interoperability, medication clarity, visible privacy and caregiver sharing, non-punitive wellness, errors and hard news, and patient-facing AI boundaries
dateModified: 2026-12-11
category: guides
---

# Patient-facing UX principles

A guiding UX and product principle for every patient-facing view in yourPHR: the dashboard, the category pages, timelines, detail views and exports. It says what a patient should get from their records, and the one line no view may cross. It is the product side of the engineering rules in the [FHIR records developer guide](fhir-records-developer-guide.md) (raw FHIR stored as received, no guessing, meaning first).

It builds on the earlier north star, [Patient-legible display](../your-phr-dashboard/patient-legible-display.md) ([#262 [EPIC] Patient-legible display — health info a normal person can actually use](https://github.com/jwilleke/yourphr/issues/262)), and is the guiding document for [#1160 [EPIC] Patient-friendly PHR dashboard — what's active now, what changed, trends, and one story across sources](https://github.com/jwilleke/yourphr/issues/1160).

## The principle

Jim, 2026-12-11: "Most patients don't want a clinical chart dump or 1,900 raw rows of lab codes — they want clarity, context, and control without having to translate medical jargon or guess what matters."

A dashboard built around record counts and raw recent logs tells the patient what exists in the database. Most patients want the next layer on top of that: what is active now, what changed, whether something is trending, and what needs attention next.

Jim's direction for how to get there: "We can carefully translate to make data patient friendly; we MUST NEVER embellish or diminish the facts. And RAW Data MUST remain as provided."

## The hard guardrail (non-negotiable)

- __Translate carefully, and never embellish or diminish the clinical facts.__ No softening that becomes inaccurate, no meaning invented from vendor side fields, no alarmist exaggeration of a minor variation.
- __Raw provider FHIR data stays intact and accessible as provided.__ It is the source of truth. Every patient-friendly layer sits on top of it; nothing rewrites, hides or replaces it, and the patient can always open the raw record.
- __Derive only from what the record states.__ When the record is silent, say so or show `-`; never fill the gap with an assumption. A plain-language explanation (for example a glossary entry) explains a term; it does not add a clinical conclusion the record does not contain.
- __No fabricated medical advice.__ "What changed?" and "What should I follow up on?" are answered from recorded facts, and point the patient to their clinician rather than telling them what to do.

## The four pillars

### 1. Plain-language meaning over clinical codes

- Plain-language labels and explanations sit __alongside__ the original record and its clinical codes, never in place of them.
- Use established consumer sources for explanations, such as the MedlinePlus links already offered on Current Medications and Medical Concerns.
- Answer "What changed?" and "What should I follow up on?" from what the records state.

### 2. Visual context and trends instead of isolated numbers

- Show where a result sits against its __reference range__ as the record gives it, and against a personal goal range only if the patient set one.
- Show __trajectory over time__: whether blood pressure, A1C, cholesterol or weight is moving up, down or staying steady across visits, rather than one static snapshot. Gaps in time are shown as gaps.
- Use __calm, calibrated signaling__ that separates genuine attention items (for example a result the source itself flags) from minor variations, without turning every slightly-off number into an alarm.

### 3. One unified story across sources

- One consolidated timeline of visits, labs, medications and notes across clinics, labs and portals, instead of separate silos.
- Visits linked to the procedures, notes, documents and parent/child encounters that belong to them ([#1159 [FEATURE] Show related procedures, notes, documents, and parent/child encounters as links on Encounter / Resource Detail view](https://github.com/jwilleke/yourphr/issues/1159)).
- Smart filtering and search by category, date or provider, and search for a specific test or symptom.

### 4. Practical daily tasks and "what's active now"

- Current state at a glance: active medications (and what they are for, when the record says), current allergies, and recent updates or changes.
- Easy sharing and export: a clean summary for a family member or a new specialist, and control over who can view what.

## Who and what the views are designed for

Jim added these four principles on 2026-12-11. They apply to every patient-facing view, together with the four pillars, and never override the hard guardrail.

### Design for the user's actual condition

- Adapt views and attention cues to the user's real health state, as their records state it.
- Design for people who may be tired, anxious, unwell, or managing a chronic condition: low cognitive load, short pages, and clear priorities, so the most important thing is the easiest to find.
- Keep calm, calibrated signaling here too: adapting to someone's condition never means exaggerating or softening what the records say.

### Older adults are a core audience, not an afterthought

- Legible typography and strong contrast.
- Generous tap and click targets.
- Clear labels instead of mystery icons.
- Predictable layouts that work the same way from page to page.
- Caregiver and family support, since a household often has someone helping an older adult with their records.

### Plan for language translation, English for now

- Ship English only for now.
- Keep copy plain, and keep UI strings structured cleanly: avoid idioms, hardcoded string concatenation, and layout assumptions that break when text gets longer (as translated text often does).
- The goal is to add localization later without a rewrite.

### Medical care focuses on "Health": fitness, wellness, monitoring, and behavior change

- Do not treat a PHR as only a reactive record of sickness and visits.
- Connect clinical records with ongoing fitness, wellness, self-monitoring (for example home vitals and wearables), and behavior-change progress.
- The same guardrail applies: wellness and monitoring data is shown as recorded, with its source, and is never turned into advice the data does not support.

## Further guidance for trustworthy patient views

These six areas come from [The Healthcare UI/UX Design Guide](https://www.theskinsfactory.com/definitive-healthcare-ui-ux-design-guide) (Jeff Schader, The Skins Factory), adapted to yourPHR: a household's private, self-hosted records, not a provider's portal or a clinician's chart. They apply together with the pillars and the design principles above, and never override the hard guardrail.

### Honest interoperability and reconciliation

- When providers disagree (for example two different medication lists, allergies or problem lists), show the conflicting records side by side with clear provenance (which source, which date), instead of silently letting one override the other. The patient, or their clinician, decides; yourPHR does not pick a winner quietly.
- Show how complete and current imported data is: the source, when it was last refreshed, whether a transfer looks partial, likely duplicates, and any uncertainty about whether records were matched to the right person.
- Treat imaging, PDFs and documents as part of the record, not attachments: let the patient view them in place on the timeline, with the original file kept accessible alongside any details extracted from it.
- Reconciling never rewrites the raw records. A reconciled view is a layer on top, and each underlying record stays as provided.

### Medication and regimen clarity

- Keep __strength__ (for example 10 mg per tablet) and __dose__ (for example 2 tablets) separate, and keep units explicit and consistent.
- Pair clinical shorthand (such as BID or PRN) with a plain-language frequency, alongside the original wording.
- Make look-alike and sound-alike drug names easy to tell apart, so one medicine is not mistaken for another.
- Organize around the patient's regimen: what is taken today, what each medicine is for when the record says, and what changed recently (started, stopped, or dose changed).

### Visible privacy and caregiver sharing

- Design for who else might see the screen. Allow sensitive values to be masked, and keep sensitive specifics out of notifications and previews by default, since records may be opened in shared or public spaces.
- Show privacy by behavior: a live view of what data exists, who can see it, and what is currently shared.
- Sharing is granular and plain-language, shows how long it lasts, can be managed from one place, and can be revoked in one step.
- Caregivers and proxies get their own roles and access, never a shared password. This supports the caregiver and family help that older adults often rely on, within a household.

### Non-punitive wellness and remote monitoring

- Avoid punitive streaks or guilt after a break. Welcome the person back after a lapse, including during difficult weeks of illness or recovery.
- Track progress in several dimensions of well-being rather than reducing it to a single score, and never reward harmful restriction or overwork.
- Avoid false decimal precision on estimates: show honest ranges and trends, at the precision the data supports.
- Keep wellness insights visibly distinct from clinical records and diagnoses, so a wellness trend is never read as a medical finding.
- For home and remote monitoring, show device connectivity, data freshness, thresholds as recorded or set, and gaps in the data.

### Errors, hard news, and rereading

- Never lose what the user entered when an error happens; preserve their work and offer a clear way to recover.
- Error copy is plain and blame-free: it explains what happened and what to do next, without sounding accusatory or implying suspicion.
- Important or serious findings stay persistent, are layered (plain summary first, details on request), and are easy to reread, print and share, because people often come back to hard news under stress.
- Serious findings keep the privacy care above, and point to the patient's care team rather than adding advice the record does not contain.

### Patient-facing AI boundaries

- yourPHR has no patient-facing AI today. If it is ever added, it gets the tightest boundaries of any feature, because an anxious non-expert may take fluent prose as medical certainty.
- Any AI output states its uncertainty clearly, shows which records it is based on, and offers a clear path to the patient's clinician.
- The hard guardrail applies in full: AI output never embellishes or diminishes the clinical facts, never replaces the raw records, and never presents itself as a diagnosis.

## Household scale

yourPHR is aimed at a family group on its own self-hosted instance, a few people and their records, not at large multi-user scale. Design views, limits and sharing for a household.

## What exists today (`main`, 2026-12-11)

Building blocks that already follow this principle:

- __Reconciled Current Medications__ (`/medications`, `GET /secure/medications/reconciled`): one de-duplicated row per drug, with dose, purpose when recorded, and a MedlinePlus consumer-info link.
- __Reconciled Medical Concerns__ (`/medical-concerns`): health problems separated from social and administrative entries, with plain states.
- __Classified Allergies__ (`/allergies`, `GET /secure/allergies/classified`): one entry per substance, with "no known allergy" negations kept apart.
- __MedlinePlus glossary__: consumer-info links on Current Medications and Medical Concerns, backed by `MedlinePlusGlossaryProvider`.
- __Medical history timeline__ (`/medical-history`): encounters grouped by Date, Condition, Provider, Place or Type.
- __Observation cards__: show the value with the recorded `Interpretation` and `Reference` range when the record carries them; lab report cards can chart a group of observations.
- __Health__ (`/health`, off by default via `yourphr.health.enabled`): charts wearable and device metrics and offers "Prepare visit summary". It is the start of the "Health" focus above, tracked in [#314 [EPIC] Wearable and mobile health integration — vitals, activity & PGHD](https://github.com/jwilleke/yourphr/issues/314).
- __Raw record__: the Resource Detail page (`/explore/:source_id/resource/...`) shows the raw resource as provided.

Gaps against this principle:

- The dashboard (`/dashboard`) leads with a "Browse Your Records" grid of category tiles, each showing a count, plus a "Recent activity" list of the latest additions. It says what exists, not what is active now, what changed, or how things are trending.
- There is no "what changed" view.
- Trends across all sources and years are not built yet ([#940 [FEATURE] Trends across all sources and years: one chart per lab or vital](https://github.com/jwilleke/yourphr/issues/940)).
- Health data and clinical records are not yet brought together into one view of fitness, wellness, monitoring and behavior change.
- The app ships in English only (`<html lang="en">`), and there is no localization layer yet.
- Encounters do not link to their related procedures, notes, documents or parent/child encounters ([#1159 [FEATURE] Show related procedures, notes, documents, and parent/child encounters as links on Encounter / Resource Detail view](https://github.com/jwilleke/yourphr/issues/1159)).

## Checklist for a patient-facing view

- [ ] It leads with meaning (what it is, what is active, what changed, how it is trending), not with record counts or resource types.
- [ ] Every statement is traceable to the record it came from, and nothing is embellished, softened or invented.
- [ ] The raw provider FHIR is one step away and unchanged.
- [ ] Codes are translated alongside the original, and an unstated fact is shown as unknown, not assumed.
- [ ] Results carry their recorded reference range and interpretation when the record has them.
- [ ] Signaling is calm and matches what the source recorded.
- [ ] It keeps cognitive load low and priorities clear, for someone who may be tired, anxious, unwell, or managing a chronic condition.
- [ ] It is readable and usable by older adults: legible type, strong contrast, generous targets, clear labels instead of mystery icons, and a predictable layout.
- [ ] Its copy is plain English with no idioms, its UI strings are not built by hardcoded concatenation, and its layout tolerates longer text, so translation can be added later.
- [ ] Where it fits, it connects clinical records with fitness, wellness, self-monitoring and behavior-change progress, rather than only sickness and visits.
- [ ] Conflicting records from different sources are shown with their provenance, not silently overridden, and source freshness, completeness, duplicates, transfer gaps and matching uncertainty are visible where they matter.
- [ ] Imaging, PDFs and documents can be viewed in place, with the original file kept alongside any extracted details.
- [ ] Medications keep strength and dose separate, units explicit, shorthand paired with plain frequency, and look-alike names distinguishable, organized around today's regimen and recent changes.
- [ ] Sensitive values can be masked, notifications and previews stay discreet, sharing is granular, time-visible and revocable in one step, caregivers use their own roles rather than shared passwords, and the patient can see what is shared and with whom.
- [ ] Wellness and monitoring features avoid punitive streaks, welcome comebacks, show plural progress, avoid false precision, stay visibly distinct from clinical records, and show device connectivity, freshness and data gaps.
- [ ] Errors preserve what the user entered and use blame-free copy, and important findings stay persistent, layered, printable and shareable for rereading.
- [ ] Any patient-facing AI states its uncertainty, cites the records it uses, escalates to the clinician, and never presents itself as a diagnosis.

## Reference

- [The Skins Factory — definitive healthcare UI/UX design guide](https://www.theskinsfactory.com/definitive-healthcare-ui-ux-design-guide): patient-facing data should lead with trajectory wherever possible; softening that becomes inaccurate can destroy trust. Also the source for "Further guidance for trustworthy patient views": conflicting records shown with provenance rather than silently resolved (Section 06), dosing and regimen clarity (Section 09), over-the-shoulder privacy and granular, revocable caregiver sharing (Section 03), non-punitive wellness and honest monitoring (Section 12), preserving work and rereading hard news (Section 13), and tight boundaries for patient-facing AI (Section 15).
- [Patient-legible display — the north star](../your-phr-dashboard/patient-legible-display.md)
- [The YourPHR dashboard](../your-phr-dashboard/README.md)
