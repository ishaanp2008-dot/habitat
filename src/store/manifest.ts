import type { HabitatError } from '../contracts/errors.ts';
import type { IsoDate, Sha256Hex, SourceId } from '../contracts/ids.ts';
import { RECORD_KINDS, type Manifest, type RecordKind } from '../contracts/records.ts';
import type { ManifestVersions, SnapshotInfo } from '../contracts/store.ts';
import { digestSortedIds, toHex } from '../core/hash.ts';
import { err, ok, type Result } from '../core/result.ts';
import type { StatementCache } from './context.ts';
import { decodeManifest, snapshotIdOf } from './identity.ts';
import { blob, int, optText, type Row } from './rows.ts';

/** Record kinds sorted by name, the order manifests list counts in. */
export const COUNT_ORDER: readonly RecordKind[] = [...RECORD_KINDS].sort();

/**
 * The manifest of a set of records: the versions, the normalizers sorted by source id, a count for
 * every record kind (zero included) sorted by kind, and the digest of every id. Throws if an id
 * repeats: primary keys and distinct type tags rule that out for ids read from a store.
 */
export function manifestOf(
  versions: ManifestVersions,
  normalizers: ReadonlyMap<SourceId, number>,
  counts: ReadonlyMap<RecordKind, number>,
  ids: readonly Uint8Array[],
): Manifest {
  const digest = digestSortedIds(ids);
  if (!digest.ok) {
    throw new Error(`record ids do not form a set: ${digest.error.code}`);
  }
  return {
    encodingVersion: versions.encodingVersion,
    normalizers: [...normalizers].sort(([a], [b]) => (a < b ? -1 : 1)),
    chunkerVersion: versions.chunkerVersion,
    metricMapHash: versions.metricMapHash,
    counts: COUNT_ORDER.map((kind) => [kind, counts.get(kind) ?? 0] as const),
    recordsDigest: toHex(digest.value) as Sha256Hex,
  };
}

/** The manifest of the records with `seq <= n` in a database. */
export function manifestAt(
  statements: StatementCache,
  seq: bigint,
  versions: ManifestVersions,
  normalizers: ReadonlyMap<SourceId, number>,
): Manifest {
  const counts = new Map<RecordKind, number>();
  const ids: Uint8Array[] = [];
  for (const kind of RECORD_KINDS) {
    const rows = statements.all(`SELECT id FROM ${kind} WHERE seq <= ?`, seq);
    counts.set(kind, rows.length);
    for (const row of rows) {
      ids.push(blob(row, 'id'));
    }
  }
  return manifestOf(versions, normalizers, counts, ids);
}

/** The latest known date among the records with `seq <= n`, or null when there are none. */
export function publishedAt(statements: StatementCache, seq: bigint): IsoDate | null {
  const row = statements.get1(
    `SELECT max(d) AS d FROM (
       SELECT max(filed) AS d FROM filing WHERE seq <= ?1
       UNION ALL SELECT max(known_from) FROM passage WHERE seq <= ?1)`,
    seq,
  );
  return row === undefined ? null : (optText(row, 'd') as IsoDate | null);
}

/** The snapshot of an empty store under `versions`. */
export function emptySnapshot(versions: ManifestVersions): SnapshotInfo {
  const manifest = manifestOf(versions, new Map(), new Map(), []);
  return { id: snapshotIdOf(manifest), seq: 0, manifest, published: null };
}

/** A `snapshot` table row read back, its manifest decoded and its id checked against it. */
export function snapshotFromRow(row: Row): Result<SnapshotInfo, HabitatError> {
  const manifest = decodeManifest(blob(row, 'manifest'));
  if (!manifest.ok) {
    return manifest;
  }
  const id = snapshotIdOf(manifest.value);
  if (id !== toHex(blob(row, 'id'))) {
    const message = 'E_SNAPSHOT_INVALID: a snapshot row does not match its manifest.';
    return err({ code: 'E_SNAPSHOT_INVALID', message });
  }
  return ok({
    id,
    seq: int(row, 'seq'),
    manifest: manifest.value,
    published: optText(row, 'published') as IsoDate | null,
  });
}
