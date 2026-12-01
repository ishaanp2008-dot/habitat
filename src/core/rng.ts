import { sha256 } from './hash.ts';

const two32 = 2 ** 32;

function rotl(x: number, k: number): number {
  return ((x << k) | (x >>> (32 - k))) >>> 0;
}

// The splitmix32 output function applied to `state + golden`: spreads any 32-bit input over all
// 32 output bits.
function splitmix32(state: number): number {
  let z = (state + 0x9e3779b9) | 0;
  z = Math.imul(z ^ (z >>> 16), 0x21f0aaad);
  z = Math.imul(z ^ (z >>> 15), 0x735a2d97);
  return (z ^ (z >>> 15)) >>> 0;
}

/** A seed: any string, or a safe integer, which seeds exactly as its decimal string does. */
export type Seed = string | number;

function seedKey(seed: Seed): string {
  if (typeof seed === 'number') {
    if (!Number.isSafeInteger(seed)) {
      throw new RangeError(`integer seed must be a safe integer: ${String(seed)}`);
    }
    return String(seed);
  }
  return seed;
}

function stateFromKey(key: string): [number, number, number, number] {
  // SHA-256 turns a seed of any length into 128 well-mixed bits, so distinct seeds do not share a
  // 32-bit bottleneck; splitmix32 then decorrelates the four words.
  const digest = sha256(new TextEncoder().encode(key));
  const view = new DataView(digest.buffer, digest.byteOffset, digest.byteLength);
  const words: [number, number, number, number] = [
    splitmix32(view.getUint32(0)),
    splitmix32(view.getUint32(4)),
    splitmix32(view.getUint32(8)),
    splitmix32(view.getUint32(12)),
  ];
  // xoshiro must not start from all zeros; this happens for no known seed.
  if (words.every((word) => word === 0)) {
    words[0] = 1;
  }
  return words;
}

/**
 * A deterministic pseudo-random generator (xoshiro128**). The same seed always gives the same
 * sequence on every platform. It is for reproducible sampling, never for anything secret.
 */
export class Rng {
  readonly #key: string;
  #s0: number;
  #s1: number;
  #s2: number;
  #s3: number;

  /**
   * Builds a generator from a raw 128-bit state and the key that names it for `fork`. Prefer
   * `createRng`; this exists so the core algorithm can be checked against a reference.
   * Throws a RangeError unless the state is four uint32 words, not all zero.
   */
  constructor(state: readonly [number, number, number, number], key: string) {
    const valid = state.every((word) => Number.isInteger(word) && word >= 0 && word < two32);
    if (!valid || state.every((word) => word === 0)) {
      throw new RangeError('state must be four uint32 words, not all zero');
    }
    [this.#s0, this.#s1, this.#s2, this.#s3] = state;
    this.#key = key;
  }

  /** The next value, a uint32 from 0 to 2^32 - 1. */
  next(): number {
    const result = Math.imul(rotl(Math.imul(this.#s1, 5) >>> 0, 7), 9) >>> 0;
    const t = (this.#s1 << 9) >>> 0;
    this.#s2 = (this.#s2 ^ this.#s0) >>> 0;
    this.#s3 = (this.#s3 ^ this.#s1) >>> 0;
    this.#s1 = (this.#s1 ^ this.#s2) >>> 0;
    this.#s0 = (this.#s0 ^ this.#s3) >>> 0;
    this.#s2 = (this.#s2 ^ t) >>> 0;
    this.#s3 = rotl(this.#s3, 11);
    return result;
  }

  /** A float in [0, 1) with 53 random bits, built from two draws. */
  float(): number {
    const high = this.next() >>> 5;
    const low = this.next() >>> 6;
    return (high * 2 ** 26 + low) / 2 ** 53;
  }

  /**
   * An integer from `lo` to `hi` inclusive, every value equally likely: draws that would bias the
   * result are rejected and redrawn. Throws a RangeError unless both are safe integers with
   * `lo <= hi` and at most 2^32 values between them.
   */
  int(lo: number, hi: number): number {
    if (!Number.isSafeInteger(lo) || !Number.isSafeInteger(hi) || lo > hi || hi - lo >= two32) {
      throw new RangeError(`bad range: ${String(lo)}..${String(hi)}`);
    }
    const span = hi - lo + 1;
    const limit = two32 - (two32 % span);
    let draw = this.next();
    while (draw >= limit) {
      draw = this.next();
    }
    return lo + (draw % span);
  }

  /** A new array with the items of `items` in uniformly random order (Fisher-Yates). */
  shuffle<T>(items: readonly T[]): T[] {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i--) {
      const j = this.int(0, i);
      [out[i], out[j]] = [out[j] as T, out[i] as T];
    }
    return out;
  }

  /**
   * `count` distinct positions of `items`, chosen uniformly without replacement, in random order.
   * Throws a RangeError unless `count` is an integer from 0 to `items.length`.
   */
  sample<T>(items: readonly T[], count: number): T[] {
    if (!Number.isInteger(count) || count < 0 || count > items.length) {
      throw new RangeError(`cannot sample ${String(count)} of ${String(items.length)} items`);
    }
    const out = [...items];
    for (let i = 0; i < count; i++) {
      const j = this.int(i, out.length - 1);
      [out[i], out[j]] = [out[j] as T, out[i] as T];
    }
    return out.slice(0, count);
  }

  /**
   * An independent generator named by `label`. It depends only on this generator's seed and the
   * label, not on how many values have been drawn, so forks are reproducible in any order.
   */
  fork(label: string): Rng {
    return createRng(JSON.stringify([this.#key, label]));
  }
}

/**
 * A generator seeded from `seed`. The seed is hashed with SHA-256 into a 128-bit state, so every
 * distinct seed gives a distinct stream. Throws a RangeError for a number that is not a safe
 * integer.
 */
export function createRng(seed: Seed): Rng {
  const key = seedKey(seed);
  return new Rng(stateFromKey(key), key);
}
