/**
 * phr's wearable intake (yourphr#994): one path for a wearable file read by the
 * import engine and for a direct upload, which never goes through the upload UI.
 * Normalizes with the same code as yourPHR's HealthManager. Pure apart from the
 * owner-bound handle PhrManager gives it.
 */
import type { Observation } from '@medplum/fhirtypes';
import { createHash } from 'node:crypto';
import {
  HEALTH_SAMPLE_MAX_BATCH, buildSample, identifierOf, isBareTombstone, mergeBloodPressure,
  type HealthSampleInput
} from '../importers/wearable/samples.js';
import type { HealthSampleRow } from '../importers/wearable/types.js';
import {
  dailyObservation, isHighFrequency, retracted, sleepObservations, spotObservation
} from '../importers/wearable/rollup.js';
import { toObservation } from '../importers/wearable/observation.js';
import { offsetMinutes } from '../importers/wearable/time.js';
import { RECORD_ORIGIN } from './notes.js';
import { StoreError, type OwnerHandle } from './PhrRecordStore.js';

export const PHR_WEARABLE_KIND = 'phr.wearable-samples';
export const WEARABLE_SOURCE = 'wearables';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const hash = (parts: string[]): string => createHash('sha256').update(JSON.stringify(parts), 'utf8').digest('hex').slice(0, 32);

export type PreparedWearable =
  | { deletion: true; system: string; value: string }
  | { deletion: false; row: HealthSampleRow };

export interface WearableBatch {
  entries: PreparedWearable[];
  received: number;
  errors: { index: number; reason: string }[];
}

/** A normalization error without the values the sender wrote: they may be health data. */
function safeReason(err: unknown): string {
  const message = err instanceof Error ? err.message : '';
  const known = [
    /^(identifier or uuid|uuid|type|start|end|effectiveDateTime|effectivePeriod\.start|effectivePeriod\.end) is required$/,
    /^(start|end|effectiveDateTime|effectivePeriod\.start|effectivePeriod\.end) must be RFC 3339 with an explicit offset$/,
    /^(identifier|uuid|source_name|source_bundle_id|device_name|value|metadata) is longer than \d+ characters$/,
    /^end is before start$/,
    /^metadata is not serializable$/,
    /^[a-z0-9_]+ requires (a numeric value|component values)$/
  ];
  if (known.some((p) => p.test(message))) return message;
  if (message.includes(' expects unit ')) return 'the unit is not accepted for this reading';
  if (message.includes(' is outside ')) return 'the value is outside the accepted range';
  if (message.includes(' does not accept value ')) return 'the value is not accepted for this reading';
  return 'the reading is not valid';
}

/** Check a companion upload: { device?, samples: [...] } or a FHIR Bundle of Observations. */
export function prepareWearables(raw: unknown): WearableBatch {
  if (!isObj(raw)) throw new StoreError(400, 'wearable readings must be a JSON object with a samples list');
  let samples: unknown[];
  if (raw.resourceType === 'Bundle') {
    if (!Array.isArray(raw.entry)) throw new StoreError(400, 'wearable readings must be a JSON object with a samples list');
    samples = raw.entry.map((e) => isObj(e) ? e.resource : undefined);
    if (samples.some((s) => !isObj(s) || s.resourceType !== 'Observation')) {
      throw new StoreError(400, 'a wearable Bundle holds only Observations');
    }
  } else if (raw.resourceType === undefined && Array.isArray(raw.samples)) {
    samples = raw.samples;
  } else {
    throw new StoreError(400, 'wearable readings must be a JSON object with a samples list');
  }
  if (samples.length > HEALTH_SAMPLE_MAX_BATCH) {
    throw new StoreError(400, 'too many wearable readings: the maximum is ' + HEALTH_SAMPLE_MAX_BATCH);
  }
  let deviceName = '';
  if (raw.device !== undefined && raw.device !== null) {
    if (!isObj(raw.device)) throw new StoreError(400, 'device must be an object');
    for (const [key, max] of [['device_id', 256], ['name', 200]] as const) {
      const v = raw.device[key];
      if (v !== undefined && (typeof v !== 'string' || v.length > max)) throw new StoreError(400, 'device.' + key + ' is not valid');
    }
    deviceName = typeof raw.device.name === 'string' ? raw.device.name.trim() : '';
  }

  const batch: WearableBatch = { entries: [], received: samples.length, errors: [] };
  samples.forEach((sample, index) => {
    try {
      if (!isObj(sample)) throw new Error('invalid');
      if (sample.resourceType !== undefined && sample.resourceType !== 'Observation') throw new Error('invalid');
      const input = sample as HealthSampleInput;
      if (isBareTombstone(input)) {
        const id = identifierOf(input);
        if (!id.value) throw new Error('identifier or uuid is required');
        batch.entries.push({ deletion: true, system: id.system || 'urn:uuid', value: id.value });
        return;
      }
      const row = buildSample(input);
      row.id = hash([row.identifierSystem || 'urn:uuid', row.externalUuid]).slice(0, 24);
      row.identifierSystem ||= 'urn:uuid';
      row.subject = '';
      row.sourceId = WEARABLE_SOURCE;
      if (!row.deviceName && deviceName) row.deviceName = deviceName;
      if (row.deleted) {
        // A deletion naming a reading keeps the interval the reading was stored with.
        batch.entries.push({ deletion: true, system: row.identifierSystem, value: row.externalUuid });
        return;
      }
      batch.entries.push({ deletion: false, row });
    } catch (err) {
      batch.errors.push({ index, reason: safeReason(err) });
    }
  });
  return batch;
}

/** State a UTC instant in the offset the sender wrote. */
function inOffset(utc: string, offset: string): string {
  if (!offset || offset === 'Z') return utc;
  const ms = Date.parse(utc);
  if (!Number.isFinite(ms)) return utc;
  return new Date(ms + offsetMinutes(offset) * 60_000).toISOString().replace(/\.\d{3}Z$/, '') + offset;
}

function restoreOffsets(obs: Observation, offset: string): Observation {
  if (obs.effectiveDateTime) obs.effectiveDateTime = inOffset(obs.effectiveDateTime, offset);
  if (obs.effectivePeriod) {
    const p = { ...obs.effectivePeriod };
    if (p.start) p.start = inOffset(p.start, offset);
    if (p.end) p.end = inOffset(p.end, offset);
    obs.effectivePeriod = p;
  }
  return obs;
}

const correlated = (r: HealthSampleRow): boolean => r.code === '85354-9' && r.correlationUuid !== '';

/** The id of the Observation derived from one spot or unknown reading, or from a correlated blood pressure. */
function individualId(r: HealthSampleRow): string {
  return 'pghd-' + hash(correlated(r) ? ['blood-pressure', r.correlationUuid] : [r.identifierSystem, r.externalUuid]);
}

function individual(rows: HealthSampleRow[], first: HealthSampleRow): Observation {
  const live = rows.filter((r) => !r.deleted);
  const source = live.length > 0 ? live : [first];
  let row = source[0];
  if (correlated(first)) {
    const merged = mergeBloodPressure(source.map((r) => ({ ...r })));
    row = merged[merged.length - 1] ?? row;
  }
  row = { ...row, deleted: live.length === 0 };
  const obs = spotObservation(row, '') ?? toObservation(row, '');
  const out: Observation = { ...obs, id: individualId(first) };
  if (row.deleted) out.status = 'entered-in-error';
  return restoreOffsets(out, row.tzOffset);
}

export interface WearableWrites {
  resources: Record<string, unknown>[];
  samples: { created: number; updated: number; unchanged: number; skipped: number };
}

const daily = (r: HealthSampleRow): boolean => isHighFrequency(r.metricType) || r.metricType === 'sleep_stage';

/** Save the raw readings and work out the Observations to write, inside PhrManager's transaction. */
export function writeWearables(
  h: OwnerHandle,
  batch: WearableBatch,
  existing: (originalId: string) => Record<string, unknown> | undefined
): WearableWrites {
  const samples = { created: 0, updated: 0, unchanged: 0, skipped: batch.errors.length };
  const days = new Map<string, { metric: string; day: string }>();
  const singles = new Map<string, HealthSampleRow>();

  const touch = (r: HealthSampleRow): void => {
    if (daily(r)) days.set(JSON.stringify([r.metricType, r.localDay]), { metric: r.metricType, day: r.localDay });
    else singles.set(individualId(r), r);
  };

  for (const entry of batch.entries) {
    const system = entry.deletion ? entry.system : entry.row.identifierSystem;
    const value = entry.deletion ? entry.value : entry.row.externalUuid;
    const before = h.wearableSample(system, value);
    let next: HealthSampleRow;
    if (entry.deletion) {
      if (!before) { samples.skipped++; continue; }
      next = { ...before, deleted: true };
    } else {
      next = entry.row;
    }
    if (before && JSON.stringify(before) === JSON.stringify(next)) {
      samples.unchanged++;
    } else {
      h.putWearableSample(next);
      if (before) samples.updated++; else samples.created++;
    }
    // Rebuild even on a repeat: the same content writes nothing new.
    if (before) touch(before);
    touch(next);
  }

  const out: Observation[] = [];
  for (const { metric, day } of days.values()) {
    const all = h.wearableDay(metric, day);
    const live = all.filter((r) => !r.deleted);
    const offset = (live[0] ?? all[0])?.tzOffset ?? 'Z';
    if (metric === 'sleep_stage') {
      const written = sleepObservations(day, live, '');
      const present = new Set(written.map((o) => o.id));
      for (const o of written) out.push(withDevices(restoreOffsets(o, offset), live));
      const codes = new Set(all.map((r) => r.code).filter(Boolean));
      for (const code of codes) {
        const gone = retracted(metric, day, code);
        if (!present.has(gone.id) && existing(gone.id!)) out.push(gone);
      }
    } else if (live.length > 0) {
      const obs = dailyObservation(metric, day, live, '');
      if (obs) out.push(withDevices(restoreOffsets(obs, offset), live));
    } else {
      const gone = retracted(metric, day);
      if (existing(gone.id!)) out.push(gone);
    }
  }
  for (const [id, first] of singles) {
    const current = correlated(first)
      ? h.wearableCorrelation(first.correlationUuid)
      : [h.wearableSample(first.identifierSystem, first.externalUuid)].filter((r): r is HealthSampleRow => r !== undefined);
    // A correction changed this same reading's day or kind: the old individual record is withdrawn below.
    const relevant = current.filter((r) => !daily(r) && individualId(r) === id);
    const live = relevant.filter((r) => !r.deleted);
    if (live.length === 0 && !existing(id)) continue;
    const basis = relevant[0] ?? first;
    const obs = individual(relevant, basis);
    out.push(withDevices(obs, live.length ? live : relevant));
  }

  const resources = out.map((o) => {
    const clean = JSON.parse(JSON.stringify(o)) as Obj;
    clean.meta = { ...(isObj(clean.meta) ? clean.meta : {}), tag: [{ system: RECORD_ORIGIN, code: 'pghd', display: 'Patient-generated health data (PGHD)' }] };
    return clean;
  });
  return { resources, samples };
}

/** Name the devices or sources behind an Observation, as the readings state them. */
function withDevices(obs: Observation, rows: HealthSampleRow[]): Observation {
  const names = [...new Set(rows.map((r) => r.deviceName || r.sourceName).filter(Boolean))].sort();
  if (names.length > 0) return { ...obs, device: { display: names.join(', ') } };
  const { device: _device, ...rest } = obs;
  return rest;
}
