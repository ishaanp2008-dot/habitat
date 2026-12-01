import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { roundScore } from '../score.ts';
import { packVector, topK, unpackVector, type VectorHit } from './vectors.ts';

const floats = (values: number[]) => new Float32Array(values);

// Every scanned row, sorted by the documented order: the reference for topK.
function sortAll(matrix: Float32Array, dim: number, query: Float32Array, rows: number[]) {
  return rows
    .map((row) => {
      let sum = 0;
      for (let j = 0; j < dim; j++) {
        sum += (query[j] ?? 0) * (matrix[row * dim + j] ?? 0);
      }
      return { row, score: roundScore(sum) };
    })
    .sort((a, b) => b.score - a.score || a.row - b.row);
}

describe('packVector and unpackVector', () => {
  it('writes little-endian float32 on any host', () => {
    expect([...packVector(floats([1, -2]))]).toEqual([0, 0, 0x80, 0x3f, 0, 0, 0, 0xc0]);
  });

  it('round-trips every float32 bit pattern except NaN payloads', () => {
    fc.assert(
      fc.property(
        fc.array(fc.float({ noNaN: true }), { minLength: 1, maxLength: 64 }),
        (values) => {
          const vector = floats(values);
          const back = unpackVector(packVector(vector));
          expect([...back].map((x) => (Object.is(x, -0) ? '-0' : x))).toEqual(
            [...vector].map((x) => (Object.is(x, -0) ? '-0' : x)),
          );
        },
      ),
    );
  });

  it('reads a blob at an offset into its own memory', () => {
    const packed = packVector(floats([0.5, 0.25]));
    const larger = new Uint8Array(12);
    larger.set(packed, 4);
    const view = larger.subarray(4);
    const vector = unpackVector(view);
    expect([...vector]).toEqual([0.5, 0.25]);
    larger.fill(0);
    expect([...vector]).toEqual([0.5, 0.25]);
  });

  it('rejects a blob that is empty or not whole floats', () => {
    expect(() => unpackVector(new Uint8Array(0))).toThrow(RangeError);
    expect(() => unpackVector(new Uint8Array(6))).toThrow(RangeError);
  });
});

describe('topK', () => {
  const dim = 3;
  const cell = fc.integer({ min: -3, max: 3 }).map((x) => x / 2);
  const problem = fc.integer({ min: 0, max: 12 }).chain((rows) =>
    fc.record({
      matrix: fc.array(cell, { minLength: rows * dim, maxLength: rows * dim }),
      query: fc.array(cell, { minLength: dim, maxLength: dim }),
      k: fc.integer({ min: 0, max: 14 }),
      subset: fc.shuffledSubarray([...Array(rows).keys()]),
      useSubset: fc.boolean(),
    }),
  );

  it('equals sorting every scanned row by (score desc, row) and keeping k', () => {
    fc.assert(
      fc.property(problem, ({ matrix, query, k, subset, useSubset }) => {
        const m = floats(matrix);
        const q = floats(query);
        const rows = useSubset ? subset : [...Array(matrix.length / dim).keys()];
        const expected = sortAll(m, dim, q, rows).slice(0, k);
        expect(topK(m, dim, q, k, useSubset ? subset : undefined)).toEqual(expected);
      }),
    );
  });

  it('breaks equal scores by row and treats differences below six decimals as equal', () => {
    const matrix = floats([0.5, 0, 0.5000001, 0, 0.5, 0, 0.9, 0]);
    const hits: VectorHit[] = topK(matrix, 2, floats([1, 0]), 4, [3, 2, 1, 0]);
    expect(hits).toEqual([
      { row: 3, score: 0.9 },
      { row: 0, score: 0.5 },
      { row: 1, score: 0.5 },
      { row: 2, score: 0.5 },
    ]);
  });

  it('rejects shapes that disagree and bad candidates', () => {
    const matrix = floats([1, 0, 0, 1]);
    const query = floats([1, 0]);
    expect(() => topK(floats([1, 2, 3]), 2, query, 1)).toThrow(RangeError);
    expect(() => topK(matrix, 2, floats([1]), 1)).toThrow(RangeError);
    expect(() => topK(matrix, 0, query, 1)).toThrow(RangeError);
    expect(() => topK(matrix, 2, query, -1)).toThrow(RangeError);
    expect(() => topK(matrix, 2, query, 1, [2])).toThrow(RangeError);
    expect(() => topK(matrix, 2, query, 1, [1, 1])).toThrow(RangeError);
    expect(() => topK(matrix, 2, query, 1, [0.5])).toThrow(RangeError);
  });

  it('rejects a scan that yields a NaN or infinite score instead of ranking it', () => {
    const query = floats([1, 0]);
    expect(() => topK(floats([Number.NaN, 0, 1, 0]), 2, query, 2)).toThrow(RangeError);
    expect(() => topK(floats([1, 0, Infinity, 0]), 2, query, 1)).toThrow(RangeError);
    expect(() => topK(floats([1, 0, 0, 1]), 2, floats([Number.NaN, 0]), 1)).toThrow(RangeError);
    // A non-finite value in a row outside the candidates is never scanned.
    expect(topK(floats([Number.NaN, 0, 1, 0]), 2, query, 1, [1])).toEqual([{ row: 1, score: 1 }]);
  });
});
