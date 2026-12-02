import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { ConceptId, EntityKey, IsoDate, RecordId, SourceId } from '../contracts/ids.ts';
import type { ChunkHit, ConceptHit, KnownDate } from '../contracts/store.ts';
import { MAX_QUERY_CHARS, MAX_SEARCH_TERMS } from '../contracts/tools.ts';
import { toHex } from '../core/hash.ts';
import { matchExpression, queryTokens } from './fts-query.ts';
import { SCORE_SCALE } from './score.ts';
import { blob, nullableText, number, text } from './sql-row.ts';

/** A stem found in more than this share of chunks is too common to search on. */
export const COMMON_TERM_SHARE = 0.5;

/** Below this many chunks a document frequency says too little, and no term is pruned. */
export const MIN_DOCS_FOR_PRUNING = 20;

// The tokenizer of chunk_fts and concept_fts in src/store/schema.sql. Query words are stemmed by a
// temporary table with the same tokenizer, so the stems are FTS5's own.
const TOKENIZER = 'porter unicode61';
const CHUNK_VOCAB = 'chunk_fts_vocab';

/**
 * One content term of a query. `token` is the word as written; it is what the MATCH expression
 * quotes, because FTS5 stems a quoted string itself and the Porter stemmer is not idempotent.
 * `stems` are FTS5's stems of it (more than one when FTS5 splits the word). `docs` is the number of
 * chunks holding it, from the vocabulary table, or null when no vocabulary table was read.
 */
export interface LexicalTerm {
  readonly token: string;
  readonly stems: readonly string[];
  readonly docs: number | null;
}

/** The terms of a query: those searched on, and those dropped as too common. */
export interface TermPlan {
  /** At most `MAX_SEARCH_TERMS`, the first in query order, one per distinct stem sequence. */
  readonly terms: readonly LexicalTerm[];
  readonly common: readonly LexicalTerm[];
}

/**
 * Ranked hits and how they were found. `mode` is the join that produced them, `and` first and `or`
 * when AND gave fewer than `limit` hits; null when no query ran because no content term was left
 * (`reason` is then `no_content_terms`). The query's `termsTotal` is `terms.length`.
 */
export interface LexicalResult<H> {
  readonly hits: readonly H[];
  readonly terms: readonly LexicalTerm[];
  readonly common: readonly LexicalTerm[];
  readonly mode: 'and' | 'or' | null;
  readonly reason: 'no_content_terms' | null;
}

/** A chunk hit with the citation it belongs to and how many query terms it holds. */
export interface ChunkTextHit extends ChunkHit {
  readonly entity: EntityKey;
  readonly path: string;
  readonly termsMatched: number;
}

/** A concept hit with how many query terms it holds. */
export interface ConceptTextHit extends ConceptHit {
  readonly termsMatched: number;
}

/**
 * A full-text search over chunks. Only passages committed at or before `seq` are seen. `validAt`
 * and `known` select one version per citation exactly as `passageAt` does: among versions known by
 * `known`, the greatest `(knownFrom, id)` for each `validFrom`, then the greatest `validFrom` on or
 * before `validAt`, and nothing when that is a removal. `validAt` null bounds `validFrom` by
 * `known` when that is a date, so a version known by then but not yet effective is never taken as
 * in force, and takes the greatest `validFrom` when `known` is `latest`. `entity` and `source`
 * restrict by entity key and its source prefix.
 */
export interface ChunkSearch {
  readonly text: string;
  readonly limit: number;
  readonly seq: number;
  readonly entity: EntityKey | null;
  readonly source: SourceId | null;
  readonly validAt: IsoDate | null;
  readonly known: KnownDate;
}

/**
 * A full-text search over concept labels and descriptions. Only concepts with a version committed
 * at or before `seq` are seen; with `entity`, only concepts that company has an assertion for.
 */
export interface ConceptSearch {
  readonly text: string;
  readonly limit: number;
  readonly seq: number;
  readonly entity: EntityKey | null;
}

type Params = Record<string, SQLInputValue>;

// The integer ranking key of the negated BM25 score: floor(score * SCORE_SCALE + 0.5), the key
// roundScore divides back out. CAST truncates toward zero, which is the floor here because FTS5
// keeps every idf above zero, so a matching row's negated BM25 is always positive.
function scoreKey(table: 'chunk_fts' | 'concept_fts'): string {
  return `CAST(-bm25(${table}) * ${String(SCORE_SCALE)} + 0.5 AS INTEGER)`;
}

function checkBounds(limit: number, seq: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new RangeError(`limit must be a positive integer: ${String(limit)}`);
  }
  if (!Number.isSafeInteger(seq) || seq < 0) {
    throw new RangeError(`seq must be a non-negative integer: ${String(seq)}`);
  }
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return db.prepare('SELECT 1 FROM sqlite_master WHERE name = ?').get(name) !== undefined;
}

function stemsOf(db: DatabaseSync, tokens: readonly string[]): string[][] {
  db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS temp.habitat_query USING fts5(t, tokenize = '${TOKENIZER}');
    CREATE VIRTUAL TABLE IF NOT EXISTS temp.habitat_query_vocab
      USING fts5vocab(temp, habitat_query, instance);
    DELETE FROM temp.habitat_query;`);
  try {
    const insert = db.prepare('INSERT INTO temp.habitat_query (rowid, t) VALUES (?, ?)');
    tokens.forEach((token, i) => insert.run(BigInt(i), token));
    const stems = tokens.map((): string[] => []);
    const rows = db
      .prepare('SELECT term, doc, "offset" FROM temp.habitat_query_vocab ORDER BY doc, "offset"')
      .all();
    for (const row of rows) {
      stems[number(row, 'doc')]?.push(text(row, 'term'));
    }
    return stems;
  } finally {
    db.exec('DELETE FROM temp.habitat_query');
  }
}

/**
 * The content terms of `text` for a search on `db`. Words are stemmed by FTS5 and deduplicated by
 * stem. When `vocabulary` is set and its table exists, a term whose stems are all in more than
 * `COMMON_TERM_SHARE` of the chunks is moved to `common` (only once there are at least
 * `MIN_DOCS_FOR_PRUNING` chunks). Counts cover every chunk in the database, which for an exported
 * snapshot is that snapshot. The first `MAX_SEARCH_TERMS` remaining terms are kept, counted after
 * common terms are dropped. Stemming uses two temporary tables on the connection, so it also works
 * on a read-only file and never writes it. Throws a RangeError for text longer than
 * `MAX_QUERY_CHARS`, the bound every query tool already enforces, so the work stays bounded.
 */
export function planTerms(db: DatabaseSync, text: string, vocabulary: boolean): TermPlan {
  if (text.length > MAX_QUERY_CHARS) {
    throw new RangeError(
      `query text has ${String(text.length)} characters, more than ${String(MAX_QUERY_CHARS)}`,
    );
  }
  const tokens = queryTokens(text);
  if (tokens.length === 0) {
    return { terms: [], common: [] };
  }
  const stems = stemsOf(db, tokens);
  const useVocab = vocabulary && hasTable(db, CHUNK_VOCAB);
  const docCount = useVocab
    ? number(db.prepare('SELECT count(*) AS n FROM chunk').get() ?? {}, 'n')
    : 0;
  const docsOf = useVocab ? db.prepare(`SELECT doc FROM ${CHUNK_VOCAB} WHERE term = ?`) : null;
  const seen = new Set<string>();
  const terms: LexicalTerm[] = [];
  const common: LexicalTerm[] = [];
  tokens.forEach((token, i) => {
    const tokenStems = stems[i] ?? [];
    const key = tokenStems.join(' ');
    if (tokenStems.length === 0 || seen.has(key)) {
      return;
    }
    seen.add(key);
    const docs =
      docsOf === null
        ? null
        : Math.min(...tokenStems.map((stem) => number(docsOf.get(stem) ?? { doc: 0 }, 'doc')));
    const term = { token, stems: tokenStems, docs };
    const tooCommon =
      docs !== null && docCount >= MIN_DOCS_FOR_PRUNING && docs > COMMON_TERM_SHARE * docCount;
    (tooCommon ? common : terms).push(term);
  });
  return { terms: terms.slice(0, MAX_SEARCH_TERMS), common };
}

// Which of `ids` (rowids of `table`) hold each term: one indexed MATCH per term, at most 16.
function countTerms(
  db: DatabaseSync,
  table: 'chunk_fts' | 'concept_fts',
  terms: readonly LexicalTerm[],
  ids: readonly number[],
): Map<number, number> {
  const counts = new Map<number, number>(ids.map((id) => [id, 0]));
  const statement = db.prepare(
    `SELECT rowid AS id FROM ${table} WHERE ${table} MATCH ? AND rowid IN (SELECT value FROM json_each(?))`,
  );
  const idList = JSON.stringify(ids);
  for (const term of terms) {
    for (const row of statement.all(matchExpression([term.token], 'and'), idList)) {
      const id = number(row, 'id');
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  }
  return counts;
}

function runRanked<H>(
  plan: TermPlan,
  limit: number,
  query: (match: string) => H[],
  rowOf: (hit: H) => number,
  withCounts: (hit: H, matched: number) => H,
  countsOf: (ids: readonly number[]) => Map<number, number>,
): LexicalResult<H> {
  const { terms, common } = plan;
  if (terms.length === 0) {
    return { hits: [], terms, common, mode: null, reason: 'no_content_terms' };
  }
  const tokens = terms.map((term) => term.token);
  const all = query(matchExpression(tokens, 'and'));
  if (all.length >= limit || terms.length === 1) {
    return {
      hits: all.map((hit) => withCounts(hit, terms.length)),
      terms,
      common,
      mode: 'and',
      reason: null,
    };
  }
  const any = query(matchExpression(tokens, 'or'));
  const counts = countsOf(any.map(rowOf));
  return {
    hits: any.map((hit) => withCounts(hit, counts.get(rowOf(hit)) ?? 0)),
    terms,
    common,
    mode: 'or',
    reason: null,
  };
}

/**
 * Ranked chunks for free text: the best chunk of each passage version. Each hit's `score` is
 * `roundScore` of its negated BM25 (higher is better), and hits are ordered by that rounded score,
 * descending, then by chunk number, so differences below six decimals never decide the order.
 * Query text never reaches FTS5 syntax: every term is quoted. Terms are joined with AND, and with
 * OR when AND gives fewer than `limit` hits. Throws a RangeError for a `limit` or `seq` that is
 * not a valid integer, or for text longer than `MAX_QUERY_CHARS`.
 */
export function searchChunkText(
  db: DatabaseSync,
  search: ChunkSearch,
): LexicalResult<ChunkTextHit> {
  checkBounds(search.limit, search.seq);
  const params: Params = { seq: BigInt(search.seq), limit: BigInt(search.limit) };
  const filters: string[] = [];
  const versionFilters: string[] = [];
  if (search.entity !== null) {
    filters.push('p.entity = :entity');
    params.entity = search.entity;
  }
  if (search.source !== null) {
    filters.push('substr(p.entity, 1, length(:prefix)) = :prefix');
    params.prefix = `${search.source}:`;
  }
  if (search.known !== 'latest') {
    filters.push('p.known_from <= :known');
    versionFilters.push('q.known_from <= :known');
    params.known = search.known;
  }
  const validBound = search.validAt ?? (search.known === 'latest' ? null : search.known);
  if (validBound !== null) {
    filters.push('p.valid_from <= :validAt');
    versionFilters.push('q.valid_from <= :validAt');
    params.validAt = validBound;
  }
  // The version passageAt would pick: no other visible version of the same citation sorts after
  // it by (validFrom, knownFrom, id). Removals have no chunks, so a removed head hides the path.
  const newer = `NOT EXISTS (SELECT 1 FROM passage q
      WHERE q.entity = p.entity AND q.path = p.path AND q.seq <= :seq
        ${versionFilters.map((filter) => `AND ${filter}`).join(' ')}
        AND (q.valid_from > p.valid_from OR (q.valid_from = p.valid_from
          AND (q.known_from > p.known_from OR (q.known_from = p.known_from AND q.id > p.id)))))`;
  const sql = `WITH matched AS (
      SELECT c.rowid AS chunk, c.passage, c.n, c.heading, c.text, c.tokens, p.entity, p.path,
        ${scoreKey('chunk_fts')} AS score_key
      FROM chunk_fts JOIN chunk c ON c.rowid = chunk_fts.rowid JOIN passage p ON p.id = c.passage
      WHERE chunk_fts MATCH :match AND p.seq <= :seq AND p.removed = 0
        ${filters.map((filter) => `AND ${filter}`).join(' ')} AND ${newer}
    ), ranked AS (
      SELECT *, row_number() OVER (PARTITION BY passage ORDER BY score_key DESC, chunk) AS place
      FROM matched
    )
    SELECT chunk, passage, n, heading, text, tokens, entity, path, score_key FROM ranked
    WHERE place = 1 ORDER BY score_key DESC, chunk LIMIT :limit`;
  const statement = db.prepare(sql);
  const query = (match: string): ChunkTextHit[] =>
    statement.all({ ...params, match }).map((row) => ({
      chunk: number(row, 'chunk'),
      passage: toHex(blob(row, 'passage')) as RecordId,
      n: number(row, 'n'),
      heading: text(row, 'heading'),
      text: text(row, 'text'),
      tokens: number(row, 'tokens'),
      score: number(row, 'score_key') / SCORE_SCALE,
      entity: text(row, 'entity') as EntityKey,
      path: text(row, 'path'),
      termsMatched: 0,
    }));
  const plan = planTerms(db, search.text, true);
  return runRanked(
    plan,
    search.limit,
    query,
    (hit) => hit.chunk,
    (hit, termsMatched) => ({ ...hit, termsMatched }),
    (ids) => countTerms(db, 'chunk_fts', plan.terms, ids),
  );
}

/**
 * Ranked concepts for free text, each concept at most once. `score` is `roundScore` of the negated
 * BM25, and hits are ordered by it, descending, then by concept key in byte order. The text matched
 * and returned is the concept's row in `concept_fts`, which the store keeps as the current
 * version's label and description: `seq` decides only whether a concept is visible, never which
 * version's text is searched. Were a key to have more than one row, its best-scoring row (then the
 * lowest rowid) stands for it. Terms are quoted, joined and pruned as in `searchChunkText`, except
 * that no term is pruned as common: concept text has no vocabulary table. Throws a RangeError for
 * a `limit` or `seq` that is not a valid integer, or for text longer than `MAX_QUERY_CHARS`.
 */
export function searchConceptText(
  db: DatabaseSync,
  search: ConceptSearch,
): LexicalResult<ConceptTextHit> {
  checkBounds(search.limit, search.seq);
  const params: Params = { seq: BigInt(search.seq), limit: BigInt(search.limit) };
  let reported = '';
  if (search.entity !== null) {
    reported = `AND EXISTS (SELECT 1 FROM slot s JOIN assertion a ON a.slot = s.id
      WHERE s.entity = :entity AND s.concept = concept_fts.key AND a.seq <= :seq)`;
    params.entity = search.entity;
  }
  const statement = db.prepare(`WITH matched AS (
      SELECT rowid AS row, key, label, description, ${scoreKey('concept_fts')} AS score_key
      FROM concept_fts
      WHERE concept_fts MATCH :match
        AND EXISTS (SELECT 1 FROM concept c WHERE c.key = concept_fts.key AND c.seq <= :seq)
        ${reported}
    ), ranked AS (
      SELECT *, row_number() OVER (PARTITION BY key ORDER BY score_key DESC, row) AS place
      FROM matched
    )
    SELECT row, key, label, description, score_key FROM ranked
    WHERE place = 1 ORDER BY score_key DESC, key LIMIT :limit`);
  const query = (match: string): (ConceptTextHit & { readonly row: number })[] =>
    statement.all({ ...params, match }).map((row) => ({
      row: number(row, 'row'),
      concept: text(row, 'key') as ConceptId,
      label: nullableText(row, 'label'),
      description: nullableText(row, 'description'),
      score: number(row, 'score_key') / SCORE_SCALE,
      termsMatched: 0,
    }));
  const plan = planTerms(db, search.text, false);
  const result = runRanked(
    plan,
    search.limit,
    query,
    (hit) => hit.row,
    (hit, termsMatched) => ({ ...hit, termsMatched }),
    (ids) => countTerms(db, 'concept_fts', plan.terms, ids),
  );
  return {
    ...result,
    hits: result.hits.map((hit) => ({
      concept: hit.concept,
      label: hit.label,
      description: hit.description,
      score: hit.score,
      termsMatched: hit.termsMatched,
    })),
  };
}
