---
name: Patient-facing UX principles
description: The guiding UX and product principles for yourPHR's patient-facing views — clarity, context and control over clinical chart dumps, the hard guardrail that facts are never embellished or diminished and raw FHIR stays as provided, the four pillars, and who and what the views are designed for (the user's actual condition, older adults, English now with translation later, and Health beyond sickness)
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

## Reference

- [The Skins Factory — definitive healthcare UI/UX design guide](https://www.theskinsfactory.com/definitive-healthcare-ui-ux-design-guide): patient-facing data should lead with trajectory wherever possible; softening that becomes inaccurate can destroy trust.
- [Patient-legible display — the north star](../your-phr-dashboard/patient-legible-display.md)
- [The YourPHR dashboard](../your-phr-dashboard/README.md)
