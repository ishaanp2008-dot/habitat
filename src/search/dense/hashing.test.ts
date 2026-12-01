import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { toHex } from '../../core/hash.ts';
import { HashingEmbedder } from './hashing.ts';
import { packVector, topK } from './vectors.ts';

const dot = (a: Float32Array, b: Float32Array): number =>
  a.reduce((sum, x, i) => sum + x * (b[i] ?? 0), 0);

describe('HashingEmbedder', () => {
  const embedder = new HashingEmbedder();

  it('gives unit vectors of the stated dimension, one per text in order', async () => {
    const texts = ['escrow account rules', 'appraisal before closing', ''];
    const vectors = await embedder.embed(texts);
    expect(embedder.dim).toBe(384);
    expect(embedder.id).toBe('hashing-v1-384');
    expect(vectors.map((vector) => vector.length)).toEqual([384, 384, 384]);
    expect(dot(vectors[0] ?? new Float32Array(), vectors[0] ?? new Float32Array())).toBeCloseTo(
      1,
      5,
    );
    expect(vectors[2]?.every((x) => x === 0)).toBe(true);
    expect(vectors[1]).toEqual(embedder.embedOne(texts[1] ?? ''));
  });

  it('is deterministic and independent of the rest of the batch', async () => {
    const texts = fc.array(fc.string({ maxLength: 40 }), { minLength: 1, maxLength: 5 });
    await fc.assert(
      fc.asyncProperty(texts, async (batch) => {
        const together = (await new HashingEmbedder().embed(batch)).map((v) => [...v]);
        expect(together).toEqual(batch.map((text) => [...embedder.embedOne(text)]));
      }),
    );
  });

  it('pins the bytes of one vector and ignores case', () => {
    const small = new HashingEmbedder(8);
    const hex = (text: string) => toHex(packVector(small.embedOne(text)));
    expect(hex('escrow')).toBe('a53284bea532043f00000000a532843e000000000000000000000000f84b463f');
    expect(hex('ESCROW')).toBe(hex('escrow'));
  });

  it('ranks a text sharing words above one sharing none', async () => {
    const [query, near, far] = await embedder.embed([
      'escrow account for a mortgage loan',
      'an escrow account holds the loan taxes',
      'money services business registration',
    ]);
    const matrix = new Float32Array(2 * embedder.dim);
    matrix.set(near ?? [], 0);
    matrix.set(far ?? [], embedder.dim);
    expect(
      topK(matrix, embedder.dim, query ?? new Float32Array(), 2).map((hit) => hit.row),
    ).toEqual([0, 1]);
  });

  it('rejects a dimension outside 1 to 4096', () => {
    for (const dim of [0, 4097, 1.5]) {
      expect(() => new HashingEmbedder(dim)).toThrow(RangeError);
    }
  });
});
