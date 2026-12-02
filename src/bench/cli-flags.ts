import { ARM_NAMES, type ArmName } from '../contracts/bench.ts';
import type { HabitatError } from '../contracts/errors.ts';
import { multiplyDecimals, parseDecimal, type Decimal } from '../core/decimal.ts';
import { err, ok, type Result } from '../core/result.ts';
import type { FetchContentTokens } from '../agent/arms.ts';

/** An `E_BAD_INPUT` error whose message starts with its code. */
export function badInput(message: string): HabitatError {
  return { code: 'E_BAD_INPUT', message: `E_BAD_INPUT: ${message}` };
}

/** A whole number of at least `min` from a flag, `fallback` when absent, or an error naming the flag. */
export function intFlag(
  value: string | undefined,
  name: string,
  fallback: number,
  min = 1,
): Result<number, string> {
  if (value === undefined) {
    return ok(fallback);
  }
  const n = Number(value);
  return /^\d+$/.test(value) && Number.isSafeInteger(n) && n >= min
    ? ok(n)
    : err(`--${name} must be a whole number of at least ${String(min)}, got ${value}`);
}

/** An amount in US dollars (`5`, `2.50`) as whole micro-dollars, more than zero. */
export function budgetMicroUsd(text: string): Result<number, string> {
  const parsed = parseDecimal(text);
  if (!parsed.ok) {
    return err(`--budget must be an amount in US dollars such as 5 or 2.50, got ${text}`);
  }
  if (parsed.value.startsWith('-')) {
    return err(`--budget must be more than zero, got ${text}`);
  }
  const micro = multiplyDecimals(parsed.value, '1000000' as Decimal);
  const n = Number(micro);
  return /^\d+$/.test(micro) && Number.isSafeInteger(n) && n > 0
    ? ok(n)
    : err(`--budget must be more than zero with at most six decimals, got ${text}`);
}

/** Comma-separated distinct arm names; every arm when absent. */
export function armsFlag(text: string | undefined): Result<ArmName[], string> {
  const names = (text ?? ARM_NAMES.join(',')).split(',').map((name) => name.trim());
  const arms: ArmName[] = [];
  for (const name of names) {
    const arm = ARM_NAMES.find((known) => known === name);
    if (arm === undefined || arms.includes(arm)) {
      return err(`--arms takes distinct names from ${ARM_NAMES.join(', ')}, got ${text ?? ''}`);
    }
    arms.push(arm);
  }
  return ok(arms);
}

/** The browse arm's `max_content_tokens`: 20000, 50000 or 100000; 50000 when absent. */
export function fetchTokensFlag(text: string | undefined): Result<FetchContentTokens, string> {
  const value = text ?? '50000';
  return value === '20000' || value === '50000' || value === '100000'
    ? ok(Number(value) as FetchContentTokens)
    : err(`--fetch-tokens must be 20000, 50000 or 100000, got ${value}`);
}
