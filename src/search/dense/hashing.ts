import type { Embedder } from './embedder.ts';

const tokenPattern = /[\p{L}\p{N}]+/gu;

// 32-bit FNV-1a over UTF-16 code units: fixed by its published constants, so the vectors are the
// same on every platform and version.
function fnv1a(text: string, seed: number): number {
  let hash = (0x811c9dc5 ^ seed) >>> 0;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

function features(text: string): string[] {
  const words = text.toLowerCase().match(tokenPattern) ?? [];
  const out: string[] = [];
  for (const word of words) {
    out.push(`w:${word}`);
    const padded = `^${word}$`;
    for (let i = 0; i + 3 <= padded.length; i++) {
      out.push(`t:${padded.slice(i, i + 3)}`);
    }
  }
  return out;
}

/**
 * A deterministic embedder for tests: lower-cased words and their character trigrams are hashed
 * into `dim` signed buckets and the vector is scaled to unit length. Texts that share words or word
 * fragments score higher than texts that share none. A text with no letters or digits gives the
 * zero vector. It knows nothing about meaning, so it never stands in for the real model in a
 * measurement; without a model, search is lexical only.
 */
export class HashingEmbedder implements Embedder {
  readonly id: string;
  readonly dim: number;

  /** Throws a RangeError unless `dim` is an integer from 1 to 4096. */
  constructor(dim = 384) {
    if (!Number.isInteger(dim) || dim < 1 || dim > 4096) {
      throw new RangeError(`dimension must be an integer from 1 to 4096: ${String(dim)}`);
    }
    this.dim = dim;
    this.id = `hashing-v1-${String(dim)}`;
  }

  /** The vector of one text; the same text always gives the same bytes. */
  embedOne(text: string): Float32Array {
    const sums = new Float64Array(this.dim);
    for (const feature of features(text)) {
      const bucket = fnv1a(feature, 0) % this.dim;
      const sign = (fnv1a(feature, 0x5bd1e995) & 1) === 0 ? 1 : -1;
      sums[bucket] = (sums[bucket] ?? 0) + sign;
    }
    let norm = 0;
    for (const value of sums) {
      norm += value * value;
    }
    const vector = new Float32Array(this.dim);
    if (norm > 0) {
      const scale = 1 / Math.sqrt(norm);
      for (let i = 0; i < this.dim; i++) {
        vector[i] = (sums[i] ?? 0) * scale;
      }
    }
    return vector;
  }

  /** Resolves to one vector per text, in input order. */
  embed(texts: readonly string[]): Promise<Float32Array[]> {
    return Promise.resolve(texts.map((text) => this.embedOne(text)));
  }
}
