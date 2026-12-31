/** One normalized wearable reading, shared by phr and yourPHR's wearable intake. */
export interface HealthSampleRow {
  id: string;
  userId: string;
  externalUuid: string;
  identifierSystem: string;
  /** Which intake adapter produced the row: manual, healthkit, health-connect, or fhir. */
  adapter: string;
  vendorType: string;
  metricType: string;
  codeSystem: string;
  code: string;
  category: string;
  subject: string;
  /** UTC instant. */
  startTime: string;
  endTime: string;
  /** The offset the sender wrote, kept beside the UTC instant. */
  tzOffset: string;
  /** Calendar day in `tzOffset`. */
  localDay: string;
  valueNum: number | null;
  /** Canonical UCUM unit. */
  unit: string;
  /** The unit the sender wrote, before conversion. */
  originalUnit: string;
  valueText: string;
  /** The caller's valueCodeableConcept system, kept on read. */
  valueSystem: string;
  components: string;
  correlationUuid: string;
  sourceName: string;
  sourceBundleId: string;
  deviceName: string;
  /** The device source this row is credited to. */
  sourceId: string;
  metadata: string;
  deleted: boolean;
}
