import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Sha256Hex } from '../contracts/ids.ts';
import type { BlobStore, PlanItem } from '../contracts/source.ts';
import type { FetchLogEntry, StoreWriter } from '../contracts/store.ts';
import type { Clock } from '../core/clock.ts';
import { sha256, toHex } from '../core/hash.ts';

/** The lower-case hex sha256 of `bytes`, the name a blob is stored under. */
export function blobName(bytes: Uint8Array): Sha256Hex {
  return toHex(sha256(bytes)) as Sha256Hex;
}

function isMissing(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'ENOENT';
}

// Whether the file at `path` exists and its bytes hash to `name`. A file that cannot be read
// counts as not held, so the caller writes it again and a lasting fault surfaces there.
function holds(path: string, name: Sha256Hex): boolean {
  try {
    return blobName(readFileSync(path)) === name;
  } catch {
    return false;
  }
}

/** Moves a finished file into place, replacing any file at `to`. */
export type RenameFile = (from: string, to: string) => void;

/**
 * A content-addressed blob store on disk: the bytes with sha256 `h` live in `<dir>/<h>`. A blob is
 * written to a temporary name and renamed into place, so a reader never sees a partial file under
 * a final name. The directory is created on the first `put`.
 */
export class DiskBlobStore implements BlobStore {
  readonly #dir: string;
  readonly #rename: RenameFile;

  /**
   * A store over `dir`; nothing is created until a blob is put. `rename` moves a written blob into
   * place (`renameSync` by default).
   */
  constructor(dir: string, rename: RenameFile = renameSync) {
    this.#dir = dir;
    this.#rename = rename;
  }

  /** Where the blob named `name` lives, whether or not it is stored. */
  path(name: Sha256Hex): string {
    return join(this.#dir, name);
  }

  /**
   * Stores `bytes` under their sha256 and returns it. A file already there whose bytes hash to its
   * name is left untouched; one that does not (truncated or altered) is replaced. A failed rename
   * counts as success when the file in place now holds the right bytes, as it does when another
   * process stored the same blob first. Any other file-system failure is thrown.
   */
  put(bytes: Uint8Array): Sha256Hex {
    const name = blobName(bytes);
    const target = this.path(name);
    if (holds(target, name)) {
      return name;
    }
    mkdirSync(this.#dir, { recursive: true });
    const partial = `${target}.${String(process.pid)}.partial`;
    writeFileSync(partial, bytes);
    try {
      this.#rename(partial, target);
    } catch (error) {
      rmSync(partial, { force: true });
      if (!holds(target, name)) {
        throw error;
      }
    }
    return name;
  }

  /**
   * The bytes stored under `name`, or undefined when there are none. The bytes are returned as
   * stored; a caller that must trust them compares `blobName` of the result with `name`.
   */
  get(name: Sha256Hex): Uint8Array | undefined {
    try {
      return Uint8Array.from(readFileSync(this.path(name)));
    } catch (error) {
      if (isMissing(error)) {
        return undefined;
      }
      throw error;
    }
  }
}

/**
 * The fetch log of a working store, written through the store. Each row is one fetch attempt that
 * reached a host and got a status; `fetchedAt` comes from the injected clock and feeds no hash.
 */
export class FetchLog {
  readonly #store: StoreWriter;
  readonly #clock: Clock;

  /** A log over `store` that dates its rows with `clock`. */
  constructor(store: StoreWriter, clock: Clock) {
    this.#store = store;
    this.#clock = clock;
  }

  /** Adds one row for `item`: the status it got and the blob kept, null unless the status was 2xx. */
  record(item: PlanItem, status: number, blob: Sha256Hex | null): FetchLogEntry {
    const entry: FetchLogEntry = {
      url: item.url,
      cursor: item.cursor,
      fetchedAt: this.#clock.now(),
      status,
      blob,
    };
    this.#store.recordFetch(entry);
    return entry;
  }

  /** The latest successful fetch of `item`'s `(url, cursor)`, or undefined when there is none. */
  last(item: PlanItem): FetchLogEntry | undefined {
    return this.#store.lastFetch(item.url, item.cursor);
  }
}
