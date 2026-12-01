import { describe, expect, it } from 'vitest';
import { andThen, err, map, ok, unwrapOr, type Result } from './result.ts';

const half = (n: number): Result<number, 'odd'> => (n % 2 === 0 ? ok(n / 2) : err('odd'));

describe('Result', () => {
  it('ok and err are distinguished by the ok field alone', () => {
    expect(ok(1)).toEqual({ ok: true, value: 1 });
    expect(err('x')).toEqual({ ok: false, error: 'x' });
  });

  it('map transforms a success value', () => {
    expect(map(ok(2), (n) => n + 1)).toEqual(ok(3));
  });

  it('map returns a failure unchanged without calling the function', () => {
    const failure = err('boom');
    let called = false;
    const mapped = map(failure, () => {
      called = true;
      return 0;
    });
    expect(mapped).toBe(failure);
    expect(called).toBe(false);
  });

  it('andThen chains steps that can fail', () => {
    expect(andThen(ok(8), half)).toEqual(ok(4));
    expect(andThen(andThen(ok(8), half), half)).toEqual(ok(2));
    expect(andThen(ok(3), half)).toEqual(err('odd'));
  });

  it('andThen reports the first failure and skips later steps', () => {
    const first = half(3);
    let called = false;
    const chained = andThen(first, (n) => {
      called = true;
      return half(n);
    });
    expect(chained).toBe(first);
    expect(called).toBe(false);
  });

  it('unwrapOr returns the value on success and the fallback on failure', () => {
    expect(unwrapOr(ok(5), 0)).toBe(5);
    expect(unwrapOr(err('no'), 0)).toBe(0);
  });
});
