import type { Decimal } from '../contracts/ids.ts';
import type { ChangeClass, ValueChanges } from '../contracts/store.ts';
import {
  absDecimal,
  approxRatio,
  compareDecimals,
  isPowerOfThousandRatio,
  isRoundingOf,
  isZero,
  significantDigits,
} from '../core/decimal.ts';

const splitTolerance = '0.02' as Decimal;
const smallestSplit = 2;
const largestSplit = 100;
// A value with one significant digit "rounds" to almost anything near it (0.45 to 0.5, 2.4 billion
// to 2 billion), so a rounding needs at least two significant digits on its less precise side.
const roundingFloor = 2;

/**
 * Whether `a` and `b` are non-zero, have the same sign, and the larger magnitude divided by the
 * smaller is within 2% of an integer from 2 to 100: the signature of a value restated after a
 * stock split.
 */
export function isSplitRatio(a: Decimal, b: Decimal): boolean {
  if (isZero(a) || isZero(b) || a.startsWith('-') !== b.startsWith('-')) {
    return false;
  }
  const x = absDecimal(a);
  const y = absDecimal(b);
  const [larger, smaller] = compareDecimals(x, y) >= 0 ? [x, y] : [y, x];
  for (let factor = smallestSplit; factor <= largestSplit; factor++) {
    if (approxRatio(larger, smaller, String(factor) as Decimal, splitTolerance)) {
      return true;
    }
  }
  return false;
}

/**
 * How `next` relates to the current head `head` of a group in `unit`, testing the classes in the
 * contract's order: `confirmed`, `rounding` (one equals the other rounded, and the one with fewer
 * significant digits has at least two), `rescaled` (a power-of-thousand ratio, or a split ratio
 * when the unit counts shares, `USD/shares` included), then `changed`.
 */
export function classifyChange(
  head: Decimal,
  next: Decimal,
  unit: string,
): Exclude<ChangeClass, 'first'> {
  if (head === next) {
    return 'confirmed';
  }
  const fewer = Math.min(significantDigits(head), significantDigits(next));
  if (fewer >= roundingFloor && isRoundingOf(head, next)) {
    return 'rounding';
  }
  if (isPowerOfThousandRatio(head, next) || (unit.includes('shares') && isSplitRatio(head, next))) {
    return 'rescaled';
  }
  return 'changed';
}

/** One step of a fold: the class of the value read and the index of the head after it. */
export interface FoldStep {
  readonly class: ChangeClass;
  readonly head: number;
}

/**
 * Folds a group's values in read order. The first value is `first` and the head. A `confirmed`
 * value leaves the head; a `rounding` value becomes the head only when it has more significant
 * digits; `rescaled` and `changed` values always become the head. Returns one step per value.
 */
export function foldValues(values: readonly Decimal[], unit: string): FoldStep[] {
  const steps: FoldStep[] = [];
  let head = -1;
  values.forEach((value, index) => {
    const current = values[head];
    if (current === undefined) {
      head = index;
      steps.push({ class: 'first', head });
      return;
    }
    const kind = classifyChange(current, value, unit);
    const moves =
      kind === 'rescaled' ||
      kind === 'changed' ||
      (kind === 'rounding' && significantDigits(value) > significantDigits(current));
    if (moves) {
      head = index;
    }
    steps.push({ class: kind, head });
  });
  return steps;
}

/** The number of steps in each class after the first. */
export function countChanges(steps: readonly FoldStep[]): ValueChanges {
  const counts = { confirmed: 0, rounding: 0, rescaled: 0, changed: 0 };
  for (const step of steps) {
    if (step.class !== 'first') {
      counts[step.class] += 1;
    }
  }
  return counts;
}
