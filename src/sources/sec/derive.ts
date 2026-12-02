import type { DerivedFrom, FactInput } from '../../contracts/envelope.ts';
import type { Decimal, IsoDate } from '../../contracts/ids.ts';
import { addDays, daysBetween } from '../../core/date.ts';
import { subtractDecimals } from '../../core/decimal.ts';
import { DATE_TOLERANCE_DAYS } from './fiscal-calendar.ts';

/** A quarter computed as the difference of two filed values of one fiscal year. */
export interface DerivedQuarter {
  readonly periodClass: 'Q2' | 'Q3' | 'Q4';
  /** The day after the subtrahend's end. */
  readonly start: IsoDate;
  /** The minuend's end. */
  readonly end: IsoDate;
  /** `minuend - subtrahend`, exact. */
  readonly value: Decimal;
  readonly derivedFrom: DerivedFrom;
}

const rules = [
  { quarter: 'Q2', minuend: 'H1', subtrahend: 'Q1', op: 'h1_minus_q1' },
  { quarter: 'Q3', minuend: '9M', subtrahend: 'H1', op: '9m_minus_h1' },
  { quarter: 'Q4', minuend: 'FY', subtrahend: '9M', op: 'fy_minus_9m' },
] as const;

/** Whether a unit is a bare currency code such as `USD`: the only unit a quarter is derived in. */
export function isCurrencyUnit(unit: string): boolean {
  return /^[A-Z]{3}$/.test(unit);
}

/**
 * The quarters of one fiscal year that can be derived from the heads given, all read at one
 * knowledge bound for one company, concept and unit: `Q2 = H1 - Q1`, `Q3 = 9M - H1` and
 * `Q4 = FY - 9M`, subtracting exact decimals. A quarter is derived only when no head of that
 * quarter is given, both inputs are given, they start within 7 days of each other and the
 * subtrahend ends before the minuend. Heads of one fiscal year hold at most one per class, so
 * when two heads share a class nothing is derived. Nothing is derived in a unit that is not a
 * currency code, so per-share values and share counts never are. Each result names its operation
 * and carries both inputs, minuend first.
 */
export function deriveQuarters(heads: readonly FactInput[], unit: string): DerivedQuarter[] {
  const byClass = new Map(heads.map((head) => [head.periodClass, head]));
  if (!isCurrencyUnit(unit) || byClass.size !== heads.length) {
    return [];
  }
  const derived: DerivedQuarter[] = [];
  for (const rule of rules) {
    const minuend = byClass.get(rule.minuend);
    const subtrahend = byClass.get(rule.subtrahend);
    if (byClass.has(rule.quarter) || minuend === undefined || subtrahend === undefined) {
      continue;
    }
    const aligned = Math.abs(daysBetween(minuend.start, subtrahend.start)) <= DATE_TOLERANCE_DAYS;
    if (!aligned || subtrahend.end >= minuend.end) {
      continue;
    }
    derived.push({
      periodClass: rule.quarter,
      start: addDays(subtrahend.end, 1),
      end: minuend.end,
      value: subtractDecimals(minuend.value, subtrahend.value),
      derivedFrom: { op: rule.op, inputs: [minuend, subtrahend] },
    });
  }
  return derived;
}
