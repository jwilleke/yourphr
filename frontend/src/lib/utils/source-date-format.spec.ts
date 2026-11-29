import {DATE_FORMAT_OPTIONS, DEFAULT_DATE_FORMAT, effectiveDateFormat, formatSourceDate} from './source-date-format';

describe('formatSourceDate — the Date Format preference on source dates', () => {
  it('defaults to ISO yyyy-MM-dd: unset, unknown, or ISO shows every value exactly as sent', () => {
    expect(DEFAULT_DATE_FORMAT).toBe('yyyy-MM-dd');
    for (const fmt of [undefined, null, '', 'nonsense', 'yyyy-MM-dd']) {
      for (const v of ['2020', '2020-04', '2020-04-20', '2026-03-18T13:28:34-05:00', '2026-08-25T14:25:44.235Z']) {
        expect(formatSourceDate(v, fmt as any)).toBe(v);
      }
    }
    expect(effectiveDateFormat('')).toBe('yyyy-MM-dd');
    expect(effectiveDateFormat('MM/dd/yyyy')).toBe('MM/dd/yyyy');
  });

  it('never invents precision: year-only and month-only stay as sent in every format', () => {
    for (const {value} of DATE_FORMAT_OPTIONS) {
      expect(formatSourceDate('2020', value)).toBe('2020');
      expect(formatSourceDate('2020-04', value)).toBe('2020-04');
    }
  });

  it('applies the chosen pattern to a full date from its own digits (no time zone, no day shift)', () => {
    expect(formatSourceDate('2020-04-20', 'MM/dd/yyyy')).toBe('04/20/2020');
    expect(formatSourceDate('2020-04-20', 'dd/MM/yyyy')).toBe('20/04/2020');
    expect(formatSourceDate('2020-04-20', 'dd.MM.yyyy')).toBe('20.04.2020');
    expect(formatSourceDate('2020-04-20', 'yyyy/MM/dd')).toBe('2020/04/20');
    // A date-only value has no time to show, even when the pattern has one.
    expect(formatSourceDate('2020-04-20', 'yyyy-MM-dd HH:mm')).toBe('2020-04-20');
  });

  it('shows a time only when the source sent one, as sent, offset kept', () => {
    expect(formatSourceDate('2026-03-18T13:28:34-05:00', 'MM/dd/yyyy')).toBe('03/18/2026 13:28:34-05:00');
    expect(formatSourceDate('2026-08-25T14:25:44.235Z', 'dd.MM.yyyy')).toBe('25.08.2026 14:25:44.235Z');
    expect(formatSourceDate('2026-03-18T13:28:34-05:00', 'yyyy-MM-dd HH:mm')).toBe('2026-03-18 13:28-05:00');
    expect(formatSourceDate('2026-03-18T23:30:00-05:00', 'MM/dd/yyyy')).toBe('03/18/2026 23:30:00-05:00'); // not the 19th
  });

  it('auto uses the locale for the day only, from the stated digits', () => {
    expect(formatSourceDate('2020-04-20', 'auto', 'en-US')).toBe('04/20/2020');
    expect(formatSourceDate('2020-04-20', 'auto', 'de-DE')).toBe('20.04.2020');
    expect(formatSourceDate('2020-04-20T08:00:00+02:00', 'auto', 'en-GB')).toBe('20/04/2020 08:00:00+02:00');
  });

  it('leaves anything that is not a FHIR date untouched', () => {
    for (const v of ['active', 'Patient/123', '2020-13-01', '2021-02-30', '12/25/2023', 'Visit · 2026-03-05']) {
      expect(formatSourceDate(v, 'MM/dd/yyyy')).toBe(v);
    }
    expect(formatSourceDate(42 as any, 'MM/dd/yyyy')).toBe(42);
    expect(formatSourceDate(null, 'MM/dd/yyyy')).toBeNull();
  });
});
