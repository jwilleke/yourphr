/** Wearable sample normalization shared by phr imports and yourPHR's wearable intake. */
import { randomBytes } from 'node:crypto';
import { HK_TYPE_SYSTEM, LOINC, assertInRange, componentOf, lookup, lookupByCode, normalizeUnit, resolveStage, toCanonicalQuantity, type SampleAdapter } from './catalog.js';
import { parseOffsetTimestamp, type Stamped } from './time.js';
import { serializeComponents, type ObservationComponentValue } from './observation.js';
import type { HealthSampleRow } from './types.js';

export const HEALTH_SAMPLE_MAX_BATCH = 5000;

export const HEALTH_SAMPLE_MAX_REPORTED_ERRORS = 50;

export interface HealthSampleInput {
  resourceType?: unknown;
  uuid?: unknown;
  type?: unknown;
  start?: unknown;
  end?: unknown;
  value?: unknown;
  unit?: unknown;
  value_text?: unknown;
  source_name?: unknown;
  source_bundle_id?: unknown;
  device_name?: unknown;
  correlation_uuid?: unknown;
  metadata?: unknown;
  identifier?: unknown;
  status?: unknown;
  category?: unknown;
  code?: unknown;
  effectiveDateTime?: unknown;
  effectivePeriod?: unknown;
  valueQuantity?: unknown;
  valueCodeableConcept?: unknown;
  component?: unknown;
  device?: unknown;
  meta?: unknown;
}

export function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function parseTime(value: unknown, field: string): Stamped {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${field} is required`);
  return parseOffsetTimestamp(value, field);
}

export const MAX_TEXT = 200;

export function cap(value: string, field: string, max = MAX_TEXT): string {
  if (value.length > max) throw new Error(`${field} is longer than ${max} characters`);
  return value;
}

export function emptyRow(): HealthSampleRow {
  return {
    id: randomBytes(12).toString('hex'),
    userId: '',
    externalUuid: '',
    identifierSystem: '',
    adapter: '',
    vendorType: '',
    metricType: '',
    codeSystem: '',
    code: '',
    category: '',
    subject: '',
    startTime: '',
    endTime: '',
    tzOffset: '',
    localDay: '',
    valueNum: null,
    unit: '',
    originalUnit: '',
    valueText: '',
    valueSystem: '',
    components: '',
    correlationUuid: '',
    sourceName: '',
    sourceBundleId: '',
    deviceName: '',
    sourceId: '',
    metadata: '',
    deleted: false,
  };
}

export function applyMetricQuantity(row: HealthSampleRow, metric: ReturnType<typeof lookup>, value: number, unitRaw: string, fromHealthKit: boolean): void {
  if (!metric) return;
  row.metricType = metric.metricType;
  row.code = metric.code;
  row.codeSystem = LOINC;
  row.category = metric.category;
  const canonical = toCanonicalQuantity(metric, value, unitRaw, fromHealthKit);
  if (canonical === undefined) {
    throw new Error(`${metric.metricType} expects unit "${metric.canonicalUnit}", got "${unitRaw}"`);
  }
  assertInRange(metric.metricType, canonical.value);
  row.valueNum = canonical.value;
  row.unit = canonical.unit;
  row.originalUnit = canonical.originalUnit;
}

export function codingOf(value: unknown): { system: string; code: string; display?: string } | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const rec = value as Record<string, unknown>;
  const coding = Array.isArray(rec.coding) ? rec.coding[0] : undefined;
  if (!coding || typeof coding !== 'object') {
    const code = asString(rec.code);
    return code ? { system: asString(rec.system), code } : undefined;
  }
  const c = coding as Record<string, unknown>;
  const code = asString(c.code);
  if (!code) return undefined;
  return { system: asString(c.system), code, display: asString(c.display) || undefined };
}

export function identifierOf(input: HealthSampleInput): { system: string; value: string } {
  if (Array.isArray(input.identifier) && input.identifier[0] && typeof input.identifier[0] === 'object') {
    const first = input.identifier[0] as Record<string, unknown>;
    const value = asString(first.value).trim();
    if (value) return { system: asString(first.system) || 'urn:uuid', value };
  }
  return { system: 'urn:uuid', value: asString(input.uuid).trim() };
}

export function effectiveOf(input: HealthSampleInput): { start: Stamped; end: Stamped } {
  const period = input.effectivePeriod && typeof input.effectivePeriod === 'object'
    ? input.effectivePeriod as Record<string, unknown>
    : undefined;
  if (period?.start) {
    const start = parseTime(period.start, 'effectivePeriod.start');
    const end = period.end ? parseTime(period.end, 'effectivePeriod.end') : start;
    return { start, end };
  }
  if (input.effectiveDateTime) {
    const start = parseTime(input.effectiveDateTime, 'effectiveDateTime');
    return { start, end: start };
  }
  const start = parseTime(input.start, 'start');
  if (input.end === undefined || input.end === null || input.end === '') return { start, end: start };
  const end = parseTime(input.end, 'end');
  return { start, end };
}

export function stampRow(row: HealthSampleRow, start: Stamped, end: Stamped): void {
  if (Date.parse(end.utc) < Date.parse(start.utc)) throw new Error('end is before start');
  row.startTime = start.utc;
  row.endTime = end.utc;
  row.tzOffset = start.offset;
  row.localDay = start.localDay;
}

export function adapterOf(input: HealthSampleInput): SampleAdapter {
  if (isObservation(input)) return 'fhir';
  const type = asString(input.type);
  if (type.startsWith('HK')) return 'healthkit';
  if (type.endsWith('Record') || type.includes('STAGE_TYPE')) return 'health-connect';
  return 'manual';
}

export function isObservation(input: HealthSampleInput): boolean {
  return asString(input.resourceType) === 'Observation' || (!!input.code && !input.type);
}

export function isDeletedSample(input: HealthSampleInput): boolean {
  if (asString(input.status) === 'entered-in-error') return true;
  return input.metadata !== undefined && typeof input.metadata === 'object'
    && (input.metadata as Record<string, unknown>).deleted === true;
}

export function isBareTombstone(input: HealthSampleInput): boolean {
  if (!isDeletedSample(input)) return false;
  if (input.effectiveDateTime || input.start) return false;
  const period = input.effectivePeriod;
  if (period && typeof period === 'object' && (period as Record<string, unknown>).start) return false;
  return true;
}

export function buildFromObservation(input: HealthSampleInput): HealthSampleRow {
  const id = identifierOf(input);
  if (id.value === '') throw new Error('identifier or uuid is required');
  const { start, end } = effectiveOf(input);

  const row = emptyRow();
  row.externalUuid = cap(id.value, 'identifier');
  row.identifierSystem = id.system;
  stampRow(row, start, end);
  row.adapter = 'fhir';
  row.deleted = input.status === 'entered-in-error';
  const meta = input.meta && typeof input.meta === 'object' ? input.meta as Record<string, unknown> : undefined;
  row.sourceName = cap(asString(input.source_name) || asString(meta?.source), 'source_name');
  row.sourceBundleId = cap(asString(input.source_bundle_id), 'source_bundle_id');
  const device = input.device && typeof input.device === 'object' ? input.device as Record<string, unknown> : undefined;
  row.deviceName = cap(asString(device?.display) || asString(input.device_name), 'device_name');

  const code = codingOf(input.code);
  const vendorKey = code?.system === HK_TYPE_SYSTEM ? code.code : code?.code ?? '';
  const metric = (code ? lookupByCode(code.code) : undefined) ?? lookup(vendorKey);
  row.vendorType = lookup(vendorKey) ? vendorKey : (code?.system === HK_TYPE_SYSTEM ? code.code : '');

  const qty = input.valueQuantity && typeof input.valueQuantity === 'object'
    ? input.valueQuantity as Record<string, unknown>
    : undefined;
  const concept = codingOf(input.valueCodeableConcept);

  const rawComponents = Array.isArray(input.component) ? input.component : [];
  const components: ObservationComponentValue[] = [];
  for (const raw of rawComponents) {
    if (!raw || typeof raw !== 'object') continue;
    const rec = raw as Record<string, unknown>;
    const c = codingOf(rec.code);
    const q = rec.valueQuantity && typeof rec.valueQuantity === 'object' ? rec.valueQuantity as Record<string, unknown> : undefined;
    const value = asNumber(q?.value);
    if (!c || value === undefined) continue;
    const compMetric = lookupByCode(c.code);
    const unitHint = asString(q?.code) || asString(q?.unit);
    const unit = compMetric
      ? (normalizeUnit(compMetric, unitHint || metric?.canonicalUnit || '') ?? unitHint)
      : unitHint;
    components.push({ code: c.code, display: c.display, value, unit });
  }

  if (metric) {
    row.metricType = metric.metricType;
    row.code = metric.code;
    row.codeSystem = LOINC;
    row.category = metric.category;
    if (metric.kind === 'panel' || components.length > 0) {
      if (components.length === 0) throw new Error(`${metric.metricType} requires component values`);
      row.components = serializeComponents(components);
      row.unit = metric.canonicalUnit;
    } else if (metric.kind === 'quantity') {
      const value = asNumber(qty?.value);
      if (value === undefined) throw new Error(`${metric.metricType} requires a numeric value`);
      applyMetricQuantity(row, metric, value, asString(qty?.code) || asString(qty?.unit) || asString(input.unit), false);
    } else {
      const text = concept?.code || asString(input.value_text);
      const value = resolveStage(metric, text, 'fhir') ?? (text.trim() === '' ? undefined : text.trim());
      if (value === undefined) throw new Error(`${metric.metricType} does not accept value "${text}"`);
      const known = resolveStage(metric, text, 'fhir');
      row.code = known ?? '';
      row.valueText = cap(value, 'value');
      row.valueSystem = concept?.system || (known ? LOINC : '');
    }
  } else {
    row.code = code?.code ?? '';
    row.codeSystem = code?.system ?? '';
    if (qty && asNumber(qty.value) !== undefined) {
      row.valueNum = asNumber(qty.value) ?? null;
      row.unit = asString(qty.code) || asString(qty.unit);
    } else if (concept) {
      row.valueText = concept.code;
    } else if (components.length) {
      row.components = serializeComponents(components);
    } else {
      const value = asNumber(input.value);
      row.valueNum = value === undefined ? null : value;
      row.unit = asString(input.unit).trim();
      row.valueText = asString(input.value_text).trim();
    }
  }

  if (input.metadata && typeof input.metadata === 'object') {
    try { row.metadata = cap(JSON.stringify(input.metadata), 'metadata', 2000); } catch { throw new Error('metadata is not serializable'); }
  }
  return row;
}

export function buildFromHealthKit(input: HealthSampleInput): HealthSampleRow {
  const externalUuid = asString(input.uuid).trim();
  if (externalUuid === '') throw new Error('uuid is required');
  const vendorType = asString(input.type).trim();
  if (vendorType === '') throw new Error('type is required');
  const { start, end } = effectiveOf({ ...input, start: input.start, end: input.end });

  const row = emptyRow();
  row.externalUuid = cap(externalUuid, 'uuid');
  row.identifierSystem = 'urn:uuid';
  row.adapter = adapterOf(input);
  row.vendorType = vendorType;
  stampRow(row, start, end);
  row.deleted = input.metadata !== undefined && typeof input.metadata === 'object' && (input.metadata as Record<string, unknown>)['deleted'] === true;
  row.correlationUuid = cap(asString(input.correlation_uuid), 'correlation_uuid');
  row.sourceName = cap(asString(input.source_name), 'source_name');
  row.sourceBundleId = cap(asString(input.source_bundle_id), 'source_bundle_id');
  row.deviceName = cap(asString(input.device_name), 'device_name');

  const metric = lookup(vendorType);
  if (!metric) {
    const value = asNumber(input.value);
    row.valueNum = value === undefined ? null : value;
    row.unit = asString(input.unit).trim();
    row.valueText = asString(input.value_text).trim();
  } else if (metric.kind === 'panel') {
    const value = asNumber(input.value);
    if (value === undefined) throw new Error(`${metric.metricType} requires a numeric value`);
    const canonical = toCanonicalQuantity(metric, value, asString(input.unit), true);
    if (canonical === undefined) {
      throw new Error(`${metric.metricType} expects unit "${metric.canonicalUnit}", got "${asString(input.unit)}"`);
    }
    assertInRange(componentOf(metric, vendorType)?.metricType ?? metric.metricType, canonical.value);
    const component = componentOf(metric, vendorType) ?? componentOf(metric, asString(input.type));
    if (!component) throw new Error(`${vendorType} is not a blood-pressure component`);
    row.metricType = metric.metricType;
    row.code = metric.code;
    row.codeSystem = LOINC;
    row.category = metric.category;
    row.unit = canonical.unit;
    row.originalUnit = canonical.originalUnit;
    row.components = serializeComponents([{ code: component.code, display: component.display, value: canonical.value, unit: canonical.unit }]);
  } else if (metric.kind === 'quantity') {
    const value = asNumber(input.value);
    if (value === undefined) throw new Error(`${metric.metricType} requires a numeric value`);
    applyMetricQuantity(row, metric, value, asString(input.unit), true);
  } else {
    row.metricType = metric.metricType;
    row.category = metric.category;
    const rawStage = asString(input.value_text);
    const value = resolveStage(metric, rawStage, row.adapter === 'health-connect' ? 'health-connect' : 'healthkit');
    row.code = value ?? '';
    row.codeSystem = value ? LOINC : '';
    row.valueText = cap(value || rawStage, 'value');
    row.valueSystem = value ? LOINC : '';
    if (rawStage.trim() === '') throw new Error(`${metric.metricType} does not accept value ""`);
  }

  if (input.metadata && typeof input.metadata === 'object') {
    try { row.metadata = cap(JSON.stringify(input.metadata), 'metadata', 2000); } catch { throw new Error('metadata is not serializable'); }
  }
  return row;
}

export function buildSample(input: HealthSampleInput): HealthSampleRow {
  return isObservation(input) ? buildFromObservation(input) : buildFromHealthKit(input);
}

export function mergeBloodPressure(rows: HealthSampleRow[]): HealthSampleRow[] {
  const panels = new Map<string, HealthSampleRow>();
  const out: HealthSampleRow[] = [];
  for (const row of rows) {
    if (row.code !== '85354-9' || !row.correlationUuid) {
      out.push(row);
      continue;
    }
    const existing = panels.get(row.correlationUuid);
    if (!existing) {
      const copy = { ...row, externalUuid: row.correlationUuid || row.externalUuid, vendorType: 'HKCorrelationTypeIdentifierBloodPressure' };
      panels.set(row.correlationUuid, copy);
      continue;
    }
    const merged = [...parseComponentsSafe(existing.components), ...parseComponentsSafe(row.components)];
    const byCode = new Map(merged.map((c) => [c.code, c]));
    existing.components = serializeComponents([...byCode.values()]);
    if (Date.parse(row.startTime) < Date.parse(existing.startTime)) existing.startTime = row.startTime;
    if (Date.parse(row.endTime) > Date.parse(existing.endTime)) existing.endTime = row.endTime;
  }
  out.push(...panels.values());
  return out;
}

export function parseComponentsSafe(raw: string): ObservationComponentValue[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as ObservationComponentValue[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function expandBundle(raw: unknown): unknown[] {
  if (!raw || typeof raw !== 'object') return [];
  const rec = raw as Record<string, unknown>;
  if (asString(rec.resourceType) !== 'Bundle' || !Array.isArray(rec.entry)) return [];
  return rec.entry.map((e) => (e && typeof e === 'object' ? (e as Record<string, unknown>).resource : undefined)).filter(Boolean);
}

/** A failure of the storage itself (busy, locked, full, I/O, unopenable): safe to retry. */
export function isStoreUnavailable(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^SQLITE_(BUSY|LOCKED|FULL|IOERR|CANTOPEN|NOTADB|READONLY|PROTOCOL|NOMEM|INTERRUPT)/.test(code);
}
