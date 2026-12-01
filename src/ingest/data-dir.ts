import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { HabitatError } from '../contracts/errors.ts';
import { CANONICAL_ENCODING_VERSION } from '../contracts/records.ts';
import type { ManifestVersions } from '../contracts/store.ts';
import { err, type Result } from '../core/result.ts';
import { metricMapHash } from '../sources/sec/metrics.ts';
import { openStore, type WorkingStore } from '../store/working.ts';
import { CHUNKER_VERSION } from '../text/chunk.ts';

/** The build-time code versions of this checkout, which every manifest it computes carries. */
export const CODE_VERSIONS: ManifestVersions = {
  encodingVersion: CANONICAL_ENCODING_VERSION,
  chunkerVersion: CHUNKER_VERSION,
  metricMapHash: metricMapHash(),
};

/** The files of a data directory. */
export interface DataPaths {
  readonly root: string;
  /** The working store, `<data>/work.db`. */
  readonly workDb: string;
  /** The blob cache, `<data>/blobs/<sha256>`. */
  readonly blobs: string;
  /** Exported snapshots, `<data>/snapshots/<id>.habitat`. */
  readonly snapshots: string;
}

/** The paths of the data directory `root`; nothing is created. */
export function dataPaths(root: string): DataPaths {
  return {
    root,
    workDb: join(root, 'work.db'),
    blobs: join(root, 'blobs'),
    snapshots: join(root, 'snapshots'),
  };
}

/**
 * Opens the working store of a data directory with `CODE_VERSIONS`, creating the directory and the
 * store when they do not exist. Fails with `E_STORE` when either cannot be created or opened, or
 * the store was built by other code versions.
 */
export function openDataStore(paths: DataPaths): Result<WorkingStore, HabitatError> {
  try {
    mkdirSync(paths.root, { recursive: true });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return err({
      code: 'E_STORE',
      message: `E_STORE: cannot create ${paths.root} (${reason}); pass another --data.`,
    });
  }
  return openStore(paths.workDb, CODE_VERSIONS);
}
