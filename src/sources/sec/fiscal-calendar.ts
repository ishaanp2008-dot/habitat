import type { IsoDate } from '../../contracts/ids.ts';
import type { FilingDraft } from '../../contracts/records.ts';
import type { LabelBasis } from '../../contracts/store.ts';
import { addDays, daysBetween, parseIsoDate, toDayNumber } from '../../core/date.ts';
import { periodClassOf } from '../../core/interval.ts';
import type { LabelInput } from './labels.ts';

// The fiscal calendar of one company, read from the dates its filings assert: rules 1 to 4 of
// `labelCompany` (labels.ts), which lists all five.

/** Days by which two dates may differ and still name the same period end or start. */
export const DATE_TOLERANCE_DAYS = 7;

const annualForms = new Set(['10-K', '10-K/A']);
const quarterlyForms = new Set(['10-Q', '10-Q/A']);

/** Whether two dates are at most `DATE_TOLERANCE_DAYS` apart. */
export function near(a: IsoDate, b: IsoDate): boolean {
  return Math.abs(daysBetween(a, b)) <= DATE_TOLERANCE_DAYS;
}

/** The calendar year of a date. */
export function yearOf(date: IsoDate): number {
  return Number(date.slice(0, 4));
}

/** The largest minus the smallest of some day numbers. */
export function spread(dates: readonly number[]): number {
  return Math.max(...dates) - Math.min(...dates);
}

/** Orders filings as reads do: `(filed, accepted, accession)`, a null `accepted` first. */
export function compareFilings(a: FilingDraft, b: FilingDraft): number {
  if (a.filed !== b.filed) {
    return a.filed < b.filed ? -1 : 1;
  }
  const acceptedA = a.accepted ?? '';
  const acceptedB = b.accepted ?? '';
  if (acceptedA !== acceptedB) {
    return acceptedA < acceptedB ? -1 : 1;
  }
  return a.accession < b.accession ? -1 : a.accession > b.accession ? 1 : 0;
}

/** A slot with a start date, its length in days and its focus filing (rule 1), if any. */
export interface Duration {
  readonly input: LabelInput;
  readonly start: IsoDate;
  readonly end: IsoDate;
  readonly days: number;
  readonly focus: FilingDraft | null;
}

/**
 * Rule 1: a 10-K is the focus filing of the year-long durations it asserts that end within 7 days
 * of its report date; a 10-Q of its shorter durations. The latest filing wins among amendments.
 */
export function focusOf(input: LabelInput, end: IsoDate, days: number): FilingDraft | null {
  let best: FilingDraft | null = null;
  for (const filing of input.filings) {
    const fits =
      (annualForms.has(filing.form) && periodClassOf(days) === 'FY') ||
      (quarterlyForms.has(filing.form) && days < 350);
    if (fits && filing.reportDate !== null && near(end, filing.reportDate)) {
      if (best === null || compareFilings(filing, best) > 0) {
        best = filing;
      }
    }
  }
  return best;
}

function mostFrequent<T>(counts: Map<T, number>, before: (a: T, b: T) => boolean): T | undefined {
  let best: T | undefined;
  let bestCount = 0;
  for (const [value, count] of counts) {
    if (count > bestCount || (count === bestCount && best !== undefined && before(value, best))) {
      best = value;
      bestCount = count;
    }
  }
  return best;
}

function increment<T>(counts: Map<T, number>, key: T, by = 1): void {
  counts.set(key, (counts.get(key) ?? 0) + by);
}

/**
 * Rule 2: each focus 10-K's offset is its fy minus the year of its period end; the company's is
 * the most frequent, ties to the value nearer zero. Null when the company has no focus 10-K with
 * an fy. `ends` holds each focus 10-K's period end, for rule 3.
 */
export function companyOffset(
  durations: readonly Duration[],
): { offset: number; ends: IsoDate[] } | null {
  const byFiling = new Map<string, { fy: number; ends: Map<IsoDate, number> }>();
  for (const duration of durations) {
    const focus = duration.focus;
    if (focus === null || !annualForms.has(focus.form) || focus.fy === null) {
      continue;
    }
    const entry = byFiling.get(focus.accession) ?? {
      fy: focus.fy,
      ends: new Map<IsoDate, number>(),
    };
    increment(entry.ends, duration.end);
    byFiling.set(focus.accession, entry);
  }
  const offsets = new Map<number, number>();
  const ends: IsoDate[] = [];
  for (const { fy, ends: endCounts } of byFiling.values()) {
    const end = mostFrequent(endCounts, (a, b) => a < b);
    if (end !== undefined) {
      ends.push(end);
      increment(offsets, fy - yearOf(end));
    }
  }
  const offset = mostFrequent(
    offsets,
    (a, b) => Math.abs(a) < Math.abs(b) || (Math.abs(a) === Math.abs(b) && a < b),
  );
  return offset === undefined ? null : { offset, ends };
}

function sameDayIn(year: number, monthDay: string): IsoDate {
  const exact = parseIsoDate(`${String(year).padStart(4, '0')}-${monthDay}`);
  // 29 February of a common year: the nearest real day is the 28th.
  return exact.ok ? exact.value : addDays(sameDayIn(year, '03-01'), -1);
}

/**
 * Rule 3: a year-long duration is a fiscal year if it ends within 7 days of an anniversary of a
 * focus 10-K period end (`monthDays` holds those ends as `MM-DD`).
 */
export function isAnniversary(end: IsoDate, monthDays: ReadonlySet<string>): boolean {
  const year = yearOf(end);
  for (const monthDay of monthDays) {
    for (const candidate of [year - 1, year, year + 1]) {
      if (candidate >= 0 && candidate <= 9999 && near(end, sameDayIn(candidate, monthDay))) {
        return true;
      }
    }
  }
  return false;
}

/** One fiscal year of the calendar: its name and the dates chosen for it. */
export interface FiscalYear {
  readonly fiscalYear: number;
  readonly start: IsoDate;
  readonly end: IsoDate;
}

/**
 * Rule 3, the calendar: per name, the (start, end) asserted most often, counting one assertion per
 * filing that asserts the slot; ties go to the earlier end, then the earlier start. Ordered by end.
 */
export function fiscalYearTable(
  years: readonly { fiscalYear: number; d: Duration }[],
): FiscalYear[] {
  const variants = new Map<number, Map<string, number>>();
  for (const { fiscalYear, d } of years) {
    const counts = variants.get(fiscalYear) ?? new Map<string, number>();
    increment(counts, `${d.end}|${d.start}`, d.input.filings.length);
    variants.set(fiscalYear, counts);
  }
  const table: FiscalYear[] = [];
  for (const [fiscalYear, counts] of variants) {
    const chosen = mostFrequent(counts, (a, b) => a < b) ?? '';
    const [end = '', start = ''] = chosen.split('|');
    table.push({ fiscalYear, start: start as IsoDate, end: end as IsoDate });
  }
  return table.sort((a, b) => (a.end < b.end ? -1 : a.end > b.end ? 1 : 0));
}

/**
 * Rule 3, the conflict test: true when one name covers two different years (a change of year end
 * can give two years ending in one calendar year), or the names do not rise by exactly one.
 */
export function calendarConflicts(
  years: readonly { fiscalYear: number; d: Duration }[],
  table: readonly FiscalYear[],
): boolean {
  const ends = new Map<number, number[]>();
  for (const { fiscalYear, d } of years) {
    ends.set(fiscalYear, [...(ends.get(fiscalYear) ?? []), toDayNumber(d.end)]);
  }
  for (const days of ends.values()) {
    if (spread(days) > DATE_TOLERANCE_DAYS) {
      return true;
    }
  }
  return table.some((year, i) => i > 0 && year.fiscalYear !== (table[i - 1]?.fiscalYear ?? 0) + 1);
}

/**
 * Rule 4: the fiscal year of a sub-year period ending on `end`: one on file whose span holds it
 * (`anchored`), else the one after the latest on file when `end` is within 371 days of its end
 * (`extrapolated`), else null.
 */
export function placeInYear(
  end: IsoDate,
  years: readonly FiscalYear[],
): { year: FiscalYear; basis: LabelBasis } | null {
  for (const year of years) {
    if (year.start <= end && daysBetween(year.end, end) <= DATE_TOLERANCE_DAYS) {
      return { year, basis: 'anchored' };
    }
  }
  const latest = years.at(-1);
  if (latest !== undefined && end > latest.end && daysBetween(latest.end, end) <= 371) {
    const next = { fiscalYear: latest.fiscalYear + 1, start: addDays(latest.end, 1), end };
    return { year: next, basis: 'extrapolated' };
  }
  return null;
}
