/**
 * The person's Date Format preference applied to a date the SOURCE sent — display only; the stored
 * FHIR value is never rewritten. Same choices as ngdpbase's /profile (LocaleUtils.getDateFormatOptions).
 *
 * The default is ISO yyyy-MM-dd, FHIR's own form: with it (or with no preference) every value shows
 * exactly as sent. Whatever the choice:
 *   - Only the precision the source sent is shown. A year-only `2020` and a month-only `2020-04`
 *     stay as sent — a pattern with a day in it would have to invent one.
 *   - A time appears only when the source sent one, and then as sent (with its offset — no time
 *     zone conversion, so the day never shifts). A pattern's own time ("HH:mm") never invents one.
 *   - Anything that is not a FHIR date/dateTime/instant string is returned untouched.
 */
export const DEFAULT_DATE_FORMAT = 'yyyy-MM-dd';

export interface DateFormatOption {
  value: string;
  label: string;
  description: string;
}

/** ngdpbase's options, in ngdpbase's order; only the default differs (ISO, not the locale). */
export const DATE_FORMAT_OPTIONS: DateFormatOption[] = [
  {value: 'auto', label: 'Auto (from locale)', description: 'Use your browser locale\'s date format'},
  {value: 'MM/dd/yyyy', label: 'MM/dd/yyyy', description: '12/25/2023 (US format)'},
  {value: 'dd/MM/yyyy', label: 'dd/MM/yyyy', description: '25/12/2023 (European format)'},
  {value: 'dd.MM.yyyy', label: 'dd.MM.yyyy', description: '25.12.2023 (German format)'},
  {value: 'yyyy/MM/dd', label: 'yyyy/MM/dd', description: '2023/12/25 (ISO-style)'},
  {value: 'yyyy-MM-dd', label: 'yyyy-MM-dd (default)', description: '2023-12-25 (ISO date, as FHIR sends it)'},
  {value: 'yyyy-MM-dd HH:mm', label: 'yyyy-MM-dd HH:mm', description: '2023-12-25 14:30 (ISO datetime)'},
];

const KNOWN = new Set(DATE_FORMAT_OPTIONS.map((o) => o.value));

// A full day, optionally a time: YYYY-MM-DD[Thh:mm[:ss[.fff]][Z|±hh:mm]]. Year-only and month-only
// values deliberately do not match — they are always shown as sent.
const FULL_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/;

/** The stored preference as the app should apply it: unknown or unset ('') is the ISO default. */
export function effectiveDateFormat(format: string | null | undefined): string {
  return format && KNOWN.has(format) ? format : DEFAULT_DATE_FORMAT;
}

export function formatSourceDate(value: unknown, format: string | null | undefined, locale?: string): any {
  if (typeof value !== 'string') { return value; }
  const fmt = effectiveDateFormat(format);
  if (fmt === DEFAULT_DATE_FORMAT) { return value; }
  const match = FULL_DATE.exec(value.trim());
  if (!match) { return value; }
  const [, yyyy, MM, dd, hh, mm, offset] = match;
  // A calendar check without Date parsing in local time (which could shift the day).
  const utc = new Date(Date.UTC(+yyyy, +MM - 1, +dd));
  if (utc.getUTCFullYear() !== +yyyy || utc.getUTCMonth() !== +MM - 1 || utc.getUTCDate() !== +dd) { return value; }

  let day: string;
  if (fmt === 'auto') {
    try {
      day = new Intl.DateTimeFormat(locale || undefined, {year: 'numeric', month: '2-digit', day: '2-digit', timeZone: 'UTC'}).format(utc);
    } catch {
      return value;
    }
  } else {
    const datePattern = fmt.split(' ')[0];
    day = datePattern.replace('yyyy', yyyy).replace('MM', MM).replace('dd', dd);
  }

  if (hh === undefined) { return day; } // the source sent a date: no time is invented
  const timeAsSent = value.trim().slice(value.trim().indexOf('T') + 1);
  // "yyyy-MM-dd HH:mm" asks for hours and minutes; the offset the source sent stays with them.
  const time = fmt === 'yyyy-MM-dd HH:mm' ? `${hh}:${mm}${offset || ''}` : timeAsSent;
  return `${day} ${time}`;
}
