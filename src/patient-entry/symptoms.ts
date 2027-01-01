/**
 * Symptoms and lifestyle facts the PATIENT reports, as Observations (yourphr#1268).
 *
 * A symptom is in the `survey` category; a lifestyle fact such as smoking or alcohol is in
 * `social-history`. subject and performer are the person. What the person wrote is kept as written;
 * no coding, unit or date is inferred.
 */
import type { Observation, Quantity, Resource } from '@medplum/fhirtypes';
import { LAB_ENTRY_TAG } from './lab.js';
import { type BuiltRecord, type PatientEntryContext, type PatientEntryRequest, PatientEntryError, isFhirDate, stamp } from './shared.js';

export type SymptomEntryKind = 'symptom' | 'lifestyle';

export const SYMPTOM_MISSING_DATE = 'This record has no date. Enter the date of this symptom or lifestyle fact.';

const ENTRY_SYSTEM = LAB_ENTRY_TAG.system;

/** The kind of a stored symptom or lifestyle entry, so a correction keeps the kind the person entered. */
export function symptomEntryKind(resource: Resource | { meta?: Resource['meta'] }): SymptomEntryKind | undefined {
  for (const t of resource.meta?.tag ?? []) {
    if (t.system === ENTRY_SYSTEM && (t.code === 'symptom' || t.code === 'lifestyle')) return t.code;
  }
  return undefined;
}

export function isSymptomEntryTag(t: { system?: string; code?: string }): boolean {
  return t.system === ENTRY_SYSTEM && (t.code === 'symptom' || t.code === 'lifestyle');
}

const KINDS = new Map<string, SymptomEntryKind>([
  ['symptom', 'symptom'],
  ['symptoms', 'symptom'],
  ['lifestyle', 'lifestyle'],
]);

export function requestedSymptomKind(kind: string | undefined): SymptomEntryKind | undefined {
  return KINDS.get((kind ?? '').trim().toLowerCase());
}

const SPECS = {
  symptom: { category: 'survey', categoryDisplay: 'Survey', display: 'Symptom', words: 'symptom' },
  lifestyle: { category: 'social-history', categoryDisplay: 'Social History', display: 'Lifestyle fact', words: 'lifestyle fact' },
} as const;

function text(value: unknown, message: string): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new PatientEntryError(message);
  return value.trim();
}

export function buildPatientSymptom(req: PatientEntryRequest, _now = new Date(), context: PatientEntryContext = { subject: '' }): BuiltRecord {
  const kind = requestedSymptomKind(req.kind) ?? 'symptom';
  const spec = SPECS[kind];
  const name = text(req.name ?? req.vital, 'Enter the ' + spec.words + ' as text.');
  if (name === '') throw new PatientEntryError('Enter the ' + spec.words + ' to save this record.');

  const value: unknown = req.value;
  if (value !== undefined && value !== null && (typeof value !== 'number' || !Number.isFinite(value))) {
    throw new PatientEntryError('Enter a numeric value as a number, or describe the ' + spec.words + ' in words.');
  }
  const words = text(req.value_text, 'Describe the ' + spec.words + ' as text.');
  if (typeof value === 'number' && words !== '') {
    throw new PatientEntryError('Enter one value for the ' + spec.words + ', either as a number or in words.');
  }
  const unit = text(req.unit, 'Enter the unit as text.');
  const date = text(req.effective_date_time, 'Enter the date as text.');

  const review: string[] = [
    '"' + name + '" is stored exactly as you wrote it — nothing has matched it to a known ' + spec.words + ' yet',
  ];
  const observation: Observation = {
    resourceType: 'Observation',
    status: 'final',
    category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: spec.category, display: spec.categoryDisplay }] }],
    code: { text: name },
  };
  if (context.subject !== '') {
    observation.subject = { reference: context.subject };
    observation.performer = [{ reference: context.subject }];
  }
  if ((context.device ?? '') !== '') observation.device = { reference: context.device as string };

  let title = name;
  if (typeof value === 'number') {
    const result: Quantity = { value };
    if (unit !== '') result.unit = unit;
    observation.valueQuantity = result;
    title = name + ' ' + String(value) + (unit !== '' ? ' ' + unit : '');
  } else {
    if (words !== '') {
      observation.valueString = words;
      title = name + ' ' + words;
    }
    if (unit !== '') {
      // Keep what the person said even when it does not fit the value they gave.
      review.push('Enter which value the unit "' + unit + '" belongs to.');
      observation.note = [...(observation.note ?? []), { text: 'Unit entered: ' + unit }];
    }
  }

  if (date === '') {
    review.push(SYMPTOM_MISSING_DATE);
  } else if (isFhirDate(date)) {
    observation.effectiveDateTime = date;
  } else {
    review.push('the date "' + date + '" could not be read, so this record has no date yet');
  }

  stamp(observation, review);
  observation.meta = {
    ...observation.meta,
    tag: [...(observation.meta?.tag ?? []), { system: ENTRY_SYSTEM, code: kind, display: spec.display }],
  };
  return { resource: observation, sortTitle: title, review };
}
