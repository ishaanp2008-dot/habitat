import {
  absDecimal,
  addDecimals,
  compareDecimals,
  isZero,
  multiplyDecimals,
  parseDecimal,
  subtractDecimals,
  type Decimal,
} from '../../core/decimal.ts';

/** Places a percent change is stated to in a task's gold. */
export const PERCENT_PLACES = 2;

/** How many tolerances apart the first and latest values of a point-in-time task must be. */
export const POINT_IN_TIME_SEPARATION = '5' as Decimal;

function decimal(text: string): Decimal {
  const parsed = parseDecimal(text);
  if (!parsed.ok) {
    throw new Error(`not a decimal: ${text}`);
  }
  return parsed.value;
}

/** A decimal as an integer and a power of ten: value = units * 10^exponent. */
interface Scaled {
  readonly units: bigint;
  readonly exponent: number;
}

function scaled(value: Decimal): Scaled {
  const negative = value.startsWith('-');
  const text = negative ? value.slice(1) : value;
  const [integer = '0', fraction = ''] = text.split('.');
  const units = BigInt(`${integer}${fraction}`);
  return { units: negative ? -units : units, exponent: -fraction.length };
}

// The values as integers over one common power of ten.
function common(values: readonly Decimal[]): bigint[] {
  const all = values.map(scaled);
  const exponent = Math.min(...all.map((value) => value.exponent));
  return all.map((value) => value.units * 10n ** BigInt(value.exponent - exponent));
}

function abs(value: bigint): bigint {
  return value < 0n ? -value : value;
}

// The quotient rounded half away from zero.
function roundDivide(numerator: bigint, denominator: bigint): bigint {
  const negative = numerator < 0n !== denominator < 0n;
  const n = abs(numerator);
  const d = abs(denominator);
  const q = (2n * n + d) / (2n * d);
  return negative ? -q : q;
}

// The quotient rounded up for positive values.
function ceilDivide(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator - 1n) / denominator;
}

function fromPlaces(units: bigint, places: number): Decimal {
  return decimal(`${units.toString()}e-${String(places)}`);
}

/**
 * The tolerance of a reported value: half a unit in its last significant place, where that place
 * is the last non-zero digit but never coarser than the third significant digit. So 383285000000
 * gets 500000 (it reads as millions), 6.13 gets 0.005, and the round 2000000000 gets 5000000
 * rather than 500000000. Zero has no last significant place and gets 0.
 */
export function valueTolerance(value: Decimal): Decimal {
  if (isZero(value)) {
    return '0' as Decimal;
  }
  const { units, exponent } = scaled(absDecimal(value));
  const digits = units.toString();
  const trailing = digits.length - digits.replace(/0+$/, '').length;
  const last = exponent + trailing;
  const leading = exponent + digits.length - 1;
  const place = Math.min(last, leading - 2);
  return decimal(`5e${String(place - 1)}`);
}

/**
 * The precision a question states for a value whose tolerance is `valueTolerance(value)`: twice
 * the tolerance, a power of ten (500000 gives 1000000, 0.005 gives 0.01). The value itself is
 * always a multiple of it.
 */
export function valuePrecision(tolerance: Decimal): Decimal {
  return multiplyDecimals(tolerance, decimal('2'));
}

/** The tolerance of `a - b`: the sum of the inputs' tolerances. */
export function differenceTolerance(toleranceA: Decimal, toleranceB: Decimal): Decimal {
  return addDecimals(toleranceA, toleranceB);
}

/**
 * The percent change from `from` to `to`, `100 * (to - from) / from`, rounded half away from zero
 * to `PERCENT_PLACES` places. Throws a RangeError when `from` is zero.
 */
export function percentChange(from: Decimal, to: Decimal): Decimal {
  const [a = 0n, b = 0n] = common([from, to]);
  if (a === 0n) {
    throw new RangeError('a percent change from zero is undefined');
  }
  const scale = 10n ** BigInt(PERCENT_PLACES);
  return fromPlaces(roundDivide((b - a) * 100n * scale, a), PERCENT_PLACES);
}

/**
 * The tolerance of `percentChange(from, to)` in percentage points, derived from the inputs'
 * tolerances: the first-order bound `100 * (toleranceTo * |from| + |to| * toleranceFrom) / from^2`
 * rounded up to `PERCENT_PLACES` places, plus one unit in the last place, which covers the gold's
 * rounding and an answer rounded to the same places. Throws a RangeError when `from` is zero.
 */
export function percentTolerance(
  from: Decimal,
  toleranceFrom: Decimal,
  to: Decimal,
  toleranceTo: Decimal,
): Decimal {
  const [a = 0n, ta = 0n, b = 0n, tb = 0n] = common([from, toleranceFrom, to, toleranceTo]);
  if (a === 0n) {
    throw new RangeError('a percent change from zero is undefined');
  }
  const scale = 10n ** BigInt(PERCENT_PLACES);
  const bound = ceilDivide((tb * abs(a) + abs(b) * ta) * 100n * scale, a * a);
  return fromPlaces(bound + 1n, PERCENT_PLACES);
}

/** Whether `first` and `latest` differ by at least `POINT_IN_TIME_SEPARATION` tolerances. */
export function farApart(first: Decimal, latest: Decimal, tolerance: Decimal): boolean {
  const gap = absDecimal(subtractDecimals(first, latest));
  return compareDecimals(gap, multiplyDecimals(tolerance, POINT_IN_TIME_SEPARATION)) >= 0;
}
