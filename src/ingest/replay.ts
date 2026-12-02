import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { HabitatError } from '../contracts/errors.ts';
import type { Sha256Hex } from '../contracts/ids.ts';
import type { BlobStore, PlanItem } from '../contracts/source.ts';
import { err, ok, type Result } from '../core/result.ts';
import { DiskBlobStore, type FetchLog } from './blobs.ts';

/**
 * A fetch log to replay offline: which blob answered each `(url, cursor)`, and where the blobs
 * are. `name` says where the log came from, for error messages.
 */
export interface ReplayLog {
  readonly name: string;
  readonly blobs: BlobStore;
  /** The blob logged for the item's `(url, cursor)`, or undefined when the log has none. */
  lookup(item: PlanItem): Sha256Hex | undefined;
}

const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

// test/fixtures/sec/MANIFEST.json: an array of FixtureEntry rows, keyed by the URL fetched.
const entryList = z.array(z.object({ url: z.string(), cursor: z.string(), sha256: sha256Hex }));

// test/fixtures/ecfr/MANIFEST.json: { files }, where `planUrl` is the plan item the bytes stand
// for when they were cut from another request (`url`).
const fileList = z.object({
  files: z.array(
    z.object({
      url: z.string(),
      planUrl: z.string().optional(),
      cursor: z.string(),
      sha256: sha256Hex,
    }),
  ),
});

const manifestShape = z.union([entryList, fileList]);

function keyOf(url: string, cursor: string): string {
  return `${url}\u0000${cursor}`;
}

function badFixtures(message: string): HabitatError {
  return { code: 'E_BAD_INPUT', message: `E_BAD_INPUT: ${message}` };
}

/**
 * The fetch log of a fixture directory: `<dir>/MANIFEST.json` and the blobs in `<dir>/blobs`.
 * Both manifest shapes in the repository are read: an array of fixture entries keyed by `url`,
 * and `{ files }` whose entries are keyed by `planUrl` when they have one, else by `url`. Fails
 * with `E_BAD_INPUT` when the manifest is missing, is not JSON of either shape, or lists one
 * `(url, cursor)` twice with different blobs.
 */
export function readFixtureLog(dir: string): Result<ReplayLog, HabitatError> {
  const path = join(dir, 'MANIFEST.json');
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    // The message names the path already, so a file system error adds only its code.
    const { code } = error as { code?: unknown };
    const reason =
      typeof code === 'string'
        ? code
        : error instanceof Error
          ? error.message.split('\n')[0]
          : String(error);
    return err(badFixtures(`cannot read ${path} (${String(reason)}); pass a fixture directory.`));
  }
  const parsed = manifestShape.safeParse(json);
  if (!parsed.success) {
    return err(
      badFixtures(`${path} is not a fixture manifest; it must list url, cursor and sha256.`),
    );
  }
  const rows = Array.isArray(parsed.data)
    ? parsed.data.map((row) => ({ url: row.url, cursor: row.cursor, sha256: row.sha256 }))
    : parsed.data.files.map((row) => ({
        url: row.planUrl ?? row.url,
        cursor: row.cursor,
        sha256: row.sha256,
      }));
  const blobsByKey = new Map<string, Sha256Hex>();
  for (const row of rows) {
    const key = keyOf(row.url, row.cursor);
    const held = blobsByKey.get(key);
    if (held !== undefined && held !== row.sha256) {
      return err(badFixtures(`${path} lists ${row.url} at cursor ${row.cursor} twice; keep one.`));
    }
    blobsByKey.set(key, row.sha256 as Sha256Hex);
  }
  return ok({
    name: path,
    blobs: new DiskBlobStore(join(dir, 'blobs')),
    lookup: (item) => blobsByKey.get(keyOf(item.url, item.cursor)),
  });
}

/**
 * A data directory's own fetch log as a replay log: the latest successful fetch of each
 * `(url, cursor)` and the directory's blob store.
 */
export function storeReplayLog(log: FetchLog, blobs: BlobStore, name: string): ReplayLog {
  return {
    name,
    blobs,
    lookup: (item) => log.last(item)?.blob ?? undefined,
  };
}
