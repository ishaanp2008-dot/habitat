import type { DateRange } from '../../contracts/store.ts';
import type { FiscalLabel } from '../../contracts/ids.ts';

/** How a fact question picks among the filings that reported a value. */
export type FactVintage = 'latest' | 'first_reported';

const ordinals: readonly string[] = ['first', 'second', 'third', 'fourth'];

function ordinal(quarter: number): string {
  return ordinals[quarter - 1] ?? String(quarter);
}

/** A company as questions name it: its name, CIK and ticker when it has one. */
export function companyPhrase(name: string, cik: number, ticker: string | null): string {
  return ticker === null
    ? `${name} (CIK ${String(cik)})`
    : `${name} (CIK ${String(cik)}, ticker ${ticker})`;
}

/**
 * A fiscal period with its dates: `fiscal year 2023 (2022-09-25 to 2023-09-30)`, `the second
 * quarter of fiscal year 2024 (2023-12-31 to 2024-03-30)`, or for a balance `the end of fiscal year
 * 2023 (2023-09-30)`.
 */
export function periodPhrase(label: FiscalLabel, dates: DateRange): string {
  const year = `fiscal year ${String(label.fiscalYear)}`;
  if (label.periodClass === 'instant') {
    const at = label.quarter === 4 ? year : `the ${ordinal(label.quarter)} quarter of ${year}`;
    return `the end of ${at} (${dates.end})`;
  }
  const span = `(${dates.start ?? dates.end} to ${dates.end})`;
  switch (label.periodClass) {
    case 'FY':
      return `${year} ${span}`;
    case 'Q1':
    case 'Q2':
    case 'Q3':
    case 'Q4':
      return `the ${ordinal(Number(label.periodClass[1]))} quarter of ${year} ${span}`;
    case 'H1':
      return `the first half of ${year} ${span}`;
    case '9M':
      return `the first nine months of ${year} ${span}`;
  }
}

/** The preposition a period phrase takes: `at` the end of a balance date, `for` a duration. */
export function periodPreposition(label: FiscalLabel): string {
  return label.periodClass === 'instant' ? 'at' : 'for';
}

/** The vintage clause of a fact question; `published` is the snapshot's latest filing date. */
export function vintagePhrase(vintage: FactVintage, published: string): string {
  return vintage === 'latest'
    ? `as most recently reported in the XBRL financial data of SEC filings made on or before ${published}`
    : 'as first reported in the XBRL financial data of SEC filings (the earliest filing whose ' +
        'XBRL data reports it)';
}

/** The unit an answer is asked in, as a question states it. */
export function unitPhrase(unit: string): string {
  switch (unit) {
    case 'USD':
      return 'US dollars (USD)';
    case 'USD/shares':
      return 'US dollars per share';
    case 'shares':
      return 'shares';
    default:
      return unit;
  }
}

/** A metric as questions name it: its plain label and the XBRL concept it was read from. */
export function metricPhrase(label: string, concept: string): string {
  return `${label.charAt(0).toLowerCase()}${label.slice(1)} (XBRL concept ${concept})`;
}
