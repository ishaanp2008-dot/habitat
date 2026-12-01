import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  SHA256_BYTES,
  SortedIdDigest,
  compareBytes,
  digestSortedIds,
  fromHex,
  recordId,
  sha256,
  toHex,
} from './hash.ts';
import { Writer } from './encoding.ts';

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

function digestOf(ids: Uint8Array[]): string {
  const result = digestSortedIds(ids);
  if (!result.ok) {
    throw new Error(`test setup: ${result.error.code}`);
  }
  return toHex(result.value);
}

// Ids drawn from a tiny alphabet of byte values so that shared prefixes and near-ties are common.
const id = fc.uint8Array({ min: 0, max: 2, minLength: SHA256_BYTES, maxLength: SHA256_BYTES });
const idSet = fc.uniqueArray(id, { selector: toHex, maxLength: 12 });

describe('sha256', () => {
  it.each([
    ['', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
    ['abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
  ])('matches the FIPS 180-2 vector for %j', (text, expected) => {
    expect(toHex(sha256(utf8(text)))).toBe(expected);
  });

  it('returns a plain 32-byte Uint8Array', () => {
    const digest = sha256(utf8('abc'));
    expect(digest).toBeInstanceOf(Uint8Array);
    expect(digest.constructor).toBe(Uint8Array);
    expect(digest).toHaveLength(SHA256_BYTES);
  });

  it('recordId is the sha256 of the canonical encoding', () => {
    const encoded = new Writer(4).string('a').finish();
    expect(toHex(recordId(encoded))).toBe(toHex(sha256(Uint8Array.of(1, 4, 0, 0, 0, 1, 0x61))));
  });
});

describe('hex', () => {
  it('round trips any bytes, in lower case', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 40 }), (bytes) => {
        const text = toHex(bytes);
        expect(text).toMatch(/^[0-9a-f]*$/);
        expect(text).toHaveLength(bytes.length * 2);
        expect(fromHex(text)).toEqual({ ok: true, value: bytes });
      }),
    );
  });

  it('writes only the viewed bytes of a subarray', () => {
    expect(toHex(Uint8Array.of(1, 2, 3, 4).subarray(1, 3))).toBe('0203');
  });

  it.each(['A0', 'abc', ' 00', '00 ', '0g', '0x00', '-1'])('rejects %j', (input) => {
    expect(fromHex(input)).toEqual({ ok: false, error: { code: 'hex_malformed', input } });
  });
});

describe('compareBytes', () => {
  it('orders bytewise with a prefix first, unlike UTF-16 string order', () => {
    expect(compareBytes(Uint8Array.of(1), Uint8Array.of(1, 0))).toBe(-1);
    expect(compareBytes(Uint8Array.of(2), Uint8Array.of(1, 255))).toBe(1);
    expect(compareBytes(Uint8Array.of(7, 7), Uint8Array.of(7, 7))).toBe(0);
    expect(compareBytes(Uint8Array.of(0x7f), Uint8Array.of(0x80))).toBe(-1);
  });

  it('agrees with the order of the hex strings', () => {
    fc.assert(
      fc.property(id, id, (a, b) => {
        const x = toHex(a);
        const y = toHex(b);
        expect(compareBytes(a, b)).toBe(x < y ? -1 : x > y ? 1 : 0);
      }),
    );
  });
});

describe('digestSortedIds', () => {
  it('is the sha256 of the ids sorted bytewise and concatenated', () => {
    const a = new Uint8Array(32).fill(2);
    const b = new Uint8Array(32).fill(1);
    const concatenated = new Uint8Array(64);
    concatenated.set(b, 0);
    concatenated.set(a, 32);
    expect(digestOf([a, b])).toBe(toHex(sha256(concatenated)));
  });

  it('digests the empty set to the sha256 of no bytes', () => {
    expect(digestOf([])).toBe(toHex(sha256(new Uint8Array(0))));
  });

  it('does not depend on input order', () => {
    fc.assert(
      fc.property(
        idSet.chain((ids) =>
          fc.tuple(fc.constant(ids), fc.shuffledSubarray(ids, { minLength: ids.length })),
        ),
        ([ids, shuffled]) => {
          expect(digestOf(shuffled)).toBe(digestOf(ids));
        },
      ),
    );
  });

  it('does not depend on how sorted ids are split into batches', () => {
    fc.assert(
      fc.property(idSet, fc.array(fc.nat(), { maxLength: 5 }), (ids, cuts) => {
        const sorted = [...ids].sort(compareBytes);
        const points = [...new Set(cuts.map((c) => c % (sorted.length + 1)))].sort((x, y) => x - y);
        const digest = new SortedIdDigest();
        let from = 0;
        for (const to of [...points, sorted.length]) {
          expect(digest.add(sorted.slice(from, to)).ok).toBe(true);
          from = to;
        }
        expect(toHex(digest.finish())).toBe(digestOf(ids));
      }),
    );
  });

  it('changes when any one id changes in any one bit', () => {
    fc.assert(
      fc.property(
        idSet.filter((ids) => ids.length > 0),
        fc.nat(),
        fc.nat({ max: SHA256_BYTES * 8 - 1 }),
        (ids, which, bit) => {
          const changed = ids.map((item) => Uint8Array.from(item));
          const target = changed[which % changed.length] ?? new Uint8Array(0);
          target[bit >> 3] = (target[bit >> 3] ?? 0) ^ (1 << (bit & 7));
          const result = digestSortedIds(changed);
          // Flipping a bit can turn one id into another already present: that is a duplicate.
          if (result.ok) {
            expect(toHex(result.value)).not.toBe(digestOf(ids));
          } else {
            expect(result.error.code).toBe('id_duplicate');
          }
        },
      ),
    );
  });

  it('changes when an id is added or removed', () => {
    fc.assert(
      fc.property(
        idSet.filter((ids) => ids.length > 0),
        (ids) => {
          expect(digestOf(ids.slice(1))).not.toBe(digestOf(ids));
        },
      ),
    );
  });

  it('rejects a duplicate id, naming it', () => {
    const dup = new Uint8Array(32).fill(0xab);
    expect(digestSortedIds([new Uint8Array(32), dup, Uint8Array.from(dup)])).toEqual({
      ok: false,
      error: { code: 'id_duplicate', id: 'ab'.repeat(32) },
    });
  });

  it('rejects an id that is not 32 bytes', () => {
    expect(digestSortedIds([new Uint8Array(32), new Uint8Array(31)])).toEqual({
      ok: false,
      error: { code: 'id_wrong_length', index: 1, length: 31 },
    });
  });
});

describe('SortedIdDigest', () => {
  it('rejects ids that arrive out of order, counting across batches', () => {
    const digest = new SortedIdDigest();
    expect(digest.add([new Uint8Array(32).fill(5)]).ok).toBe(true);
    expect(digest.add([new Uint8Array(32).fill(4)])).toEqual({
      ok: false,
      error: { code: 'id_out_of_order', index: 1 },
    });
  });

  it('rejects a duplicate split across two batches', () => {
    const digest = new SortedIdDigest();
    expect(digest.add([new Uint8Array(32)]).ok).toBe(true);
    expect(digest.add([new Uint8Array(32)])).toEqual({
      ok: false,
      error: { code: 'id_duplicate', id: '00'.repeat(32) },
    });
  });

  it('rejects an id of the wrong length', () => {
    expect(new SortedIdDigest().add([new Uint8Array(33)])).toEqual({
      ok: false,
      error: { code: 'id_wrong_length', index: 0, length: 33 },
    });
  });
});

describe('SortedIdDigest with a reused buffer', () => {
  it('checks order against the previous id, not a buffer the caller has since refilled', () => {
    const buffer = new Uint8Array(32).fill(3);
    const digest = new SortedIdDigest();
    expect(digest.add([buffer]).ok).toBe(true);
    buffer.fill(2);
    expect(digest.add([buffer])).toEqual({
      ok: false,
      error: { code: 'id_out_of_order', index: 1 },
    });
  });
});
