import { mkdirSync, renameSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { HabitatError } from '../contracts/errors.ts';
import type { SnapshotId, SourceId } from '../contracts/ids.ts';
import { RECORD_KINDS, type RecordKind } from '../contracts/records.ts';
import { ECFR_IMPORT_IN_PROGRESS_DETAIL, type StoreReader } from '../contracts/store.ts';
import { toHex } from '../core/hash.ts';
import { err, ok, type Result } from '../core/result.ts';
import { StatementCache } from './context.ts';
import { chunkProblem, CURRENT_CONCEPTS, fullTextProblem } from './derived.ts';
import { recordIdBytes, snapshotIdOf } from './identity.ts';
import { manifestOf, publishedAt, snapshotFromRow } from './manifest.ts';
import { createReader } from './reader.ts';
import { recordFromRow, text, type Row } from './rows.ts';
import { checkSchemaVersion, schemaSql, storeError } from './schema.ts';
import { Stemmer } from './stemmer.ts';
import { storeInternals, type WorkingStore } from './working.ts';

/** The file name extension of an exported snapshot. */
export const SNAPSHOT_EXTENSION = '.habitat';

/** A snapshot file that was written: its id and where it is. */
export interface BuiltSnapshot {
  readonly id: SnapshotId;
  readonly path: string;
}

/** A reader over an exported snapshot file, opened read-only. */
export interface SnapshotFile extends StoreReader {
  /** Closes the file. The reader must not be used afterwards. */
  close(): void;
}

function invalid(message: string): HabitatError {
  return { code: 'E_SNAPSHOT_INVALID', message: `E_SNAPSHOT_INVALID: ${message}` };
}

// Parents before children: the schema enforces foreign keys in the new file too.
const copyStatements = [
  ...['entity', 'concept', 'filing', 'slot', 'assertion', 'passage', 'coverage'].map(
    (kind) => `INSERT INTO out.${kind} SELECT * FROM main.${kind} WHERE seq <= ?1 ORDER BY id`,
  ),
  // Per entity, only the label set a read of commit n uses.
  `INSERT INTO out.label_set SELECT entity, max(seq) FROM main.label_set
   WHERE seq <= ?1 GROUP BY entity ORDER BY entity`,
  `INSERT INTO out.period_label SELECT l.* FROM main.period_label l
   JOIN out.label_set g ON g.entity = l.entity AND g.seq = l.seq
   WHERE l.seq <= ?1 ORDER BY l.slot, l.seq`,
  `INSERT INTO out.chunk SELECT c.* FROM main.chunk c
   JOIN main.passage p ON p.id = c.passage WHERE p.seq <= ?1 ORDER BY c.rowid`,
  `INSERT INTO out.chunk_vec SELECT v.* FROM main.chunk_vec v
   JOIN main.passage p ON p.id = v.passage WHERE p.seq <= ?1
   AND EXISTS (SELECT 1 FROM main.chunk c WHERE c.passage = v.passage AND c.n = v.n)
   ORDER BY v.model, v.passage, v.n`,
  'INSERT INTO out.snapshot SELECT * FROM main.snapshot WHERE seq = ?1',
];

const finishStatements = `
  INSERT INTO chunk_fts (chunk_fts) VALUES ('rebuild');
  INSERT INTO concept_fts (key, label, description) ${CURRENT_CONCEPTS};
  INSERT INTO chunk_fts (chunk_fts) VALUES ('optimize');
  INSERT INTO concept_fts (concept_fts) VALUES ('optimize');
  PRAGMA journal_mode = DELETE;
  VACUUM;`;

// Whether the eCFR source state says the newest titles.json fetched reported an import in progress.
// A detail that is not JSON fails with E_STORE rather than throwing.
function importInProgress(db: DatabaseSync): Result<boolean, HabitatError> {
  const row = db.prepare("SELECT detail FROM source_state WHERE source = 'ecfr'").get();
  if (row === undefined) {
    return ok(false);
  }
  let detail: unknown;
  try {
    detail = JSON.parse(text(row, 'detail'));
  } catch (error) {
    return err(storeError('the ecfr source_state.detail is not JSON', error));
  }
  return ok(
    Array.isArray(detail) &&
      detail.some(
        (pair) =>
          Array.isArray(pair) && pair[0] === ECFR_IMPORT_IN_PROGRESS_DETAIL && pair[1] === 'true',
      ),
  );
}

/**
 * Writes the snapshot of commit `seq` to `<dir>/<snapshot id>.habitat`: a self-contained database
 * with the record rows of `seq <= n`, the label set of each entity that a read of commit `seq`
 * uses, the chunks and vectors of its passages, a full-text index over exactly those chunks and the
 * current concepts, its one snapshot row, and the source states held at build time. The file is
 * finished with `journal_mode=delete` and `VACUUM`, so it opens read-only with no sidecar files. An
 * existing file of the same name is replaced. Fails with `E_ECFR_IMPORT_IN_PROGRESS`, writing
 * nothing, while the `ecfr` source state records an import in progress
 * (`ECFR_IMPORT_IN_PROGRESS_DETAIL`); with `E_SNAPSHOT_NOT_FOUND` when `seq` is not a commit; and
 * with `E_STORE` when the file cannot be written or the `ecfr` source state's detail is not JSON.
 * The labels a read of the latest commit uses can still change through a later batch that adds no
 * records, which writes its label sets at that commit; rebuild the latest commit's file after such
 * a batch. `verifySnapshot` does not check labels, so it passes the file built before it too.
 */
export function buildSnapshot(
  store: WorkingStore,
  seq: number,
  dir: string,
): Result<BuiltSnapshot, HabitatError> {
  const internals = storeInternals.get(store);
  if (internals === undefined) {
    throw new TypeError('buildSnapshot takes a store returned by openStore');
  }
  const importing = importInProgress(internals.db);
  if (!importing.ok) {
    return importing;
  }
  if (importing.value) {
    const message =
      'E_ECFR_IMPORT_IN_PROGRESS: the eCFR reported an import in progress when it was last checked; ingest again after it ends, then build.';
    return err({ code: 'E_ECFR_IMPORT_IN_PROGRESS', message });
  }
  if (seq === 0) {
    const message = 'E_SNAPSHOT_NOT_FOUND: commit 0 is the empty snapshot, which has no file.';
    return err({ code: 'E_SNAPSHOT_NOT_FOUND', message });
  }
  const readable = internals.readable(seq);
  if (!readable.ok) {
    return readable;
  }
  const info = readable.value;
  const path = join(dir, `${info.id}${SNAPSHOT_EXTENSION}`);
  const partial = `${path}.partial`;
  const { db } = internals;
  try {
    mkdirSync(dir, { recursive: true });
    rmSync(partial, { force: true });
    rmSync(`${partial}-journal`, { force: true });
    const fresh = new DatabaseSync(partial);
    try {
      fresh.exec(schemaSql());
    } finally {
      fresh.close();
    }
    db.prepare('ATTACH DATABASE ? AS out').run(partial);
    try {
      db.exec('BEGIN');
      for (const sql of copyStatements) {
        db.prepare(sql).run(BigInt(seq));
      }
      db.exec('INSERT INTO out.source_state SELECT * FROM main.source_state ORDER BY source');
      db.exec('COMMIT');
    } finally {
      if (db.isTransaction) {
        db.exec('ROLLBACK');
      }
      db.exec('DETACH DATABASE out');
    }
    const file = new DatabaseSync(partial);
    try {
      file.exec(finishStatements);
    } finally {
      file.close();
    }
    renameSync(partial, path);
  } catch (error) {
    removePartial(partial);
    return err(storeError(`cannot write ${path}`, error));
  }
  return ok({ id: info.id, path });
}

function openReadOnly(path: string): Result<DatabaseSync, HabitatError> {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path, { readOnly: true });
  } catch (error) {
    return err(storeError(`cannot open ${path}`, error));
  }
  // SQLite opens any file lazily and throws on the first read of one that is not a database, so
  // the schema check can throw; the handle is closed on every failure so the file stays deletable.
  let version: Result<void, HabitatError>;
  try {
    version = checkSchemaVersion(db);
  } catch (error) {
    version = err(storeError(`cannot read ${path} as a snapshot`, error));
  }
  if (!version.ok) {
    db.close();
    return version;
  }
  return ok(db);
}

function onlySnapshotRow(db: DatabaseSync): Result<Row, HabitatError> {
  const rows = db.prepare('SELECT * FROM snapshot').all();
  const [row] = rows;
  return rows.length === 1 && row !== undefined
    ? ok(row)
    : err(invalid(`a snapshot file holds exactly one snapshot row, not ${String(rows.length)}.`));
}

/**
 * Opens an exported snapshot file read-only and serves reads from it. Fails with `E_STORE` when
 * the file cannot be opened or has another schema version, and `E_SNAPSHOT_INVALID` when it does
 * not hold exactly one snapshot row matching its manifest. It does not recompute record ids;
 * `verifySnapshot` does.
 */
export function openSnapshot(path: string): Result<SnapshotFile, HabitatError> {
  const opened = openReadOnly(path);
  if (!opened.ok) {
    return opened;
  }
  const db = opened.value;
  const row = onlySnapshotRow(db);
  const info = row.ok ? snapshotFromRow(row.value) : row;
  if (!info.ok) {
    db.close();
    return info;
  }
  const stemmer = new Stemmer();
  const statements = new StatementCache(db);
  const seq = BigInt(info.value.seq);
  const reader = createReader({ db, seq, info: info.value, immutable: true, stemmer, statements });
  return ok({
    ...reader,
    close: () => {
      stemmer.close();
      db.close();
    },
  });
}

function recompute(db: DatabaseSync, path: string): Result<SnapshotId, HabitatError> {
  const row = onlySnapshotRow(db);
  const info = row.ok ? snapshotFromRow(row.value) : row;
  if (!info.ok) {
    return info;
  }
  const { id, seq, manifest } = info.value;
  const counts = new Map<RecordKind, number>();
  const ids: Uint8Array[] = [];
  for (const kind of RECORD_KINDS) {
    let count = 0;
    for (const stored of db.prepare(`SELECT * FROM ${kind}`).iterate()) {
      const record = recordFromRow(kind, stored);
      const bytes = recordIdBytes(record);
      if (toHex(bytes) !== record.record.id) {
        return err(invalid(`the ${kind} row ${record.record.id} does not hash to its id.`));
      }
      if (record.record.seq > seq) {
        return err(invalid(`the ${kind} row ${record.record.id} is newer than the snapshot.`));
      }
      ids.push(bytes);
      count += 1;
    }
    counts.set(kind, count);
  }
  const normalizers = new Map<SourceId, number>(manifest.normalizers);
  if (snapshotIdOf(manifestOf(manifest, normalizers, counts, ids)) !== id) {
    return err(invalid('the rows do not give the manifest the file records.'));
  }
  const published = publishedAt(new StatementCache(db), BigInt(seq));
  if (published !== info.value.published) {
    const stored = String(info.value.published);
    return err(
      invalid(`the file records published ${stored}, but its rows give ${String(published)}.`),
    );
  }
  const derived = chunkProblem(db) ?? fullTextProblem(db);
  if (derived !== undefined) {
    return err(invalid(derived));
  }
  if (basename(path) !== `${id}${SNAPSHOT_EXTENSION}`) {
    return err(invalid(`the file is named ${basename(path)}, not after its id ${id}.`));
  }
  return ok(id);
}

/**
 * Checks a snapshot file against its own content, in this order: every record row hashes to its id
 * and is no newer than the snapshot; the counts and the digest of those ids give the manifest
 * stored in the file, and the manifest hashes to the stored snapshot id; the stored `published`
 * date is the latest known date of those rows; the `chunk` rows are exactly what the chunker cuts
 * from the passage rows (`chunkProblem`); `chunk_fts` and `concept_fts` index exactly the rows
 * they cover, and `concept_fts` holds the current version of each concept (`fullTextProblem`);
 * and the file is named by the id. Returns the id; any mismatch fails with `E_SNAPSHOT_INVALID`,
 * and a file that cannot be opened with `E_STORE`. It does not check the fiscal labels
 * (`label_set`, `period_label`), which the records alone do not determine, the chunk vectors,
 * which depend on model weights, the source states, or which rowid each chunk has.
 */
export function verifySnapshot(path: string): Result<SnapshotId, HabitatError> {
  const opened = openReadOnly(path);
  if (!opened.ok) {
    return opened;
  }
  try {
    return recompute(opened.value, path);
  } catch (error) {
    return err(invalid(error instanceof Error ? error.message : String(error)));
  } finally {
    opened.value.close();
  }
}

/**
 * Removes a half-written snapshot file. The path may not be reachable at all (a parent that is a
 * file, for one), and that failure must not replace the error being reported.
 */
function removePartial(partial: string): void {
  try {
    rmSync(partial, { force: true });
  } catch {
    // Nothing was written there, so there is nothing to remove.
  }
}
