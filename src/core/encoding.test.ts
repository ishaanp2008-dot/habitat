import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parseIsoDate, type IsoDate } from './date.ts';
import { parseDecimal, type Decimal } from './decimal.ts';
import { ENCODING_VERSION, MAX_FIELD_LENGTH, Writer, uint32be } from './encoding.ts';

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

function isoDate(input: string): IsoDate {
  const parsed = parseIsoDate(input);
  if (!parsed.ok) {
    throw new Error(`test setup: ${input} is not a date`);
  }
  return parsed.value;
}

function dec(input: string): Decimal {
  const parsed = parseDecimal(input);
  if (!parsed.ok) {
    throw new Error(`test setup: ${input} is not a decimal`);
  }
  return parsed.value;
}

describe('uint32be', () => {
  it.each([
    [0, '00000000'],
    [1, '00000001'],
    [256, '00000100'],
    [0x01020304, '01020304'],
    [MAX_FIELD_LENGTH, 'ffffffff'],
  ])('writes %i as %s, most significant byte first', (value, expected) => {
    expect(hex(uint32be(value))).toBe(expected);
  });

  it.each([-1, 0.5, 2 ** 32, Number.NaN])('rejects %s', (value) => {
    expect(() => uint32be(value)).toThrow(RangeError);
  });
});

describe('Writer golden vectors', () => {
  // Each expected string is written out by hand from the format: version 01, tag 04, then fields,
  // each a 4-byte big-endian length (or count) and its bytes.
  it.each<[string, (w: Writer) => Writer, string]>([
    ['empty record', (w) => w, '0104'],
    ['string a', (w) => w.string('a'), '0104' + '00000001' + '61'],
    ['empty string', (w) => w.string(''), '0104' + '00000000'],
    ['two-byte UTF-8', (w) => w.string('é'), '0104' + '00000002' + 'c3a9'],
    ['three-byte UTF-8', (w) => w.string('€'), '0104' + '00000003' + 'e282ac'],
    ['four-byte UTF-8', (w) => w.string('😀'), '0104' + '00000004' + 'f09f9880'],
    ['absent optional', (w) => w.optionalString(null), '0104' + '00'],
    ['empty optional', (w) => w.optionalString(''), '0104' + '01' + '00000000'],
    ['present optional', (w) => w.optionalString('x'), '0104' + '01' + '00000001' + '78'],
    ['date', (w) => w.date(isoDate('2023-09-30')), '0104' + '0000000a' + '323032332d30392d3330'],
    ['decimal', (w) => w.decimal(dec('-12.50')), '0104' + '00000005' + '2d31322e35'],
    ['integer 0', (w) => w.integer(0), '0104' + '00000001' + '30'],
    ['BigInt 300', (w) => w.integer(300n), '0104' + '00000003' + '333030'],
    ['true', (w) => w.boolean(true), '0104' + '00000001' + '31'],
    ['false', (w) => w.boolean(false), '0104' + '00000001' + '30'],
    ['bytes', (w) => w.bytes(Uint8Array.of(0xff, 0x00)), '0104' + '00000002' + 'ff00'],
    [
      'list in given order',
      (w) => w.stringList(['b', 'a']),
      '0104' + '00000002' + '00000001' + '62' + '00000001' + '61',
    ],
    ['empty list', (w) => w.stringList([]), '0104' + '00000000'],
    [
      'set sorted and deduplicated',
      (w) => w.stringSet(['b', 'a', 'b']),
      '0104' + '00000002' + '00000001' + '61' + '00000001' + '62',
    ],
    [
      'pairs sorted by key',
      (w) =>
        w.stringPairs([
          ['sic', '3571'],
          ['fy', '0930'],
        ]),
      '0104' +
        '00000002' +
        ('00000002' + '6679' + '00000004' + '30393330') +
        ('00000003' + '736963' + '00000004' + '33353731'),
    ],
    [
      'fields in the order written',
      (w) => w.string('k').integer(7).optionalString(null).boolean(true),
      '0104' + '00000001' + '6b' + '00000001' + '37' + '00' + '00000001' + '31',
    ],
  ])('%s', (_name, write, expected) => {
    expect(hex(write(new Writer(4)).finish())).toBe(expected);
  });

  it('starts every record with the version byte and the tag', () => {
    expect(ENCODING_VERSION).toBe(1);
    expect(hex(new Writer(0).finish())).toBe('0100');
    expect(hex(new Writer(255).finish())).toBe('01ff');
  });

  it('writes the length of a 300-byte string in the low two bytes of the prefix', () => {
    const bytes = new Writer(2).string('x'.repeat(300)).finish();
    expect(hex(bytes.subarray(0, 6))).toBe('0102' + '0000012c');
    expect(bytes).toHaveLength(6 + 300);
  });

  it('sorts a set by UTF-8 bytes, not UTF-16 code units', () => {
    // U+FF5A is ef bd 9a in UTF-8 and sorts before U+1F600 (f0 ...), but its UTF-16 unit 0xFF5A
    // sorts after the surrogate 0xD83D.
    const utf16Order = ['ｚ', '😀'].sort();
    expect(utf16Order).toEqual(['😀', 'ｚ']);
    expect(hex(new Writer(1).stringSet(utf16Order).finish())).toBe(
      '0101' + '00000002' + '00000003' + 'efbd9a' + '00000004' + 'f09f9880',
    );
  });

  it('encodes a number and the BigInt of the same value identically', () => {
    expect(new Writer(3).integer(2 ** 52).finish()).toEqual(
      new Writer(3).integer(2n ** 52n).finish(),
    );
  });

  it('finish returns a copy and the writer keeps accepting fields', () => {
    const writer = new Writer(1).string('a');
    const first = writer.finish();
    first[2] = 9;
    expect(hex(writer.finish())).toBe('0101' + '00000001' + '61');
    expect(hex(writer.string('b').finish())).toBe('0101' + '00000001' + '61' + '00000001' + '62');
  });

  it('copies bytes when written, so later changes to the input do not leak in', () => {
    const input = Uint8Array.of(1, 2);
    const writer = new Writer(1).bytes(input);
    input[0] = 7;
    expect(hex(writer.finish())).toBe('0101' + '00000002' + '0102');
  });
});

describe('Writer rejects programmer errors', () => {
  it.each([-1, 256, 1.5])('rejects tag %s', (tag) => {
    expect(() => new Writer(tag)).toThrow(RangeError);
  });

  it.each([-1, -1n, 0.5, 2 ** 53, Number.NaN])('rejects integer %s', (value) => {
    expect(() => new Writer(1).integer(value)).toThrow(RangeError);
  });

  it('rejects a string with a lone surrogate, which would collide with U+FFFD', () => {
    expect(() => new Writer(1).string('a\uD800')).toThrow(TypeError);
    expect(() => new Writer(1).stringSet(['\uDC00'])).toThrow(TypeError);
    expect(() => new Writer(1).stringPairs([['k', '\uDC00']])).toThrow(TypeError);
  });
});

describe('stringPairs', () => {
  it('gives the same pairs in any order the same bytes, breaking key ties by value', () => {
    const pair = fc.tuple(fc.constantFrom('a', 'b', 'é'), fc.constantFrom('x', 'y', ''));
    fc.assert(
      fc.property(
        fc
          .array(pair, { maxLength: 6 })
          .chain((pairs) =>
            fc.tuple(fc.constant(pairs), fc.shuffledSubarray(pairs, { minLength: pairs.length })),
          ),
        ([pairs, shuffled]) => {
          expect(new Writer(1).stringPairs(shuffled).finish()).toEqual(
            new Writer(1).stringPairs(pairs).finish(),
          );
        },
      ),
    );
  });

  it('keeps a key and its value together: swapping values between keys changes the bytes', () => {
    const a = new Writer(1).stringPairs([
      ['k1', 'x'],
      ['k2', 'y'],
    ]);
    const b = new Writer(1).stringPairs([
      ['k1', 'y'],
      ['k2', 'x'],
    ]);
    expect(hex(a.finish())).not.toBe(hex(b.finish()));
  });
});

type Kind = 'string' | 'optionalString' | 'integer' | 'boolean' | 'bytes' | 'stringList';
type Value = string | null | number | boolean | Uint8Array | string[];

const shortString = fc.string({
  unit: fc.constantFrom('a', 'b', '\u0000', '\u0001', 'é'),
  maxLength: 3,
});

const valueOf: Record<Kind, fc.Arbitrary<Value>> = {
  string: shortString,
  optionalString: fc.option(shortString, { nil: null }),
  integer: fc.integer({ min: 0, max: 130 }),
  boolean: fc.boolean(),
  bytes: fc.uint8Array({ min: 0, max: 2, maxLength: 3 }),
  stringList: fc.array(shortString, { maxLength: 3 }),
};

const schema = fc.array(
  fc.constantFrom<Kind>('string', 'optionalString', 'integer', 'boolean', 'bytes', 'stringList'),
  { maxLength: 4 },
);
const valuesFor = (kinds: Kind[]): fc.Arbitrary<Value[]> =>
  fc.tuple(...kinds.map((k) => valueOf[k]));

function encode(tag: number, kinds: Kind[], values: Value[]): Uint8Array {
  const writer = new Writer(tag);
  kinds.forEach((kind, i) => {
    const value = values[i];
    switch (kind) {
      case 'string':
        writer.string(value as string);
        break;
      case 'optionalString':
        writer.optionalString(value as string | null);
        break;
      case 'integer':
        writer.integer(value as number);
        break;
      case 'boolean':
        writer.boolean(value as boolean);
        break;
      case 'bytes':
        writer.bytes(value as Uint8Array);
        break;
      case 'stringList':
        writer.stringList(value as string[]);
        break;
    }
  });
  return writer.finish();
}

// An independent reader of the format, used to show the encoding loses nothing for a known schema.
function decode(kinds: Kind[], bytes: Uint8Array): { tag: number; values: Value[] } {
  let at = 2;
  const readLength = (): number => {
    let value = 0;
    for (let i = 0; i < 4; i++) {
      value = value * 256 + (bytes[at++] ?? Number.NaN);
    }
    return value;
  };
  const readField = (): Uint8Array => {
    const length = readLength();
    at += length;
    return bytes.subarray(at - length, at);
  };
  const text = (): string => new TextDecoder('utf-8', { fatal: true }).decode(readField());
  const values = kinds.map((kind): Value => {
    switch (kind) {
      case 'string':
        return text();
      case 'optionalString':
        return bytes[at++] === 1 ? text() : null;
      case 'integer':
        return Number(text());
      case 'boolean':
        return text() === '1';
      case 'bytes':
        return Uint8Array.from(readField());
      case 'stringList':
        return Array.from({ length: readLength() }, text);
    }
  });
  expect(at).toBe(bytes.length);
  return { tag: bytes[1] ?? -1, values };
}

describe('Writer laws', () => {
  it('decodes back to the same tag and values for the schema it was written with', () => {
    const record = schema.chain((kinds) =>
      fc.tuple(fc.constant(kinds), valuesFor(kinds), fc.integer({ min: 0, max: 255 })),
    );
    fc.assert(
      fc.property(record, ([kinds, values, tag]) => {
        expect(decode(kinds, encode(tag, kinds, values))).toEqual({ tag, values });
      }),
    );
  });

  it('gives different values under one schema different bytes (injectivity)', () => {
    const pair = schema.chain((kinds) =>
      fc.tuple(fc.constant(kinds), valuesFor(kinds), valuesFor(kinds)),
    );
    fc.assert(
      fc.property(pair, ([kinds, a, b]) => {
        const same = hex(encode(1, kinds, a)) === hex(encode(1, kinds, b));
        expect(same).toBe(JSON.stringify(a.map(normal)) === JSON.stringify(b.map(normal)));
      }),
      { numRuns: 2000 },
    );
  });

  it('keeps an absent optional and an empty one apart in every position', () => {
    fc.assert(
      fc.property(shortString, shortString, (before, after) => {
        const absent = new Writer(1).string(before).optionalString(null).string(after).finish();
        const empty = new Writer(1).string(before).optionalString('').string(after).finish();
        expect(hex(absent)).not.toBe(hex(empty));
      }),
    );
  });

  it('gives the same set in any order and multiplicity the same bytes', () => {
    fc.assert(
      fc.property(fc.array(shortString, { maxLength: 6 }), fc.nat(), (members, seed) => {
        const shuffled = [...members, ...members.slice(0, seed % 3)].reverse();
        expect(new Writer(1).stringSet(shuffled).finish()).toEqual(
          new Writer(1).stringSet(members).finish(),
        );
      }),
    );
  });
});

function normal(value: Value): unknown {
  return value instanceof Uint8Array ? Array.from(value) : value;
}
