import { DatabaseSync } from 'node:sqlite';
import type { HabitatError } from '../contracts/errors.ts';
import type { Sha256Hex } from '../contracts/ids.ts';
import type {
  ChunkDraft,
  ChunkVector,
  CommitBatch,
  CommitResult,
  FetchLogEntry,
  ManifestVersions,
  SnapshotInfo,
  SourceState,
  StoreReader,
  StoreWriter,
} from '../contracts/store.ts';
import type { IsoTimestamp } from '../core/date.ts';
import { toHex } from '../core/hash.ts';
import { err, ok, type Result } from '../core/result.ts';
import { labelsChangedAt, writeBatch } from './commit.ts';
import { StatementCache } from './context.ts';
import { canonicalPairs } from './identity.ts';
import { emptySnapshot, snapshotFromRow } from './manifest.ts';
import { createReader } from './reader.ts';
import { blob, hexId, idBytes, int, text, type Row } from './rows.ts';
import { checkSchemaVersion, schemaSql, storeError } from './schema.ts';
import { Stemmer } from './stemmer.ts';

/** The working store: the only writer, and readers over any snapshot it has committed. */
export interface WorkingStore extends StoreWriter {
  /** The newest commit number; 0 while nothing has been committed. */
  latestSeq(): number;
  /**
   * A reader over the snapshot of commit `seq` (the latest when omitted): it sees exactly the
   * record rows with `seq <= n`, whatever was committed later. Fails with `E_SNAPSHOT_NOT_FOUND`
   * for a number that is not a commit; 0 is the empty snapshot. Labels are not versioned, so it
   * also fails with `E_SNAPSHOT_NOT_FOUND` for a commit from 1 up to (not including) the one at
   * which a later batch relabelled a slot that commit can see: grouping it by today's labels would
   * be look-ahead.
   */
  reader(seq?: number): Result<StoreReader, HabitatError>;
  /** Closes the database. The store and its readers must not be used afterwards. */
  close(): void;
}

/** What `buildSnapshot` needs from a working store; not part of the public surface. */
export interface StoreInternals {
  readonly db: DatabaseSync;
  /**
   * The snapshot of commit `seq` when this store can still serve it exactly (see
   * `WorkingStore.reader`), else `E_SNAPSHOT_NOT_FOUND` saying why.
   */
  readable(seq: number): Result<SnapshotInfo, HabitatError>;
}

/** The internals of every open working store, for the snapshot builder. */
export const storeInternals = new WeakMap<WorkingStore, StoreInternals>();

const successful = 'status BETWEEN 200 AND 299';

function fetchFromRow(row: Row): FetchLogEntry {
  const hash = row.blob === null ? null : (toHex(blob(row, 'blob')) as Sha256Hex);
  return {
    url: text(row, 'url'),
    cursor: text(row, 'cursor'),
    fetchedAt: text(row, 'fetched_at') as IsoTimestamp,
    status: int(row, 'status'),
    blob: hash,
  };
}

function vectorBytes(vector: Float32Array): Uint8Array {
  const out = new Uint8Array(vector.length * 4);
  const view = new DataView(out.buffer);
  vector.forEach((value, i) => {
    view.setFloat32(i * 4, value, true);
  });
  return out;
}

function inTransaction<T>(
  db: DatabaseSync,
  write: () => Result<T, HabitatError>,
): Result<T, HabitatError> {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = write();
    db.exec(result.ok ? 'COMMIT' : 'ROLLBACK');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    return err(storeError('the commit was rolled back', error));
  }
}

function initialize(db: DatabaseSync): Result<void, HabitatError> {
  const exists = db.prepare("SELECT 1 AS present FROM sqlite_schema WHERE name = 'meta'").get();
  if (exists === undefined) {
    db.exec(`BEGIN; ${schemaSql()}; COMMIT;`);
  }
  const version = checkSchemaVersion(db);
  if (!version.ok) {
    return version;
  }
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
  return ok(undefined);
}

const versionFields = ['encodingVersion', 'chunkerVersion', 'metricMapHash'] as const;

// A store's chunks, labels and manifests come from the code versions of its latest snapshot;
// committing under other versions would mix the outputs of two builds under one set of ids.
function sameVersions(db: DatabaseSync, versions: ManifestVersions): Result<void, HabitatError> {
  const row = db.prepare('SELECT * FROM snapshot ORDER BY seq DESC LIMIT 1').get();
  if (row === undefined) {
    return ok(undefined);
  }
  const latest = snapshotFromRow(row);
  if (!latest.ok) {
    return latest;
  }
  for (const field of versionFields) {
    const held = latest.value.manifest[field];
    if (held !== versions[field]) {
      const message = `E_STORE: this store was built with ${field} ${String(held)}, not ${String(versions[field])}; rebuild it.`;
      return err({ code: 'E_STORE', message });
    }
  }
  return ok(undefined);
}

/**
 * Opens the working store at `path`, creating it with `schema.sql` when the file is new, in WAL
 * mode. `:memory:` gives a store that lives as long as the handle. Fails with `E_STORE` when the
 * file cannot be opened, holds another schema version, or its latest snapshot was computed with an
 * `encodingVersion`, `chunkerVersion` or `metricMapHash` other than `versions`' (the message names
 * the field and both values). Every snapshot it computes carries `versions`.
 */
export function openStore(
  path: string,
  versions: ManifestVersions,
): Result<WorkingStore, HabitatError> {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path);
  } catch (error) {
    return err(storeError(`cannot open ${path}`, error));
  }
  const ready = initialize(db);
  const same = ready.ok ? sameVersions(db, versions) : ready;
  if (!same.ok) {
    db.close();
    return same;
  }
  const statements = new StatementCache(db);
  const stemmer = new Stemmer();
  const empty = emptySnapshot(versions);

  const latestSeq = (): number => {
    const row = statements.get1('SELECT max(seq) AS seq FROM snapshot');
    return row?.seq === null || row === undefined ? 0 : int(row, 'seq');
  };

  const snapshotAt = (seq: number): SnapshotInfo | undefined => {
    if (seq === 0) {
      return empty;
    }
    const row = statements.get1('SELECT * FROM snapshot WHERE seq = ?', BigInt(seq));
    if (row === undefined) {
      return undefined;
    }
    const info = snapshotFromRow(row);
    if (!info.ok) {
      throw new Error(info.error.message);
    }
    return info.value;
  };

  const readable = (seq: number): Result<SnapshotInfo, HabitatError> => {
    const info = Number.isSafeInteger(seq) ? snapshotAt(seq) : undefined;
    if (info === undefined) {
      const message = `E_SNAPSHOT_NOT_FOUND: commit ${String(seq)} has no snapshot in this store.`;
      return err({ code: 'E_SNAPSHOT_NOT_FOUND', message });
    }
    const relabelled = labelsChangedAt(statements);
    if (seq > 0 && seq < relabelled) {
      const message = `E_SNAPSHOT_NOT_FOUND: commit ${String(seq)} can no longer be read exactly: commit ${String(relabelled)} relabelled slots it can see, and this store keeps only the newest labels.`;
      return err({ code: 'E_SNAPSHOT_NOT_FOUND', message });
    }
    return ok(info);
  };

  const store: WorkingStore = {
    latestSeq,

    reader(seq = latestSeq()) {
      const info = readable(seq);
      if (!info.ok) {
        return info;
      }
      return ok(
        createReader({
          db,
          seq: BigInt(seq),
          info: info.value,
          immutable: false,
          stemmer,
          statements,
        }),
      );
    },

    commit(batch: CommitBatch): Result<CommitResult, HabitatError> {
      const latest = snapshotAt(latestSeq()) ?? empty;
      return inTransaction(db, () => writeBatch({ statements, versions, latest }, batch));
    },

    recordFetch(entry: FetchLogEntry): void {
      statements
        .get(
          `INSERT OR REPLACE INTO fetch_log (url, cursor, fetched_at, status, blob)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(
          entry.url,
          entry.cursor,
          entry.fetchedAt,
          BigInt(entry.status),
          entry.blob === null ? null : idBytes(entry.blob),
        );
    },

    lastFetch(url: string, cursor: string): FetchLogEntry | undefined {
      const row = statements.get1(
        `SELECT * FROM fetch_log WHERE url = ? AND cursor = ? AND ${successful}
         ORDER BY fetched_at DESC LIMIT 1`,
        url,
        cursor,
      );
      return row === undefined ? undefined : fetchFromRow(row);
    },

    setSourceState(state: SourceState): void {
      statements
        .get(
          `INSERT OR REPLACE INTO source_state (source, normalizer_version, checked_at, detail)
           VALUES (?, ?, ?, ?)`,
        )
        .run(
          state.source,
          BigInt(state.normalizerVersion),
          state.checkedAt,
          JSON.stringify(canonicalPairs(state.detail)),
        );
    },

    chunksWithoutVectors(model: string): readonly ChunkDraft[] {
      return statements
        .all(
          `SELECT c.passage, c.n, c.heading, c.text, c.tokens FROM chunk c
           WHERE NOT EXISTS (
             SELECT 1 FROM chunk_vec v WHERE v.model = ? AND v.passage = c.passage AND v.n = c.n)
           ORDER BY c.passage, c.n`,
          model,
        )
        .map((row) => ({
          passage: hexId(row, 'passage'),
          n: int(row, 'n'),
          heading: text(row, 'heading'),
          text: text(row, 'text'),
          tokens: int(row, 'tokens'),
        }));
    },

    writeChunkVectors(model: string, rows: readonly ChunkVector[]): void {
      const held = statements.get1(
        'SELECT length(v) AS bytes FROM chunk_vec WHERE model = ?',
        model,
      );
      const width = held === undefined ? rows[0]?.vector.length : int(held, 'bytes') / 4;
      for (const row of rows) {
        if (row.vector.length !== width || row.vector.length === 0) {
          throw new RangeError(`every vector of ${model} must have ${String(width)} floats`);
        }
        const chunk = statements.get1(
          'SELECT 1 AS present FROM chunk WHERE passage = ? AND n = ?',
          idBytes(row.passage),
          BigInt(row.n),
        );
        if (chunk === undefined) {
          throw new RangeError(`no chunk ${String(row.n)} of passage ${row.passage}`);
        }
      }
      const insert = statements.get(
        'INSERT OR REPLACE INTO chunk_vec (model, passage, n, v) VALUES (?, ?, ?, ?)',
      );
      const written = inTransaction(db, () => {
        for (const row of rows) {
          insert.run(model, idBytes(row.passage), BigInt(row.n), vectorBytes(row.vector));
        }
        return ok(undefined);
      });
      if (!written.ok) {
        throw new Error(written.error.message);
      }
    },

    close(): void {
      stemmer.close();
      db.close();
    },
  };
  storeInternals.set(store, { db, readable });
  return ok(store);
}
