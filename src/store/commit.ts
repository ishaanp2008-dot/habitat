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
  EntityLabels,
  ManifestVersions,
  SnapshotInfo,
} from '../contracts/store.ts';
import { toHex } from '../core/hash.ts';
import { err, ok, type Result } from '../core/result.ts';
import type { StatementCache } from './context.ts';
import { encodeManifest, recordIdBytes, snapshotIdOf } from './identity.ts';
import { manifestAt, publishedAt } from './manifest.ts';
import { INSERT_SQL, blob, idBytes, insertParams, int, optInt, text } from './rows.ts';

function conflict(accession: string): HabitatError {
  return {
    code: 'E_SEC_FILING_CONFLICT',
    message: `E_SEC_FILING_CONFLICT: two different filings for accession ${accession}; nothing was committed.`,
  };
}

// A concept version is indexed only when no earlier version of its key has the same text, so a
// key's index rows stay distinct and a search joins each to at most one current version.
function indexConcept(statements: StatementCache, draft: Draft & { kind: 'concept' }): void {
  const { key, label, description } = draft.record;
  const seen = statements.get1(
    'SELECT 1 AS seen FROM concept WHERE key = ? AND label IS ? AND description IS ? LIMIT 1',
    key,
    label,
    description,
  );
  if (seen === undefined) {
    statements
      .get('INSERT INTO concept_fts (key, label, description) VALUES (?, ?, ?)')
      .run(key, label, description);
  }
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
    if (draft.kind === 'concept') {
      indexConcept(statements, draft);
    }
    statements.get(INSERT_SQL[draft.kind]).run(...insertParams(draft, id, seq));
    added.set(draft.kind, (added.get(draft.kind) ?? 0) + 1);
  }
  return ok({ added, unchanged });
}

// The `meta` key holding the commit at which a label of an earlier slot last changed.
const LABELS_SEQ_KEY = 'labels_seq';

/**
 * The commit at which a label of a slot already visible to an earlier snapshot was last added,
 * changed or removed; 0 when none ever was. `period_label` holds only the newest labels, so a read
 * of any commit from 1 up to this one would group slots by labels computed from later data.
 */
export function labelsChangedAt(statements: StatementCache): number {
  const row = statements.get1('SELECT value FROM meta WHERE key = ?', LABELS_SEQ_KEY);
  return row === undefined ? 0 : Number(text(row, 'value'));
}

// The labels of `entity`'s slots that an earlier snapshot can see (slot seq <= `before`), each
// written as one string so two sets compare by value.
function visibleLabels(
  statements: StatementCache,
  entity: string,
  before: bigint,
): Map<string, string> {
  const rows = statements.all(
    `SELECT l.slot, l.fiscal_year, l.class, l.quarter, l.basis, l.label_check FROM period_label l
     JOIN slot s ON s.id = l.slot WHERE l.entity = ? AND s.seq <= ?`,
    entity,
    before,
  );
  return new Map(
    rows.map((row) => {
      const quarter = optInt(row, 'quarter');
      const label = [
        String(int(row, 'fiscal_year')),
        text(row, 'class'),
        quarter === null ? '' : String(quarter),
        text(row, 'basis'),
        text(row, 'label_check'),
      ];
      return [toHex(blob(row, 'slot')), label.join('|')];
    }),
  );
}

const sameLabels = (a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean =>
  a.size === b.size && [...a].every(([slot, label]) => b.get(slot) === label);

/**
 * Replaces each entity's labels. Returns whether a label of a slot with `seq <= before` (one that
 * an earlier snapshot can see) was added, changed or removed.
 */
function writeLabels(
  statements: StatementCache,
  labels: readonly EntityLabels[],
  before: bigint,
): boolean {
  const insert = statements.get(
    `INSERT INTO period_label (slot, entity, fiscal_year, class, quarter, basis, label_check)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  let relabelled = false;
  for (const { entity, labels: list } of labels) {
    const held = visibleLabels(statements, entity, before);
    statements.get('DELETE FROM period_label WHERE entity = ?').run(entity);
    for (const { slot, label, basis, check } of list) {
      const quarter = label.periodClass === 'instant' ? BigInt(label.quarter) : null;
      insert.run(
        idBytes(slot),
        entity,
        BigInt(label.fiscalYear),
        label.periodClass,
        quarter,
        basis,
        check,
      );
    }
    relabelled ||= !sameLabels(held, visibleLabels(statements, entity, before));
  }
  return relabelled;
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
 * are written. Labels and chunks are written either way. When the batch adds, changes or removes a
 * label of a slot an earlier snapshot can see, the commit it belongs to (the new one, or the
 * latest when nothing is new) is recorded as `labelsChangedAt`. A filing that differs from a
 * stored one (or an earlier one in the batch) with the same accession fails with
 * `E_SEC_FILING_CONFLICT`, and the caller rolls back. A normalizer version other than the one this store already holds for
 * the source fails with `E_STORE` before anything is written.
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
  if (writeLabels(statements, batch.labels, BigInt(latest.seq))) {
    statements
      .get(
        `INSERT INTO meta (key, value) VALUES (?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      )
      .run(LABELS_SEQ_KEY, String(total === 0 ? latest.seq : seq));
  }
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
