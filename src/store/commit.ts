import type { HabitatError } from '../contracts/errors.ts';
import type { SourceId } from '../contracts/ids.ts';
import {
  RECORD_KINDS,
  RECORD_TYPE_TAGS,
  type Draft,
  type RecordKind,
} from '../contracts/records.ts';
import type {
  ChunkDraft,
  CommitBatch,
  CommitResult,
  ManifestVersions,
  SnapshotInfo,
} from '../contracts/store.ts';
import { err, ok, type Result } from '../core/result.ts';
import type { StatementCache } from './context.ts';
import { encodeManifest, recordIdBytes, snapshotIdOf } from './identity.ts';
import { writeLabels } from './labels.ts';
import { manifestAt, publishedAt } from './manifest.ts';
import { INSERT_SQL, idBytes, insertParams, int } from './rows.ts';

function conflict(accession: string): HabitatError {
  return {
    code: 'E_SEC_FILING_CONFLICT',
    message: `E_SEC_FILING_CONFLICT: two different filings for accession ${accession}; nothing was committed.`,
  };
}

// Called after the concept row is inserted. concept_fts holds one row per key, the text of the
// greatest (as_of, id) stored, so a new version replaces the key's row only when it is that one.
// The delete scans the whole index (key is UNINDEXED there), so it runs only when the key had a
// row. Each version that becomes a key's newest therefore costs one pass over every indexed key,
// and an ingest costs about (such versions) x (keys) row visits. Accepted for v0.1, whose corpus is
// small; a key-to-rowid table would make the delete a lookup.
function indexConcept(
  statements: StatementCache,
  draft: Draft & { kind: 'concept' },
  id: Uint8Array,
): void {
  const { key, label, description, asOf } = draft.record;
  const newer = statements.get1(
    `SELECT 1 AS newer FROM concept
     WHERE key = ?1 AND (as_of > ?2 OR (as_of = ?2 AND id > ?3)) LIMIT 1`,
    key,
    asOf,
    id,
  );
  if (newer !== undefined) {
    return;
  }
  const held = statements.get1(
    'SELECT 1 AS held FROM concept WHERE key = ? AND id <> ? LIMIT 1',
    key,
    id,
  );
  if (held !== undefined) {
    statements.get('DELETE FROM concept_fts WHERE key = ?').run(key);
  }
  statements
    .get('INSERT INTO concept_fts (key, label, description) VALUES (?, ?, ?)')
    .run(key, label, description);
}

interface Inserted {
  readonly added: ReadonlyMap<RecordKind, number>;
  readonly unchanged: number;
}

function insertDrafts(
  statements: StatementCache,
  drafts: readonly Draft[],
  seq: bigint,
): Result<Inserted, HabitatError> {
  // Parents before children, whatever the batch order: the schema enforces foreign keys.
  const ordered = [...drafts].sort((a, b) => RECORD_TYPE_TAGS[a.kind] - RECORD_TYPE_TAGS[b.kind]);
  const added = new Map<RecordKind, number>();
  let unchanged = 0;
  for (const draft of ordered) {
    const id = recordIdBytes(draft);
    if (statements.get1(`SELECT 1 AS seen FROM ${draft.kind} WHERE id = ?`, id) !== undefined) {
      unchanged += 1;
      continue;
    }
    if (draft.kind === 'filing') {
      const held = statements.get1(
        'SELECT 1 AS seen FROM filing WHERE accession = ?',
        draft.record.accession,
      );
      if (held !== undefined) {
        return err(conflict(draft.record.accession));
      }
    }
    statements.get(INSERT_SQL[draft.kind]).run(...insertParams(draft, id, seq));
    if (draft.kind === 'concept') {
      indexConcept(statements, draft, id);
    }
    added.set(draft.kind, (added.get(draft.kind) ?? 0) + 1);
  }
  return ok({ added, unchanged });
}

function writeChunks(statements: StatementCache, chunks: readonly ChunkDraft[]): void {
  const insert = statements.get(
    `INSERT INTO chunk (passage, n, heading, text, tokens) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (passage, n) DO NOTHING RETURNING rowid`,
  );
  const index = statements.get('INSERT INTO chunk_fts (rowid, heading, text) VALUES (?, ?, ?)');
  for (const chunk of chunks) {
    const row = insert.get(
      idBytes(chunk.passage),
      BigInt(chunk.n),
      chunk.heading,
      chunk.text,
      BigInt(chunk.tokens),
    );
    if (row !== undefined) {
      index.run(BigInt(int(row, 'rowid')), chunk.heading, chunk.text);
    }
  }
}

/** What a commit needs to know about the store before it writes. */
export interface CommitState {
  readonly statements: StatementCache;
  readonly versions: ManifestVersions;
  readonly latest: SnapshotInfo;
}

/**
 * Writes one batch inside the caller's transaction. Records whose id is new get `seq` = the latest
 * commit + 1; when at least one is new, a `commit_log` row and the snapshot row of the new state
 * are written. Labels and chunks are written either way: each label set applies from the new
 * commit, or from the latest one when nothing is new, so the snapshots of earlier commits keep
 * their labels. A filing that differs from a stored one (or an earlier one in the batch) with the
 * same accession fails with `E_SEC_FILING_CONFLICT`, and the caller rolls back. A normalizer
 * version other than the one this store already holds for the source fails with `E_STORE` before
 * anything is written.
 */
export function writeBatch(
  state: CommitState,
  batch: CommitBatch,
): Result<CommitResult, HabitatError> {
  const { statements, versions, latest } = state;
  const normalizers = new Map<SourceId, number>(latest.manifest.normalizers);
  const held = normalizers.get(batch.source);
  if (held !== undefined && held !== batch.normalizerVersion) {
    const message = `E_STORE: this store holds ${batch.source} normalizer version ${String(held)}, not ${String(batch.normalizerVersion)}; rebuild it.`;
    return err({ code: 'E_STORE', message });
  }
  const seq = BigInt(latest.seq + 1);
  const inserted = insertDrafts(statements, batch.drafts, seq);
  if (!inserted.ok) {
    return inserted;
  }
  const { added, unchanged } = inserted.value;
  const addedList = RECORD_KINDS.map((kind) => [kind, added.get(kind) ?? 0] as const);
  const total = addedList.reduce((sum, [, count]) => sum + count, 0);
  writeLabels(statements, batch.labels, total === 0 ? BigInt(latest.seq) : seq);
  writeChunks(statements, batch.chunks);
  if (total === 0) {
    return ok({ seq: null, added: addedList, unchanged, snapshot: latest.id });
  }
  normalizers.set(batch.source, batch.normalizerVersion);
  const manifest = manifestAt(statements, seq, versions, normalizers);
  const id = snapshotIdOf(manifest);
  statements
    .get('INSERT INTO commit_log (seq, source, added) VALUES (?, ?, ?)')
    .run(seq, batch.source, BigInt(total));
  statements
    .get('INSERT INTO snapshot (id, seq, manifest, published) VALUES (?, ?, ?, ?)')
    .run(idBytes(id), seq, encodeManifest(manifest), publishedAt(statements, seq));
  return ok({ seq: Number(seq), added: addedList, unchanged, snapshot: id });
}
