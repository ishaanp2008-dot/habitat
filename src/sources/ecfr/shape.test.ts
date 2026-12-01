import { describe, expect, it } from 'vitest';
import { readShape, ShapeFailure } from './shape.ts';

describe('readShape', () => {
  it('returns the value of a reader that succeeds', () => {
    expect(readShape('doc', () => 7)).toEqual({ ok: true, value: 7 });
  });

  it('turns a shape failure into E_SOURCE_SHAPE naming the document and path', () => {
    const result = readShape('eCFR titles.json', () => {
      throw new ShapeFailure('$.meta', 'expected an object');
    });
    expect(!result.ok && result.error.code).toBe('E_SOURCE_SHAPE');
    expect(!result.ok && result.error.message).toMatch(
      /^eCFR titles\.json at \$\.meta: expected an object\./,
    );
  });

  it('rethrows anything that is not a shape failure, since that is a bug, not bad input', () => {
    expect(() =>
      readShape('doc', () => {
        throw new TypeError('bug');
      }),
    ).toThrow(TypeError);
  });
});
