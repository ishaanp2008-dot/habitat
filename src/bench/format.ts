/** `digits` of an unsigned integer string with a comma between each group of three. */
export function groupThousands(digits: string): string {
  if (!/^\d+$/.test(digits)) {
    throw new RangeError(`not an unsigned integer: ${digits}`);
  }
  let out = '';
  for (let i = 0; i < digits.length; i++) {
    if (i > 0 && (digits.length - i) % 3 === 0) {
      out += ',';
    }
    out += digits.charAt(i);
  }
  return out;
}

function place(units: bigint, digits: number, group: boolean): string {
  const negative = units < 0n;
  const text = (negative ? -units : units).toString().padStart(digits + 1, '0');
  const whole = text.slice(0, text.length - digits);
  const fraction = text.slice(text.length - digits);
  const head = group ? groupThousands(whole) : whole;
  const body = digits === 0 ? head : `${head}.${fraction}`;
  return negative && /[1-9]/.test(text) ? `-${body}` : body;
}

/**
 * `numerator / denominator` written with exactly `digits` decimals, rounded half away from zero,
 * with thousands grouped when `group` is set. Exact for any integers, and independent of locale.
 * Throws a RangeError for a zero denominator or a negative digit count.
 */
export function formatRatio(
  numerator: bigint,
  denominator: bigint,
  digits: number,
  group = false,
): string {
  if (denominator === 0n || !Number.isSafeInteger(digits) || digits < 0) {
    throw new RangeError('formatRatio needs a non-zero denominator and digits >= 0');
  }
  const negative = numerator < 0n !== denominator < 0n;
  const n = numerator < 0n ? -numerator : numerator;
  const d = denominator < 0n ? -denominator : denominator;
  const scaled = n * 10n ** BigInt(digits);
  let units = scaled / d;
  if ((scaled % d) * 2n >= d) {
    units += 1n;
  }
  return place(negative ? -units : units, digits, group);
}

/**
 * A finite double written with exactly `digits` decimals, rounded half away from zero at the
 * double's exact binary value; `n/a` for NaN or an infinity.
 */
export function formatFixed(value: number, digits: number): string {
  if (!Number.isFinite(value)) {
    return 'n/a';
  }
  // Every finite double is an exact binary fraction; express it as an integer ratio.
  const [mantissa, exponent] = binary(value);
  return exponent >= 0
    ? formatRatio(mantissa * 2n ** BigInt(exponent), 1n, digits)
    : formatRatio(mantissa, 2n ** BigInt(-exponent), digits);
}

function binary(value: number): [bigint, number] {
  if (value === 0) {
    return [0n, 0];
  }
  let exponent = 0;
  let scaled = value;
  while (!Number.isInteger(scaled)) {
    scaled *= 2;
    exponent -= 1;
  }
  return [BigInt(scaled), exponent];
}

/** A share as a percentage with one decimal and a `%` sign: `0.6667` gives `66.7%`. */
export function formatPercent(share: number): string {
  return `${formatFixed(share * 100, 1)}%`;
}

/** Micro-dollars as dollars with `digits` decimals: `1234567` with 4 gives `$1.2346`. */
export function formatMicroUsd(microUsd: bigint, digits: number, per = 1n): string {
  return `$${formatRatio(microUsd, per * 1_000_000n, digits, true)}`;
}

/** Milliseconds as seconds with one decimal: `1250` gives `1.3 s`. */
export function formatSeconds(ms: number): string {
  return `${formatFixed(ms / 1000, 1)} s`;
}
