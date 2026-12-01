import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parseDecimal } from './decimal.ts';
import { ExactNumber, parseJsonExact, type JsonExact } from './json-exact.ts';

function parsed(text: string): JsonExact {
  const result = parseJsonExact(text);
  if (!result.ok) {
    throw new Error(`test setup: ${text} is not JSON`);
  }
  return result.value;
}

// Replaces every ExactNumber with its source token, so whole trees compare with toEqual.
function sources(value: JsonExact): unknown {
  if (value instanceof ExactNumber) {
    return { number: value.source };
  }
  if (Array.isArray(value)) {
    return value.map(sources);
  }
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sources(item)]));
  }
  return value;
}

describe('parseJsonExact', () => {
  it('keeps a 17-digit integer that a double would round', () => {
    const text = '{"val":12345678901234567}';
    expect(JSON.parse(text)).toEqual({ val: 12345678901234568 });
    expect(sources(parsed(text))).toEqual({ val: { number: '12345678901234567' } });
  });

  it('keeps 2^53 + 1 and a fraction a double cannot hold, and converts them without a float', () => {
    const value = parsed('[9007199254740993, 0.1000000000000000055511151231257827, -0.0]');
    expect(Array.isArray(value)).toBe(true);
    const decimals = (value as readonly JsonExact[]).map((item) =>
      item instanceof ExactNumber ? item.toDecimal() : undefined,
    );
    expect(decimals).toEqual([
      parseDecimal('9007199254740993'),
      parseDecimal('0.1000000000000000055511151231257827'),
      { ok: true, value: '0' },
    ]);
  });

  it('delivers the token exactly as written, exponent and trailing zeros included', () => {
    expect(sources(parsed('{"a":1.0e-4,"b":1E+3,"c":-0,"d":0.10}'))).toEqual({
      a: { number: '1.0e-4' },
      b: { number: '1E+3' },
      c: { number: '-0' },
      d: { number: '0.10' },
    });
  });

  it('leaves strings, booleans, null and nesting as JSON.parse does', () => {
    const text = '{"s":"12","t":true,"f":false,"n":null,"x":[{"y":[]},"z"],"e":{}}';
    expect(sources(parsed(text))).toEqual(JSON.parse(text));
  });

  it('agrees with JSON.parse on every number a double holds exactly', () => {
    fc.assert(
      fc.property(fc.jsonValue(), (value) => {
        const text = JSON.stringify(value);
        const exact = parsed(text);
        const asNumbers = JSON.parse(text) as unknown;
        const toNumbers = (item: JsonExact): unknown =>
          item instanceof ExactNumber
            ? Number(item.source)
            : Array.isArray(item)
              ? item.map(toNumbers)
              : typeof item === 'object' && item !== null
                ? Object.fromEntries(Object.entries(item).map(([k, v]) => [k, toNumbers(v)]))
                : item;
        expect(toNumbers(exact)).toEqual(asNumbers);
      }),
    );
  });

  it('keeps a __proto__ key as an own property, never as a prototype', () => {
    const value = parsed('{"__proto__":{"polluted":1}}');
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
    expect(Object.keys(value as object)).toEqual(['__proto__']);
  });

  it.each(['', '{', '[1,]', '01', 'NaN', '{"a":1}x', "{'a':1}"])(
    'rejects %j as json_malformed',
    (text) => {
      const result = parseJsonExact(text);
      expect(result.ok).toBe(false);
      expect(result.ok ? undefined : result.error.code).toBe('json_malformed');
    },
  );
});
