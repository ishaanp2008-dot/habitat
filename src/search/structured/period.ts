import type { DurationClass, IsoDate } from '../../contracts/ids.ts';
import { parseIsoDate } from '../../core/date.ts';

/**
 * A period as asked for. `label`: a fiscal period, the year always the company's fiscal year.
 * `date`: the balance at an instant on (or within 7 days of) that date. `latest`: the latest
 * fiscal year, or the latest balance date, with a value at the knowledge bound.
 */
export type PeriodSpec =
  | {
      readonly kind: 'label';
      readonly fiscalYear: number;
      readonly periodClass: DurationClass;
    }
  | { readonly kind: 'date'; readonly date: IsoDate }
  | { readonly kind: 'latest' };

const year = '(\\d{4})';
const fiscalYear = `(?:fy ?)?${year}`;
const patterns: readonly (readonly [RegExp, (match: RegExpExecArray) => DurationClass])[] = [
  [new RegExp(`^(?:fy ?|fiscal (?:year )?)${year}$`), () => 'FY'],
  [new RegExp(`^q([1-4]) ${fiscalYear}$`), (m) => `Q${m[1] ?? ''}` as DurationClass],
  [new RegExp(`^h1 ${fiscalYear}$`), () => 'H1'],
  [new RegExp(`^9m ${fiscalYear}$`), () => '9M'],
];

/**
 * Parses a period, ignoring case and runs of spaces. The grammar is small and whole-string:
 * `FY2023`, `FY 2023`, `fiscal 2023`, `fiscal year 2023`; `Q2 2024`, `Q2 FY2024`; `H1 2024`;
 * `9M 2024`; a calendar date `2023-09-30`; `latest`. Every year is a fiscal year. Anything else is
 * undefined, so a caller can tell a period from other words.
 */
export function parsePeriod(text: string): PeriodSpec | undefined {
  const input = text.trim().toLowerCase().replace(/\s+/g, ' ');
  if (input === 'latest') {
    return { kind: 'latest' };
  }
  const date = parseIsoDate(input);
  if (date.ok) {
    return { kind: 'date', date: date.value };
  }
  for (const [pattern, periodClass] of patterns) {
    const match = pattern.exec(input);
    if (match !== null) {
      return { kind: 'label', fiscalYear: Number(match.at(-1)), periodClass: periodClass(match) };
    }
  }
  return undefined;
}

/** The text of a fiscal label as answers write it: `FY2023`, `Q2 FY2024`, `H1 FY2024`, `9M FY2024`. */
export function labelText(fiscalYearOf: number, periodClass: DurationClass): string {
  const fy = `FY${String(fiscalYearOf)}`;
  return periodClass === 'FY' ? fy : `${periodClass} ${fy}`;
}
