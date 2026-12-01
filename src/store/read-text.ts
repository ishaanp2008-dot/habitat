import { MAX_SEARCH_TERMS } from '../contracts/tools.ts';
import type { ConceptId, EntityKey, IsoDate, RecordId, SourceId } from '../contracts/ids.ts';
import type { StoredPassage } from '../contracts/records.ts';
import type {
  ChunkHit,
  ChunkQuery,
  ChunkVectors,
  ConceptHit,
  ConceptQuery,
  KnownDate,
  PassageRead,
  SourceState,
} from '../contracts/store.ts';
import type { IsoTimestamp } from '../core/date.ts';
import type { ReadContext } from './context.ts';
import { compareCitations, selectPassage } from './passages.ts';
import { blob, hexId, idBytes, int, optText, passageFromRow, text, type Row } from './rows.ts';

/** Every version of one citation, ordered by `(validFrom, knownFrom, id)`. */
export function readPassageVersions(
  ctx: ReadContext,
  entity: EntityKey,
  path: string,
): StoredPassage[] {
  return ctx.statements
    .all(
      `SELECT * FROM passage WHERE entity = ? AND path = ? AND seq <= ?
       ORDER BY valid_from, known_from, id`,
      entity,
      path,
      ctx.seq,
    )
    .map(passageFromRow);
}

/** The version of a citation in force on `validAt` as known at `known`; see `selectPassage`. */
export function readPassageAt(
  ctx: ReadContext,
  entity: EntityKey,
  path: string,
  validAt: IsoDate,
  known: KnownDate,
): PassageRead {
  return selectPassage(readPassageVersions(ctx, entity, path), validAt, known);
}

/** One passage version by id. */
export function readPassage(ctx: ReadContext, id: RecordId): StoredPassage | undefined {
  const row = ctx.statements.get1(
    'SELECT * FROM passage WHERE id = ? AND seq <= ?',
    idBytes(id),
    ctx.seq,
  );
  return row === undefined ? undefined : passageFromRow(row);
}

/** Every citation of a part with any version, in document order (`compareCitations`). */
export function readPassagePaths(ctx: ReadContext, entity: EntityKey): string[] {
  return ctx.statements
    .all('SELECT DISTINCT path FROM passage WHERE entity = ? AND seq <= ?', entity, ctx.seq)
    .map((row) => text(row, 'path'))
    .sort(compareCitations);
}

const frequentCache = new WeakMap<ReadContext, ReadonlySet<string>>();

// Stems in more than half of the chunks the index holds. An exported file indexes exactly its
// snapshot; the working store's index holds every chunk it has, whatever the snapshot read.
function frequentStems(ctx: ReadContext): ReadonlySet<string> {
  const cached = frequentCache.get(ctx);
  if (cached !== undefined) {
    return cached;
  }
  const stems = new Set(
    ctx.statements
      .all(
        `SELECT term FROM chunk_fts_vocab
         WHERE doc * 2 > (SELECT count(*) FROM chunk) ORDER BY term`,
      )
      .map((row) => text(row, 'term')),
  );
  if (ctx.immutable) {
    frequentCache.set(ctx, stems);
  }
  return stems;
}

/**
 * The stems of `text` as FTS5 makes them, in order of first occurrence, each once. Stems of the
 * committed stop words and stems found in more than half of the indexed chunks are removed.
 */
export function readLexicalTerms(ctx: ReadContext, text: string): string[] {
  const stop = ctx.stemmer.stopStems();
  const frequent = frequentStems(ctx);
  const seen = new Set<string>();
  for (const stem of ctx.stemmer.stems(text)) {
    if (!stop.has(stem) && !frequent.has(stem)) {
      seen.add(stem);
    }
  }
  return [...seen];
}

function matchExpression(ctx: ReadContext, terms: readonly string[], mode: 'and' | 'or'): string {
  return terms
    .slice(0, MAX_SEARCH_TERMS)
    .map((term) => `"${ctx.stemmer.queryWord(term).replaceAll('"', '""')}"`)
    .join(mode === 'and' ? ' AND ' : ' OR ');
}

function score(rank: number): number {
  // bm25() is lower for better matches; negated and rounded so that ties are exact.
  return Math.round(-rank * 1e6) / 1e6 + 0;
}

function upToDate(ctx: ReadContext, entity: EntityKey): IsoDate {
  const row = ctx.statements.get1(
    `SELECT to_date FROM coverage WHERE scope = ? AND kind = 'ecfr_part' AND seq <= ?
     ORDER BY as_of DESC, id DESC LIMIT 1`,
    entity,
    ctx.seq,
  );
  const to = row === undefined ? null : optText(row, 'to_date');
  return (to ?? '9999-12-31') as IsoDate;
}

/**
 * Chunks matching every term (`and`) or any term (`or`), at most `limit`, ordered by
 * `(score rounded to 6 decimals descending, chunk)`. Only the first `MAX_SEARCH_TERMS` terms are
 * used, each quoted, so no term is read as FTS syntax; no terms means no hits. With `at` null, a
 * chunk counts when its passage is the version in force at its part's `up_to_date_as_of` (the
 * `to` of the part's `ecfr_part` coverage; with no coverage, the last version) under latest
 * knowledge; otherwise when it is the version `passageAt` selects at `at`. Scores come from the
 * statistics of the index read: in an exported file, exactly the chunks of its snapshot.
 */
export function readSearchChunks(ctx: ReadContext, query: ChunkQuery): ChunkHit[] {
  if (query.terms.length === 0 || query.limit < 1) {
    return [];
  }
  const rows = ctx.statements.all(
    `WITH hits AS MATERIALIZED (
       SELECT rowid AS chunk, bm25(chunk_fts) AS rank FROM chunk_fts WHERE chunk_fts MATCH ?1)
     SELECT h.chunk, h.rank, c.passage, c.n, c.heading, c.text, c.tokens, p.entity, p.path
     FROM hits h JOIN chunk c ON c.rowid = h.chunk JOIN passage p ON p.id = c.passage
     WHERE p.seq <= ?2 AND (?3 IS NULL OR p.entity = ?3)`,
    matchExpression(ctx, query.terms, query.mode),
    ctx.seq,
    query.entity,
  );
  const selected = new Map<string, RecordId | null>();
  const isSelected = (row: Row): boolean => {
    const entity = text(row, 'entity') as EntityKey;
    const path = text(row, 'path');
    const id = `${entity}\u0000${path}`;
    if (!selected.has(id)) {
      const validAt = query.at?.validAt ?? upToDate(ctx, entity);
      const read = readPassageAt(ctx, entity, path, validAt, query.at?.known ?? 'latest');
      selected.set(id, read.status === 'in_force' ? read.passage.id : null);
    }
    return selected.get(id) === hexId(row, 'passage');
  };
  return rows
    .filter(isSelected)
    .map((row) => ({
      chunk: int(row, 'chunk'),
      passage: hexId(row, 'passage'),
      n: int(row, 'n'),
      heading: text(row, 'heading'),
      text: text(row, 'text'),
      tokens: int(row, 'tokens'),
      score: score(Number(row.rank)),
    }))
    .sort((a, b) => b.score - a.score || a.chunk - b.chunk)
    .slice(0, query.limit);
}

/**
 * Concepts whose indexed label or description matches, at most `limit`, ordered by
 * `(score rounded to 6 decimals descending, concept)`. The index holds one row per concept key, the
 * text of the newest version the database holds: in an exported file, the current version of its
 * snapshot. A key counts when its indexed text is that of its current version at the snapshot (the
 * version `concept` returns) and, with `entity` set, the snapshot holds an assertion of that
 * entity. So every hit is exact, and in the working store a read of an earlier commit does not
 * find a key whose text a later commit changed.
 */
export function readSearchConcepts(ctx: ReadContext, query: ConceptQuery): ConceptHit[] {
  if (query.terms.length === 0 || query.limit < 1) {
    return [];
  }
  const rows = ctx.statements.all(
    `WITH hits AS MATERIALIZED (
       SELECT key, label, description, bm25(concept_fts) AS rank
       FROM concept_fts WHERE concept_fts MATCH ?1)
     SELECT h.key, h.label, h.description, h.rank FROM hits h
     WHERE EXISTS (
       SELECT 1 FROM concept c
       WHERE c.key = h.key AND c.seq <= ?2
       AND c.label IS h.label AND c.description IS h.description
       AND NOT EXISTS (
         SELECT 1 FROM concept d WHERE d.key = c.key AND d.seq <= ?2
         AND (d.as_of > c.as_of OR (d.as_of = c.as_of AND d.id > c.id))))
     AND (?3 IS NULL OR h.key IN (
       SELECT s.concept FROM slot s JOIN assertion a ON a.slot = s.id
       WHERE s.entity = ?3 AND a.seq <= ?2))`,
    matchExpression(ctx, query.terms, query.mode),
    ctx.seq,
    query.entity,
  );
  return rows
    .map((row) => ({
      concept: text(row, 'key') as ConceptId,
      label: optText(row, 'label'),
      description: optText(row, 'description'),
      score: score(Number(row.rank)),
    }))
    .sort(
      (a, b) => b.score - a.score || (a.concept < b.concept ? -1 : a.concept > b.concept ? 1 : 0),
    )
    .slice(0, query.limit);
}

/** Decodes little-endian float32 bytes. */
export function floatsFromBytes(bytes: Uint8Array): Float32Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Float32Array(bytes.byteLength / 4);
  for (let i = 0; i < out.length; i++) {
    out[i] = view.getFloat32(i * 4, true);
  }
  return out;
}

/** The vectors of `model` for the snapshot's chunks, ordered by chunk; undefined when none. */
export function readChunkVectors(ctx: ReadContext, model: string): ChunkVectors | undefined {
  const rows = ctx.statements.all(
    `SELECT c.rowid AS chunk, v.v FROM chunk_vec v
     JOIN chunk c ON c.passage = v.passage AND c.n = v.n
     JOIN passage p ON p.id = c.passage
     WHERE v.model = ? AND p.seq <= ? ORDER BY c.rowid`,
    model,
    ctx.seq,
  );
  const first = rows[0];
  if (first === undefined) {
    return undefined;
  }
  const dim = blob(first, 'v').byteLength / 4;
  const vectors = new Float32Array(rows.length * dim);
  rows.forEach((row, i) => {
    const floats = floatsFromBytes(blob(row, 'v'));
    if (floats.length !== dim) {
      throw new TypeError(`vectors of ${model} differ in length`);
    }
    vectors.set(floats, i * dim);
  });
  return { model, dim, chunks: rows.map((row) => int(row, 'chunk')), vectors };
}

/** What each source last reported about itself, ordered by source. */
export function readSourceStates(ctx: ReadContext): SourceState[] {
  return ctx.statements.all('SELECT * FROM source_state ORDER BY source').map((row) => {
    const detail: unknown = JSON.parse(text(row, 'detail'));
    if (!Array.isArray(detail)) {
      throw new TypeError('source_state.detail is not a JSON array');
    }
    return {
      source: text(row, 'source') as SourceId,
      normalizerVersion: int(row, 'normalizer_version'),
      checkedAt: optText(row, 'checked_at') as IsoTimestamp | null,
      detail: detail as [string, string][],
    };
  });
}
