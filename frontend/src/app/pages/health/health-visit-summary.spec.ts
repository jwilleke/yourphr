import {CatalogEntry} from './health-metrics';
import {HealthSample, HealthSeries} from '../../models/fasten/health-sample';
import {bandChartSvg, lineChartSvg, sparklineSvg} from './health-visit-summary-charts';
import {buildVisitSummaryCsv} from './health-visit-summary-csv';
import {
  assembleVisitSummary,
  buildVisitSummaryHtml,
  defaultSummarySelection,
  escapeHtml,
  hasSummarySelection,
  namedGaps,
  sampleQueriesFor,
  seriesQueryFor,
  summaryKind,
  visitSummaryCsvFilename,
  visitSummaryFilename,
  visitSummaryWindow,
} from './health-visit-summary';

describe('health visit summary', () => {
  const generatedAt = new Date(2026, 7, 28, 14, 30, 0);

  const hrEntry: CatalogEntry = {
    id: 'heart_rate',
    def: {id: 'heart_rate', label: 'Heart Rate', codes: ['8867-4'], viz: 'line', unit: 'bpm'},
    summaries: [{
      code: '8867-4',
      metric_type: 'heart_rate',
      vendor_type: 'HKQuantityTypeIdentifierHeartRate',
      latest_at: '2026-08-26T12:00:00Z',
      earliest_at: '2026-08-01T00:00:00Z',
      sample_count: 3,
      device_name: 'Apple Watch',
    }],
    latestLabel: '90 bpm',
  };

  const bpEntry: CatalogEntry = {
    id: 'blood_pressure',
    def: {
      id: 'blood_pressure',
      label: 'Blood Pressure',
      codes: ['85354-9'],
      viz: 'dual-line',
      unit: 'mmHg',
    },
    summaries: [{
      code: '85354-9',
      metric_type: 'blood_pressure',
      vendor_type: 'HKCorrelationTypeIdentifierBloodPressure',
      latest_at: '2026-08-26T08:00:00Z',
      earliest_at: '2026-08-01T00:00:00Z',
      sample_count: 2,
      source_name: 'Health',
      components: [
        {code: '8480-6', value: 128, unit: 'mm[Hg]'},
        {code: '8462-4', value: 82, unit: 'mm[Hg]'},
      ],
    }],
    latestLabel: '128/82 mmHg',
  };

  it('names the HTML and CSV files for the local calendar day, without a patient name', () => {
    expect(visitSummaryFilename(generatedAt)).toBe('yourphr-health-20260828.html');
    expect(visitSummaryCsvFilename(generatedAt)).toBe('yourphr-health-20260828.csv');
  });

  it('defaults every catalog metric to selected', () => {
    const selected = defaultSummarySelection([
      {id: 'heart_rate'} as CatalogEntry,
      {id: 'blood_pressure'} as CatalogEntry,
    ]);
    expect(selected).toEqual({heart_rate: true, blood_pressure: true});
    expect(hasSummarySelection(selected)).toBeTrue();
    expect(hasSummarySelection({heart_rate: false, blood_pressure: false})).toBeFalse();
  });

  it('labels a 30-day window from now', () => {
    const now = new Date('2026-08-28T16:00:00.000Z');
    const window = visitSummaryWindow('30d', now);
    expect(window.startAfter).toBe(new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString());
    expect(window.startBefore).toBe(now.toISOString());
    expect(window.label).toContain('2026');
    expect(visitSummaryWindow('all', now)).toEqual({start: null, end: now, label: 'All time'});
  });

  it('classifies heart rate as a band chart and blood pressure as a reading table', () => {
    expect(summaryKind(hrEntry.def)).toBe('band');
    expect(summaryKind(hrEntry.def, '30d')).toBe('band');
    expect(summaryKind(hrEntry.def, '5d')).toBe('line');
    expect(summaryKind(bpEntry.def)).toBe('readings');
    expect(seriesQueryFor(hrEntry)).toEqual({codes: ['8867-4'], vendorType: undefined, mode: 'daily-stats'});
    expect(seriesQueryFor(hrEntry, '5d')).toEqual({codes: ['8867-4'], vendorType: undefined, mode: 'points'});
    expect(seriesQueryFor(bpEntry)).toBeNull();
    expect(sampleQueriesFor([hrEntry, bpEntry])).toEqual([{
      codes: ['8867-4', '85354-9'],
    }]);
  });

  it('charts oxygen as a line series rather than a reading table', () => {
    const oxygen: CatalogEntry = {
      id: 'oxygen_saturation',
      def: {id: 'oxygen_saturation', label: 'Oxygen', codes: ['59408-5', '2708-6'], viz: 'line', unit: '%'},
      summaries: [],
      latestLabel: '98 %',
    };
    expect(summaryKind(oxygen.def)).toBe('line');
    expect(seriesQueryFor(oxygen, '5d')).toEqual({
      codes: ['59408-5', '2708-6'],
      vendorType: undefined,
      mode: 'points',
    });
  });

  it('charts weight as a line series rather than a reading table', () => {
    const weight: CatalogEntry = {
      id: 'body_mass',
      def: {id: 'body_mass', label: 'Weight', codes: ['29463-7'], viz: 'line', unit: 'kg'},
      summaries: [],
      latestLabel: '81.2 kg',
    };
    expect(summaryKind(weight.def)).toBe('line');
    expect(seriesQueryFor(weight, '5d')).toEqual({
      codes: ['29463-7'],
      vendorType: undefined,
      mode: 'points',
    });
    expect(seriesQueryFor(weight, '30d')).toEqual({
      codes: ['29463-7'],
      vendorType: undefined,
      mode: 'daily-stats',
    });
  });

  it('names contiguous missing days', () => {
    expect(namedGaps(['2026-08-14', '2026-08-15', '2026-08-16'])).toContain('3-day gap');
    expect(namedGaps(['2026-08-14', '2026-08-15', '2026-08-16'])).toContain('Aug');
    expect(namedGaps([])).toBeUndefined();
  });

  it('assembles a glance row, HR band SVG, and BP reading table without typical-range flags', () => {
    const window = visitSummaryWindow('30d', new Date('2026-08-27T00:00:00Z'));
    const hrSeries: HealthSeries = {
      total: 3,
      downsampled: false,
      stats: {min: 70, max: 90, avg: 80},
      daily: [
        {date: '2026-08-24', value: 75, min: 70, max: 80, n: 2},
        {date: '2026-08-26', value: 90, min: 90, max: 90, n: 1},
      ],
    };
    const samples: HealthSample[] = [
      bpSample('bp-1', 128, 82, '2026-08-26T08:00:00Z'),
    ];
    const model = assembleVisitSummary({
      generatedAt,
      window,
      lastSyncedAt: '2026-08-26T12:10:00Z',
      patient: {name: 'Ada <script>', birthDate: '1935-12-10'},
      selected: [hrEntry, bpEntry],
      seriesById: {heart_rate: hrSeries},
      samples,
      weightUnit: 'kg',
      csvFilename: 'yourphr-health-20260828.csv',
    });
    expect(model.patientAge).toBe(90);
    expect(model.glance.map((row) => row.id)).toEqual(['heart_rate', 'blood_pressure']);
    expect(model.glance[0].latest).toContain('70');
    expect(model.glance[0].latest).toContain('90');
    expect(model.glance[1].latest).toBe('128/82');
    expect(model.sections[0].chartSvg).toContain('<svg');
    expect(model.sections[0].stats.map((s) => s.key)).toEqual(['Period low', 'Avg', 'Period high', 'Samples']);
    expect(model.sections[0].stats.map((s) => s.value)).toEqual(['70', '80', '90', '3']);
    expect(model.sections[1].readingHeaders).toEqual(['Date & time', 'Systolic', 'Diastolic']);
    expect(model.sections[1].readings?.length).toBe(1);
    expect(model.provenance.devices).toContain('Apple Watch');

    const html = buildVisitSummaryHtml(model);
    expect(html).toContain('Health summary');
    expect(html).toContain('At a glance');
    expect(html).toContain('Ada &lt;script&gt;');
    expect(html).not.toContain('Ada <script>');
    expect(html).toContain('Born');
    expect(html).toContain('1935-12-10');
    expect(html).toContain('Wearable devices');
    expect(html).toContain('yourphr-health-20260828.csv');
    expect(html).toContain('page-break-inside:avoid');
    expect(html).toContain('Systolic');
    expect(html).toContain('128');
    expect(html).toContain('Sampling');
    expect(html).not.toContain('Above typical');
    expect(html).not.toContain('Typical range');
    expect(html).not.toContain('fonts.googleapis.com');
    expect(html).not.toContain('<img');
  });

  it('fills period stats from daily buckets when the series omits stats', () => {
    const window = visitSummaryWindow('30d', new Date('2026-08-27T00:00:00Z'));
    const hrSeries: HealthSeries = {
      total: 3,
      downsampled: false,
      daily: [
        {date: '2026-08-24', value: 75, min: 70, max: 80, n: 2},
        {date: '2026-08-26', value: 90, min: 90, max: 90, n: 1},
      ],
    };
    const model = assembleVisitSummary({
      generatedAt,
      window,
      selected: [hrEntry],
      seriesById: {heart_rate: hrSeries},
      samples: [],
      weightUnit: 'kg',
      csvFilename: 'yourphr-health-20260828.csv',
    });
    expect(model.sections[0].stats.map((s) => [s.key, s.value])).toEqual([
      ['Period low', '70'],
      ['Avg', '82.5'],
      ['Period high', '90'],
      ['Samples', '3'],
    ]);
  });

  it('plots granular heart-rate samples for a 5-day summary window', () => {
    const window = visitSummaryWindow('5d', new Date('2026-08-27T00:00:00Z'));
    const hrSeries: HealthSeries = {
      total: 3,
      downsampled: false,
      stats: {min: 70, max: 90, avg: 80},
      points: [
        {t: '2026-08-24T10:00:00Z', v: 70},
        {t: '2026-08-25T12:00:00Z', v: 80},
        {t: '2026-08-26T11:00:00Z', v: 90},
      ],
    };
    const model = assembleVisitSummary({
      generatedAt,
      window,
      selected: [hrEntry],
      seriesById: {heart_rate: hrSeries},
      samples: [],
      weightUnit: 'kg',
      csvFilename: 'yourphr-health-20260828.csv',
    });
    expect(model.sections[0].spec).toContain('individual samples');
    expect(model.sections[0].chartSvg).toContain('<svg');
    expect(model.sections[0].stats.map((s) => s.key)).toEqual(['Period low', 'Avg', 'Period high', 'Samples']);
    expect(model.sections[0].stats.map((s) => s.value)).toEqual(['70', '80', '90', '3']);
  });

  it('charts oxygen with min, median, max, and sample count', () => {
    const window = visitSummaryWindow('5d', new Date('2026-08-27T00:00:00Z'));
    const oxygenEntry: CatalogEntry = {
      id: 'oxygen_saturation',
      def: {id: 'oxygen_saturation', label: 'Oxygen', codes: ['59408-5'], viz: 'line', unit: '%'},
      summaries: [{
        code: '59408-5',
        metric_type: 'oxygen_saturation',
        vendor_type: 'HKQuantityTypeIdentifierOxygenSaturation',
        latest_at: '2026-08-26T12:00:00Z',
        earliest_at: '2026-08-24T00:00:00Z',
        sample_count: 3,
        device_name: 'Apple Watch',
      }],
      latestLabel: '98 %',
    };
    const oxygenSeries: HealthSeries = {
      total: 3,
      downsampled: false,
      stats: {min: 0.96, max: 0.99, avg: 0.975},
      points: [
        {t: '2026-08-24T10:00:00Z', v: 0.96},
        {t: '2026-08-25T12:00:00Z', v: 0.975},
        {t: '2026-08-26T11:00:00Z', v: 0.99},
      ],
    };
    const model = assembleVisitSummary({
      generatedAt,
      window,
      selected: [oxygenEntry],
      seriesById: {oxygen_saturation: oxygenSeries},
      samples: [],
      weightUnit: 'kg',
      csvFilename: 'yourphr-health-20260828.csv',
    });
    expect(model.sections[0].chartSvg).toContain('<svg');
    expect(model.sections[0].readingHeaders).toBeUndefined();
    expect(model.sections[0].stats.map((s) => s.key)).toEqual(['Min', 'Median', 'Max', 'Samples']);
    expect(model.sections[0].stats.map((s) => s.value)).toEqual(['96', '97.5', '99', '3']);
  });

  it('charts weight with min, median, max, and sample count', () => {
    const window = visitSummaryWindow('30d', new Date('2026-08-27T00:00:00Z'));
    const weightEntry: CatalogEntry = {
      id: 'body_mass',
      def: {id: 'body_mass', label: 'Weight', codes: ['29463-7'], viz: 'line', unit: 'kg'},
      summaries: [{
        code: '29463-7',
        metric_type: 'body_mass',
        vendor_type: 'HKQuantityTypeIdentifierBodyMass',
        latest_at: '2026-08-26T08:00:00Z',
        earliest_at: '2026-08-01T00:00:00Z',
        sample_count: 3,
        source_name: 'iPhone',
      }],
      latestLabel: '81.2 kg',
    };
    const weightSeries: HealthSeries = {
      total: 3,
      downsampled: false,
      stats: {min: 80.4, max: 81.2, avg: 80.8},
      daily: [
        {date: '2026-08-24', value: 80.4, min: 80.4, max: 80.4, n: 1},
        {date: '2026-08-25', value: 80.8, min: 80.8, max: 80.8, n: 1},
        {date: '2026-08-26', value: 81.2, min: 81.2, max: 81.2, n: 1},
      ],
    };
    const model = assembleVisitSummary({
      generatedAt,
      window,
      selected: [weightEntry],
      seriesById: {body_mass: weightSeries},
      samples: [],
      weightUnit: 'kg',
      csvFilename: 'yourphr-health-20260828.csv',
    });
    expect(model.sections[0].chartSvg).toContain('<svg');
    expect(model.sections[0].readingHeaders).toBeUndefined();
    expect(model.sections[0].readings).toBeUndefined();
    expect(model.sections[0].stats.map((s) => s.key)).toEqual(['Min', 'Median', 'Max', 'Samples']);
    expect(model.sections[0].stats.map((s) => s.value)).toEqual(['80.4 kg', '80.8 kg', '81.2 kg', '3']);
  });

  it('fills resting heart-rate min and max when series stats are missing', () => {
    const window = visitSummaryWindow('30d', new Date('2026-08-27T00:00:00Z'));
    const rhrEntry: CatalogEntry = {
      id: 'resting_heart_rate',
      def: {id: 'resting_heart_rate', label: 'Resting Heart Rate', codes: ['40443-4'], viz: 'line', unit: 'bpm'},
      summaries: [],
      latestLabel: '58 bpm',
    };
    const rhrSeries: HealthSeries = {
      total: 2,
      downsampled: false,
      daily: [
        {date: '2026-08-24', value: 58, min: 58, max: 58, n: 1},
        {date: '2026-08-26', value: 62, min: 62, max: 62, n: 1},
      ],
    };
    const model = assembleVisitSummary({
      generatedAt,
      window,
      selected: [rhrEntry],
      seriesById: {resting_heart_rate: rhrSeries},
      samples: [],
      weightUnit: 'kg',
      csvFilename: 'yourphr-health-20260828.csv',
    });
    expect(model.sections[0].stats.find((s) => s.key === 'Min')?.value).toBe('58');
    expect(model.sections[0].stats.find((s) => s.key === 'Max')?.value).toBe('62');
  });

  it('renders an empty series as a note rather than a broken image', () => {
    const html = buildVisitSummaryHtml({
      generatedAt,
      windowLabel: 'All time',
      provenance: emptyProvenance(),
      glance: [],
      sections: [{
        id: 'heart_rate',
        label: 'Heart Rate',
        spec: 'bpm',
        latestLabel: '',
        stats: [],
        sampleCount: 0,
        quality: '',
        empty: true,
      }],
      csvFilename: 'yourphr-health-20260828.csv',
    });
    expect(html).toContain('No samples in this time range.');
    expect(html).not.toContain('<img');
  });

  it('renders a failed series as a note rather than a broken image', () => {
    const html = buildVisitSummaryHtml({
      generatedAt,
      windowLabel: 'All time',
      provenance: emptyProvenance(),
      glance: [],
      sections: [{
        id: 'heart_rate',
        label: 'Heart Rate',
        spec: '',
        latestLabel: '',
        stats: [],
        sampleCount: 0,
        quality: '',
        error: true,
      }],
      csvFilename: 'yourphr-health-20260828.csv',
    });
    expect(html).toContain('This metric could not be loaded.');
  });

  it('escapes names in titles', () => {
    expect(escapeHtml('a <b> & "c"')).toBe('a &lt;b&gt; &amp; &quot;c&quot;');
  });

  it('writes a timestamped CSV of every sample, sorted ascending', () => {
    const csv = buildVisitSummaryCsv([
      {
        id: '2',
        external_uuid: 'b',
        vendor_type: 'HKQuantityTypeIdentifierHeartRate',
        metric_type: 'heart_rate',
        start_time: '2026-08-26T11:00:00Z',
        end_time: '2026-08-26T11:00:00Z',
        value_num: 90,
        unit: 'count/min',
        source_name: 'Apple Watch, "S9"',
      },
      {
        id: '1',
        external_uuid: 'a',
        vendor_type: 'HKQuantityTypeIdentifierHeartRate',
        metric_type: 'heart_rate',
        start_time: '2026-08-24T10:00:00Z',
        end_time: '2026-08-24T10:00:00Z',
        value_num: 70,
        unit: 'count/min',
        source_name: 'Apple Watch',
      },
    ]);
    const lines = csv.trim().split('\n');
    expect(lines[0]).toBe('start_time,end_time,code,code_system,category,metric_type,vendor_type,value_num,unit,value_text,components,source_name,device_name');
    expect(lines[1]).toContain('2026-08-24T10:00:00Z');
    expect(lines[1]).toContain('70');
    expect(lines[2]).toContain('2026-08-26T11:00:00Z');
    expect(lines[2]).toContain('"Apple Watch, ""S9"""');
  });

  it('draws a sparkline and a band chart from daily values', () => {
    expect(sparklineSvg([65, null, 63])).toContain('<path');
    expect(sparklineSvg([null, null])).toBe('');
    expect(lineChartSvg([65, 66, 63])).toContain('viewBox');
    const band = bandChartSvg([50, 52], [140, 141], [95, 96]);
    expect(band).toContain('<path');
    expect(band).toContain('var(--data-fill)');
  });
});

function bpSample(
  id: string,
  sys: number,
  dia: number,
  start: string,
): HealthSample {
  return {
    id,
    external_uuid: id,
    vendor_type: 'HKCorrelationTypeIdentifierBloodPressure',
    metric_type: 'blood_pressure',
    code: '85354-9',
    start_time: start,
    end_time: start,
    unit: 'mm[Hg]',
    components: [
      {code: '8480-6', value: sys, unit: 'mm[Hg]'},
      {code: '8462-4', value: dia, unit: 'mm[Hg]'},
    ],
  };
}

function emptyProvenance() {
  return {
    devices: 'not recorded',
    deviceNote: 'consumer-grade',
    daysRecorded: 0,
    daysInWindow: 0,
    lastSyncedLabel: 'not recorded',
    lastSyncedNote: 'companion has not synced',
  };
}
