import { uint32be } from '../core/encoding.ts';
import { compareBytes, sha256, toHex } from '../core/hash.ts';

/** A value a validated query can hold. */
export type QueryValue = string | number | boolean | readonly string[] | undefined;

const utf8 = new TextEncoder();

/**
 * The canonical text of a validated query: one JSON object, keys sorted by their UTF-8 bytes, no
 * whitespace, absent (`undefined`) fields left out and list order kept. Two inputs that validate
 * to the same values give the same text, whatever order or spelling their parameters arrived in.
 */
export function canonicalQuery(input: Readonly<Record<string, QueryValue>>): string {
  const keys = Object.keys(input)
    .filter((key) => input[key] !== undefined)
    .sort((a, b) => compareBytes(utf8.encode(a), utf8.encode(b)));
  const fields = keys.map((key) => `${JSON.stringify(key)}:${JSON.stringify(input[key])}`);
  return `{${fields.join(',')}}`;
}

function str(value: string): Uint8Array[] {
  const bytes = utf8.encode(value);
  return [uint32be(bytes.length), bytes];
}

/**
 * The strong entity tag of an answer, quoted: the first 32 hex characters of the SHA-256 of the
 * snapshot id, the route, the canonical query and the answer-format version, each written as a
 * 4-byte big-endian length and its UTF-8 bytes. The body also depends on the code that renders it
 * and on the fiscal labels in the file, which the snapshot id does not cover. So equal tags mean
 * equal bodies for one build of the code serving one file, and a code change that alters an answer
 * has to raise the format version.
 */
export function entityTag(snapshot: string, route: string, query: string, format: number): string {
  const parts = [snapshot, route, query, String(format)].flatMap(str);
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return `"${toHex(sha256(bytes)).slice(0, 32)}"`;
}

/**
 * Whether an `If-None-Match` header matches `tag` (RFC 9110, section 13.1.2): `*`, or any listed
 * tag equal to it under weak comparison, so a `W/` prefix is ignored.
 */
export function ifNoneMatchHas(header: string | undefined, tag: string): boolean {
  if (header === undefined) {
    return false;
  }
  if (header.trim() === '*') {
    return true;
  }
  return header
    .split(',')
    .map((entry) => entry.trim().replace(/^W\//, ''))
    .includes(tag);
}
