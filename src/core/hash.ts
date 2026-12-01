import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { err, ok, type Result } from './result.ts';

/** The length in bytes of a SHA-256 digest, and so of every record id. */
export const SHA256_BYTES = 32;

/** The SHA-256 digest of `bytes`, as a new 32-byte array. */
export function sha256(bytes: Uint8Array): Uint8Array {
  return Uint8Array.from(createHash('sha256').update(bytes).digest());
}

/**
 * The id of a record: the SHA-256 of its canonical encoding as produced by `Writer.finish`. Equal
 * encodings, and only equal encodings (barring a SHA-256 collision), give equal ids.
 */
export function recordId(encoded: Uint8Array): Uint8Array {
  return sha256(encoded);
}

/** Orders byte strings bytewise, a shorter prefix first: negative, zero or positive. */
export function compareBytes(a: Uint8Array, b: Uint8Array): -1 | 0 | 1 {
  return Buffer.compare(a, b);
}

/** Writes `bytes` as lower-case hexadecimal, two characters per byte. */
export function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex');
}

/** A string that is not lower-case hexadecimal of whole bytes. */
export interface HexError {
  readonly code: 'hex_malformed';
  readonly input: string;
}

const hexPattern = /^(?:[0-9a-f]{2})*$/;

/**
 * Reads lower-case hexadecimal back into bytes. Strict: rejects upper case, an odd number of
 * characters, whitespace and any other character, so every accepted string is exactly what
 * `toHex` writes for its bytes.
 */
export function fromHex(input: string): Result<Uint8Array, HexError> {
  if (!hexPattern.test(input)) {
    return err({ code: 'hex_malformed', input });
  }
  return ok(Uint8Array.from(Buffer.from(input, 'hex')));
}

/** Why a set of ids could not be digested. `index` is the position of the offending id. */
export type DigestError =
  | { readonly code: 'id_wrong_length'; readonly index: number; readonly length: number }
  | { readonly code: 'id_duplicate'; readonly id: string }
  | { readonly code: 'id_out_of_order'; readonly index: number };

/**
 * A SHA-256 over record ids that arrive already sorted, for example from `ORDER BY id`: the
 * digest of their concatenation, computed without holding them. Each id must be 32 bytes and
 * strictly greater than the one before it. The result does not depend on how the ids are split
 * across `add` calls.
 */
export class SortedIdDigest {
  readonly #hash = createHash('sha256');
  #previous: Uint8Array | undefined;
  #count = 0;

  /**
   * Adds the next ids in order. A duplicate, an id out of order or an id of the wrong length is
   * returned as an error, and the digest must then be discarded.
   */
  add(ids: Iterable<Uint8Array>): Result<void, DigestError> {
    for (const id of ids) {
      const index = this.#count++;
      if (id.length !== SHA256_BYTES) {
        return err({ code: 'id_wrong_length', index, length: id.length });
      }
      if (this.#previous !== undefined) {
        const order = compareBytes(this.#previous, id);
        if (order === 0) {
          return err({ code: 'id_duplicate', id: toHex(id) });
        }
        if (order > 0) {
          return err({ code: 'id_out_of_order', index });
        }
      }
      this.#hash.update(id);
      // A copy, so a caller that refills one buffer per row cannot alter the order check.
      this.#previous = Uint8Array.from(id);
    }
    return ok(undefined);
  }

  /** The digest of every id added. Can be called once. */
  finish(): Uint8Array {
    return Uint8Array.from(this.#hash.digest());
  }
}

/**
 * The SHA-256 of the 32-byte ids sorted bytewise and concatenated. The same set of ids in any
 * order gives the same digest, and changing, adding or removing any id changes it. A duplicate
 * id is an error, because a set holds each record once. The empty set digests to the SHA-256 of
 * no bytes.
 */
export function digestSortedIds(ids: Iterable<Uint8Array>): Result<Uint8Array, DigestError> {
  const all = [...ids];
  const wrong = all.findIndex((id) => id.length !== SHA256_BYTES);
  if (wrong !== -1) {
    return err({ code: 'id_wrong_length', index: wrong, length: all[wrong]?.length ?? 0 });
  }
  all.sort(compareBytes);
  const digest = new SortedIdDigest();
  const added = digest.add(all);
  return added.ok ? ok(digest.finish()) : added;
}
