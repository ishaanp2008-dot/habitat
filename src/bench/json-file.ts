import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { ErrorCode, type HabitatError } from '../contracts/errors.ts';
import { err, ok, type Result } from '../core/result.ts';

/** The line width the repository's Prettier configuration formats to. */
const JSON_PRINT_WIDTH = 100;

type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };

function isFlat(value: Json): boolean {
  return value === null || typeof value !== 'object';
}

function inline(value: readonly Json[]): string {
  return `[${value.map((item) => JSON.stringify(item)).join(', ')}]`;
}

// Prettier keeps an array of two or more arrays or objects that each hold two or more entries
// broken, one entry per line, even when it would fit on one line.
function alwaysBreaks(value: readonly Json[]): boolean {
  if (value.length < 2) {
    return false;
  }
  const arrays = value.every((item) => Array.isArray(item) && item.length > 1);
  const objects = value.every(
    (item) =>
      item !== null &&
      typeof item === 'object' &&
      !Array.isArray(item) &&
      Object.keys(item).length > 1,
  );
  return arrays || objects;
}

function print(value: Json, indent: number, column: number, trailing: number): string {
  if (isFlat(value)) {
    return JSON.stringify(value);
  }
  const pad = ' '.repeat(indent + 2);
  const close = ' '.repeat(indent);
  if (Array.isArray(value)) {
    const items = value as readonly Json[];
    if (items.length === 0) {
      return '[]';
    }
    if (items.every(isFlat) && !alwaysBreaks(items)) {
      const text = inline(items);
      if (column + text.length + trailing <= JSON_PRINT_WIDTH) {
        return text;
      }
    }
    const lines = items.map((item, i) => {
      const comma = i < items.length - 1 ? 1 : 0;
      return `${pad}${print(item, indent + 2, pad.length, comma)}${comma === 1 ? ',' : ''}`;
    });
    return `[\n${lines.join('\n')}\n${close}]`;
  }
  const entries = Object.entries(value as Readonly<Record<string, Json>>);
  if (entries.length === 0) {
    return '{}';
  }
  const lines = entries.map(([key, item], i) => {
    const comma = i < entries.length - 1 ? 1 : 0;
    const head = `${pad}${JSON.stringify(key)}: `;
    return `${head}${print(item, indent + 2, head.length, comma)}${comma === 1 ? ',' : ''}`;
  });
  return `{\n${lines.join('\n')}\n${close}}`;
}

/**
 * `value` as JSON text in the layout the repository's Prettier check accepts unchanged: every
 * object one key per line with two-space indents, an array of plain values on one line when it
 * fits in 100 columns and one item per line otherwise, and a final newline. Files the benchmark
 * commands write into the repository therefore pass `npm run format:check` as written. Throws a
 * TypeError for a value JSON cannot hold (`undefined`, a function, a bigint).
 */
export function formatJson(value: unknown): string {
  const text = JSON.stringify(value);
  if (typeof text !== 'string') {
    throw new TypeError('the value has no JSON form');
  }
  return `${print(JSON.parse(text) as Json, 0, 0, 0)}\n`;
}

/** The system error code of a failed file operation (`ENOTDIR`, `EACCES`), else its message. */
export function fileErrorReason(error: unknown): string {
  const { code } = (error ?? {}) as { code?: unknown };
  if (typeof code === 'string') {
    return code;
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * Writes `text` to `path` through a temporary file in the same folder and a rename, creating the
 * folder when it does not exist, so a reader never sees half a file. Fails with `E_BAD_INPUT`,
 * leaving no temporary file, when the folder or the file cannot be written (a path that names a
 * folder, a file where a folder should be, no permission). Its callers write where `--out`
 * points, or to that option's default, so the message names `--out`.
 */
export function writeFileAtomic(path: string, text: string): Result<null, HabitatError> {
  const partial = `${path}.partial`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(partial, text);
    renameSync(partial, path);
    return ok(null);
  } catch (error) {
    try {
      rmSync(partial, { force: true });
    } catch {
      // The path cannot be reached at all (a parent that is a file), so nothing was written.
    }
    return err({
      code: ErrorCode.E_BAD_INPUT,
      message: `E_BAD_INPUT: cannot write ${path} (${fileErrorReason(error)}); pass --out a file path in a folder you can write.`,
    });
  }
}
