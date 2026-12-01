import { Buffer } from 'node:buffer';
import type { IsoDate } from './date.ts';
import type { Decimal } from './decimal.ts';

/** The version byte that starts every encoded record. A change to the format changes it. */
export const ENCODING_VERSION = 1;

/** The largest length or count a field can carry: the 4-byte prefix holds up to 2^32 - 1. */
export const MAX_FIELD_LENGTH = 0xffffffff;

const utf8 = new TextEncoder();

/** The 4-byte big-endian form of a length or count. Throws a RangeError outside 0..2^32 - 1. */
export function uint32be(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > MAX_FIELD_LENGTH) {
    throw new RangeError(`length must fit in 4 bytes: ${String(value)}`);
  }
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value);
  return out;
}

function stringBytes(value: string): Uint8Array {
  // A lone surrogate has no UTF-8 form; TextEncoder would write U+FFFD and two different strings
  // would get one encoding.
  if (!value.isWellFormed()) {
    throw new TypeError('cannot encode a string that contains a lone surrogate');
  }
  return utf8.encode(value);
}

/**
 * Builds the canonical bytes of one record: the version byte, a one-byte record tag, then each
 * field in the order written. A field is a 4-byte big-endian length and that many bytes (UTF-8 for
 * text); an optional field is a presence byte (`0x00` absent, `0x01` present) and then the field;
 * a list is a 4-byte count and then its fields. Integers and booleans are written as the strings
 * of their decimal digits and `0`/`1`.
 *
 * The encoding is prefix-free for a fixed sequence of field kinds, so two records with the same
 * tag and schema have equal bytes exactly when every field is equal. Different kinds can share
 * bytes (`string('1')`, `integer(1)` and `boolean(true)` are all `00 00 00 01 31`): the tag names
 * the schema, and one tag must always be written with one schema.
 *
 * Methods throw on programmer errors (a bad tag, a negative or unsafe integer, a string with a
 * lone surrogate) and return the writer so calls can be chained.
 */
export class Writer {
  readonly #chunks: Uint8Array[] = [];

  /** Starts a record with `ENCODING_VERSION` and `tag`, an integer from 0 to 255. */
  constructor(tag: number) {
    if (!Number.isInteger(tag) || tag < 0 || tag > 255) {
      throw new RangeError(`record tag must be one byte: ${String(tag)}`);
    }
    this.#chunks.push(Uint8Array.of(ENCODING_VERSION, tag));
  }

  #field(bytes: Uint8Array): this {
    this.#chunks.push(uint32be(bytes.length), bytes);
    return this;
  }

  /** Writes `value` as UTF-8. */
  string(value: string): this {
    return this.#field(stringBytes(value));
  }

  /** Writes a string that may be absent. `null` and `''` encode differently. */
  optionalString(value: string | null): this {
    return this.optional(value, (writer, present) => writer.string(present));
  }

  /** Writes a calendar date as its 10 characters. */
  date(value: IsoDate): this {
    return this.string(value);
  }

  /** Writes a decimal as its canonical string, so equal values encode equally. */
  decimal(value: Decimal): this {
    return this.string(value);
  }

  /**
   * Writes a non-negative integer as its decimal digits, so a number and the BigInt of the same
   * value encode equally. Throws a RangeError for a negative value or an unsafe number.
   */
  integer(value: number | bigint): this {
    const safe = typeof value === 'bigint' || Number.isSafeInteger(value);
    if (!safe || value < 0) {
      throw new RangeError(
        `integer must be a non-negative safe integer or BigInt: ${String(value)}`,
      );
    }
    return this.string(value.toString());
  }

  /** Writes `true` as `1` and `false` as `0`. */
  boolean(value: boolean): this {
    return this.string(value ? '1' : '0');
  }

  /** Writes raw bytes. */
  bytes(value: Uint8Array): this {
    return this.#field(Uint8Array.from(value));
  }

  /** Writes a list in the given order: its count, then each item as a string field. */
  stringList(values: readonly string[]): this {
    this.#chunks.push(uint32be(values.length));
    for (const value of values) {
      this.string(value);
    }
    return this;
  }

  /**
   * Writes a set of strings: deduplicated and sorted by UTF-8 bytes, then as `stringList`. The
   * same members in any order or multiplicity give the same bytes.
   */
  stringSet(values: Iterable<string>): this {
    const unique = [...new Set(values)].map((value) => ({ value, key: stringBytes(value) }));
    unique.sort((a, b) => Buffer.compare(a.key, b.key));
    return this.stringList(unique.map((item) => item.value));
  }

  /**
   * Writes key-value pairs: a count, then each pair as two string fields, sorted by the key's
   * UTF-8 bytes and then the value's. The same pairs in any order give the same bytes.
   */
  stringPairs(pairs: Iterable<readonly [string, string]>): this {
    const sorted = [...pairs].map(([key, value]) => ({
      key,
      value,
      keyBytes: stringBytes(key),
      valueBytes: stringBytes(value),
    }));
    sorted.sort(
      (a, b) =>
        Buffer.compare(a.keyBytes, b.keyBytes) || Buffer.compare(a.valueBytes, b.valueBytes),
    );
    this.#chunks.push(uint32be(sorted.length));
    for (const pair of sorted) {
      this.string(pair.key).string(pair.value);
    }
    return this;
  }

  /** Writes a presence byte and, when `value` is not null, the field that `write` produces. */
  optional<T>(value: T | null, write: (writer: this, value: T) => void): this {
    this.#chunks.push(Uint8Array.of(value === null ? 0 : 1));
    if (value !== null) {
      write(this, value);
    }
    return this;
  }

  /** The bytes written so far, as a new array. The writer can keep being used. */
  finish(): Uint8Array {
    const total = this.#chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of this.#chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  }
}
