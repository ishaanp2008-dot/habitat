import { closeSync, openSync, readSync, statSync, type Stats } from 'node:fs';
import type { HabitatError } from '../contracts/errors.ts';
import { err, ok, type Result } from '../core/result.ts';

/** What to do about a path that is not a snapshot file, for commands that read one. */
export const SNAPSHOT_FILE_FIX = 'pass a .habitat file written by habitat snapshot build';

const sqliteHeader = 'SQLite format 3\u0000';

/**
 * `E_SNAPSHOT_INVALID` when the file at `path` does not start with the SQLite header, so it was
 * not written by `habitat snapshot build`; undefined when it does. The store would say only that
 * it cannot read a database, so the file is checked before the store sees it. A file that cannot
 * be read is left to the store, which reports it.
 */
export function notSqlite(path: string): HabitatError | undefined {
  const head = new Uint8Array(sqliteHeader.length);
  let read: number;
  try {
    const fd = openSync(path, 'r');
    try {
      read = readSync(fd, head, 0, head.length, 0);
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
  const text = new TextDecoder('latin1').decode(head.subarray(0, read));
  return text === sqliteHeader
    ? undefined
    : {
        code: 'E_SNAPSHOT_INVALID',
        message: `E_SNAPSHOT_INVALID: ${path} is not a SQLite file; ${SNAPSHOT_FILE_FIX}.`,
      };
}

/**
 * The size of the regular file at `path`, or `E_SNAPSHOT_NOT_FOUND` when the path is missing or
 * is not a regular file. The store would say only that it cannot open a database file, so the
 * path is checked before the store sees it. `fix` says what to do instead.
 */
export function fileSize(path: string, fix: string): Result<number, HabitatError> {
  let stats: Stats;
  try {
    stats = statSync(path);
  } catch {
    return err({
      code: 'E_SNAPSHOT_NOT_FOUND',
      message: `E_SNAPSHOT_NOT_FOUND: ${path} does not exist; ${fix}.`,
    });
  }
  return stats.isFile()
    ? ok(stats.size)
    : err({
        code: 'E_SNAPSHOT_NOT_FOUND',
        message: `E_SNAPSHOT_NOT_FOUND: ${path} is not a file; ${fix}.`,
      });
}

/**
 * Why the file at `path` cannot be a snapshot, checked before the store opens it: a missing path
 * or one that is not a regular file (`E_SNAPSHOT_NOT_FOUND`), or a file that is not SQLite
 * (`E_SNAPSHOT_INVALID`). Undefined when it may be one; the store then checks the rest.
 */
export function snapshotFileError(path: string): HabitatError | undefined {
  const size = fileSize(path, SNAPSHOT_FILE_FIX);
  return size.ok ? notSqlite(path) : size.error;
}
