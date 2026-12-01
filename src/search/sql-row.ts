import type { SQLOutputValue } from 'node:sqlite';

// Readers for rows from node:sqlite. Full-text tables have untyped columns, so every value read back
// is checked before it is used.

/** One result row, as node:sqlite returns it. */
export type Row = Record<string, SQLOutputValue>;

function column<T>(
  row: Row,
  name: string,
  expected: string,
  is: (value: unknown) => value is T,
): T {
  const value = row[name];
  if (!is(value)) {
    throw new TypeError(`column ${name} is not ${expected}`);
  }
  return value;
}

const isText = (value: unknown): value is string => typeof value === 'string';
const isNumber = (value: unknown): value is number => typeof value === 'number';
const isBlob = (value: unknown): value is Uint8Array => value instanceof Uint8Array;

/** The text in column `name`. Throws a TypeError when it holds anything else. */
export function text(row: Row, name: string): string {
  return column(row, name, 'text', isText);
}

/** The text or null in column `name`. Throws a TypeError when it holds anything else. */
export function nullableText(row: Row, name: string): string | null {
  return row[name] === null ? null : text(row, name);
}

/** The number in column `name`. Throws a TypeError when it holds anything else. */
export function number(row: Row, name: string): number {
  return column(row, name, 'a number', isNumber);
}

/** The bytes in column `name`. Throws a TypeError when it holds anything else. */
export function blob(row: Row, name: string): Uint8Array {
  return column(row, name, 'a blob', isBlob);
}
