import { Buffer } from 'node:buffer';

/** The number of decimals every ranking score is rounded to before it is compared or returned. */
export const SCORE_DECIMALS = 6;

/**
 * `10 ** SCORE_DECIMALS`. The integer ranking key of a score is `floor(score * SCORE_SCALE + 0.5)`;
 * for every score from 1e-6 up to 1e9, `roundScore` returns exactly that key divided by this.
 */
export const SCORE_SCALE = 10 ** SCORE_DECIMALS;

const scale = SCORE_SCALE;

/**
 * `score` rounded to `SCORE_DECIMALS` decimals, halves toward positive infinity. Scores that
 * differ only below that precision compare equal, so their order falls to the id tie-break and
 * does not depend on floating-point noise from summation order or CPU kernels.
 */
export function roundScore(score: number): number {
  const rounded = Math.round(score * scale) / scale;
  // Math.round(-0.4) is -0; one zero keeps equal scores byte-identical when serialized.
  return rounded === 0 ? 0 : rounded;
}

/**
 * Orders two string ids by their UTF-8 bytes: negative, zero or positive. This is the tie-break
 * of every ranking, and it does not depend on locale or on UTF-16 code unit order.
 */
export function compareIds(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}
