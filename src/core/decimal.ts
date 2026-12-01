import { err, ok, type Result } from './result.ts';

declare const decimalBrand: unique symbol;

/**
 * An exact decimal number in canonical form: `0`, or an optional `-`, an integer part with no
 * leading zeros (`0` when the magnitude is below one), and an optional `.` followed by digits that
 * do not end in `0`. There is no exponent, no `+` and no negative zero, so one value has exactly
 * one spelling and string equality is numeric equality. Only this module produces one.
 */
export type Decimal = string & { readonly [decimalBrand]: true };

/** Why a number text was rejected. */
export type DecimalErrorCode = 'decimal_malformed' | 'decimal_too_long';

/** A rejected number text, with the input that caused it. */
export interface DecimalError {
  readonly code: DecimalErrorCode;
  readonly input: string;
}

/**
 * The most digits a `Decimal` may hold, counting the integer part and the fraction (a lone leading
 * `0` is not counted). Inputs with more digits than this, or whose expanded value would need more,
 * are rejected, so an exponent such as `1e999999` cannot make the parser build an enormous string.
 */
export const MAX_DECIMAL_DIGITS = 1024;

const jsonNumberPattern = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;

// A value is units / 10^scale with scale >= 0. Every operation works on this pair with BigInt, so
// no value ever passes through a float.
interface Scaled {
  readonly units: bigint;
  readonly scale: number;
}

const ten = 10n;

function pow10(exponent: number): bigint {
  return ten ** BigInt(exponent);
}

function toScaled(value: Decimal): Scaled {
  const point = value.indexOf('.');
  if (point === -1) {
    return { units: BigInt(value), scale: 0 };
  }
  return {
    units: BigInt(value.slice(0, point) + value.slice(point + 1)),
    scale: value.length - point - 1,
  };
}

function fromScaled(units: bigint, scale: number): Decimal {
  let u = units;
  let s = scale;
  while (s > 0 && u % ten === 0n) {
    u /= ten;
    s -= 1;
  }
  if (u === 0n) {
    return '0' as Decimal;
  }
  const negative = u < 0n;
  const digits = (negative ? -u : u).toString();
  const sign = negative ? '-' : '';
  if (s === 0) {
    return `${sign}${digits}` as Decimal;
  }
  const padded = digits.padStart(s + 1, '0');
  const cut = padded.length - s;
  return `${sign}${padded.slice(0, cut)}.${padded.slice(cut)}` as Decimal;
}

function align(a: Decimal, b: Decimal): readonly [bigint, bigint, number] {
  const x = toScaled(a);
  const y = toScaled(b);
  const scale = Math.max(x.scale, y.scale);
  return [x.units * pow10(scale - x.scale), y.units * pow10(scale - y.scale), scale];
}

/**
 * Parses any JSON number text into its canonical `Decimal`, exactly. Exponents are applied by
 * moving the decimal point, so `1E+3` gives `1000`, `1.0e-4` gives `0.0001`, `-0` and `-0.0` give
 * `0`, `0.10` gives `0.1` and `9007199254740993` is unchanged. Rejects text that is not a JSON
 * number (including surrounding whitespace, a leading `+` and leading zeros) as
 * `decimal_malformed`, and values with more than `MAX_DECIMAL_DIGITS` digits as
 * `decimal_too_long`.
 */
export function parseDecimal(input: string): Result<Decimal, DecimalError> {
  const match = jsonNumberPattern.exec(input);
  if (match === null) {
    return err({ code: 'decimal_malformed', input });
  }
  const [, sign = '', integer = '', fraction = '', exponentText = '0'] = match;
  const digits = integer + fraction;
  // An exponent this long cannot produce a value within the digit limit unless the digits are all
  // zero; checking the text first keeps Number() exact.
  if (digits.length > MAX_DECIMAL_DIGITS || exponentText.replace(/^[+-]?0*/, '').length > 6) {
    return /^0+$/.test(digits) ? ok('0' as Decimal) : err({ code: 'decimal_too_long', input });
  }
  let units = BigInt(digits);
  if (units === 0n) {
    return ok('0' as Decimal);
  }
  const significant = units.toString().length;
  let scale = fraction.length - Number(exponentText);
  // The canonical value has max(significant digits + trailing integer zeros, scale) digits.
  const width = scale >= 0 ? Math.max(significant, scale) : significant - scale;
  if (width > MAX_DECIMAL_DIGITS) {
    return err({ code: 'decimal_too_long', input });
  }
  if (scale < 0) {
    units *= pow10(-scale);
    scale = 0;
  }
  return ok(fromScaled(sign === '-' ? -units : units, scale));
}

/** Orders two decimals by value: negative if `a` is smaller, zero if equal, positive if larger. */
export function compareDecimals(a: Decimal, b: Decimal): -1 | 0 | 1 {
  const [x, y] = align(a, b);
  return x < y ? -1 : x > y ? 1 : 0;
}

/** The exact sum `a + b`. */
export function addDecimals(a: Decimal, b: Decimal): Decimal {
  const [x, y, scale] = align(a, b);
  return fromScaled(x + y, scale);
}

/** The exact difference `a - b`. */
export function subtractDecimals(a: Decimal, b: Decimal): Decimal {
  const [x, y, scale] = align(a, b);
  return fromScaled(x - y, scale);
}

/** The exact product `a * b`. */
export function multiplyDecimals(a: Decimal, b: Decimal): Decimal {
  const x = toScaled(a);
  const y = toScaled(b);
  return fromScaled(x.units * y.units, x.scale + y.scale);
}

/** The value with its sign reversed. The negation of `0` is `0`. */
export function negateDecimal(value: Decimal): Decimal {
  if (value === '0') {
    return value;
  }
  return (value.startsWith('-') ? value.slice(1) : `-${value}`) as Decimal;
}

/** The magnitude of `value`. */
export function absDecimal(value: Decimal): Decimal {
  return (value.startsWith('-') ? value.slice(1) : value) as Decimal;
}

/** Whether `value` is zero. */
export function isZero(value: Decimal): boolean {
  return value === '0';
}

/**
 * The number of significant digits: digits from the first non-zero one to the last non-zero one
 * in an integer, or to the end of the fraction otherwise. Trailing zeros of an integer are not
 * significant, so `2100000000` has 2, `100.5` has 4, `0.0012` has 2 and `0` has 0.
 */
export function significantDigits(value: Decimal): number {
  if (value === '0') {
    return 0;
  }
  const digits = absDecimal(value).replace('.', '').replace(/^0+/, '');
  return value.includes('.') ? digits.length : digits.replace(/0+$/, '').length;
}

/**
 * `value` rounded half away from zero to `digits` significant digits. A value with no more than
 * `digits` significant digits is returned unchanged. Rounding can carry into a new leading digit:
 * `9.96` to 2 digits is `10`. Throws a RangeError unless `digits` is a positive safe integer.
 */
export function roundToSignificant(value: Decimal, digits: number): Decimal {
  if (!Number.isSafeInteger(digits) || digits < 1) {
    throw new RangeError(`significant digits must be a positive integer: ${String(digits)}`);
  }
  const { units, scale } = toScaled(value);
  const magnitude = units < 0n ? -units : units;
  const drop = magnitude.toString().length - digits;
  if (drop <= 0) {
    return value;
  }
  const unit = pow10(drop);
  let kept = magnitude / unit;
  if ((magnitude % unit) * 2n >= unit) {
    kept += 1n;
  }
  const rounded = kept * unit;
  return fromScaled(units < 0n ? -rounded : rounded, scale);
}

/**
 * Whether `a` and `b` differ and the one with fewer significant digits equals the other rounded
 * half away from zero to that many digits. Symmetric. False for equal values, for two values with
 * the same number of significant digits, and whenever either is zero.
 */
export function isRoundingOf(a: Decimal, b: Decimal): boolean {
  const da = significantDigits(a);
  const db = significantDigits(b);
  if (a === b || da === 0 || db === 0 || da === db) {
    return false;
  }
  return da < db ? roundToSignificant(b, da) === a : roundToSignificant(a, db) === b;
}

/**
 * Whether `numerator / denominator` is within `tolerance` of `target`, relative to the target:
 * `|n / d - target| <= tolerance * |target|`. Decided exactly as
 * `|n - target * d| <= tolerance * |target * d|`, never with floats. False when the denominator
 * is zero.
 */
export function approxRatio(
  numerator: Decimal,
  denominator: Decimal,
  target: Decimal,
  tolerance: Decimal,
): boolean {
  if (isZero(denominator)) {
    return false;
  }
  const expected = multiplyDecimals(target, denominator);
  const distance = absDecimal(subtractDecimals(numerator, expected));
  const allowed = multiplyDecimals(tolerance, absDecimal(expected));
  return compareDecimals(distance, allowed) <= 0;
}

const thousandPowers = ['1000', '1000000', '1000000000'] as Decimal[];
const thousandTolerance = '0.005' as Decimal;

/**
 * Whether `a` and `b` are non-zero, have the same sign, and the larger magnitude divided by the
 * smaller is within 0.5% of 1,000, 1,000,000 or 1,000,000,000: the signature of one value
 * reported in a different scale (units versus thousands or millions).
 */
export function isPowerOfThousandRatio(a: Decimal, b: Decimal): boolean {
  if (isZero(a) || isZero(b) || a.startsWith('-') !== b.startsWith('-')) {
    return false;
  }
  const x = absDecimal(a);
  const y = absDecimal(b);
  const [larger, smaller] = compareDecimals(x, y) >= 0 ? [x, y] : [y, x];
  return thousandPowers.some((power) => approxRatio(larger, smaller, power, thousandTolerance));
}
