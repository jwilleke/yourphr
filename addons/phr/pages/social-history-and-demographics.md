---
title: Social History and Demographics Codes
uuid: 5c896af3-921e-4762-93ee-75cab8787fd2
slug: social-history-and-demographics
system-category: addon
comments: false
footnotes: false
addon: phr
author: phr
---
# Social History and Demographics Codes

In clinical health records and HL7/FHIR value sets, __SNOMED CT__ uses specific __Finding__ concepts under social history and demographics to capture these statuses. Below are commonly used SNOMED CT codes for each area.

---

### 1. Tobacco & Smoking Use

- __Current daily smoker:__ `449868002` — *Smokes tobacco daily (finding)*
- __Current occasional / light smoker:__ `428041000124106` — *Occasional tobacco smoker (finding)*
- __General current smoker:__ `77176002` — *Smoker (finding)*
- __Former smoker:__ `8517006` — *Former smoker (finding)* / *Ex-smoker (finding)*
- __Never smoked:__ `266919005` — *Never smoked tobacco (finding)*
- __Smoking status / consumption unknown:__ `266927001` — *Tobacco smoking consumption unknown (finding)*
- __Other / non-cigarette tobacco (examples):__ `110483000` (*Tobacco user*), `81703003` (*Chews tobacco*), `59978006` (*Cigar smoker*), `82302008` (*Pipe smoker*)

---

### 2. Alcohol Use

- __Current non-drinker:__ `105542008` — *Current non-drinker of alcohol (finding)*
- __Lifetime non-drinker:__ `783261004` — *Lifetime non-drinker of alcohol (finding)*
- __Former / ex-drinker:__ `82581004` — *Ex-drinker (finding)* (or `160579004` — *Stopped drinking alcohol*)
- __Occasional / social drinker:__ `228276006` (*Occasional drinker*) / `28127009` (*Social drinker*)
- __Light / moderate / heavy drinker (examples):__ `228277002` (*Light drinker*), `43783005` (*Moderate drinker*), `86933000` (*Heavy drinker*)
- __Higher-risk / unhealthy drinking patterns (examples):__ `228315001` (*Binge drinker*), `10939881000119105` (*Unhealthy alcohol drinking behavior*)

---

### 3. Marital Status

- __Married:__ `87915002` — *Married (finding)*
- __Never married:__ `125725006` — *Single, never married (finding)*
- __Divorced:__ `20295000` — *Divorced (finding)* (note: some regional/FHIR mappings also reference legacy or local equivalents depending on the implementation guide)
- __Widowed:__ `33553000` — *Widowed (finding)*

---

### Practical Caveat for Health Records

Different EHRs, countries, and FHIR implementation guides (such as US Core, IPS, or registry specifications) select from slightly different SNOMED CT subsets, and some systems pair SNOMED CT answers with __LOINC__ question codes (for example, smoking status or marital status survey questions).
