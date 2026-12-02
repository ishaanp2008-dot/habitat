import type { DatabaseSync } from 'node:sqlite';
import { toHex } from '../core/hash.ts';
import { chunkParagraphs } from '../text/chunk.ts';
import { blob, int, text, type Row } from './rows.ts';

// Checks that the derived tables of a snapshot file are what its record rows and this code give.
// Each check returns the first problem it finds as a sentence naming the table and the row, or
// undefined. Fiscal labels are not checked here: a label set is computed at ingest from the
// company files its commit normalized, which can lack a slot an earlier copy of those files added,
// so the file's records alone do not determine it.

/**
 * The newest version of each concept key among the concept rows (greatest `as_of`, then `id`), in
 * key order: what `concept_fts` holds.
 */
export const CURRENT_CONCEPTS = `SELECT key, label, description FROM concept c WHERE NOT EXISTS (
    SELECT 1 FROM concept d WHERE d.key = c.key
      AND (d.as_of > c.as_of OR (d.as_of = c.as_of AND d.id > c.id)))
  ORDER BY key`;

// A passage's text is its paragraphs joined by `\n`, and the eCFR parser never keeps an empty
// paragraph or one holding a line break (`canonicalLine`), so splitting the text gives them back.
function paragraphsOf(passageText: string): readonly string[] {
  return passageText === '' ? [] : passageText.split('\n');
}

function sameChunk(row: Row, n: number, heading: string, cut: { text: string; tokens: number }) {
  return (
    int(row, 'n') === n &&
    text(row, 'heading') === heading &&
    text(row, 'text') === cut.text &&
    int(row, 'tokens') === cut.tokens
  );
}

/**
 * Cuts every passage row's text again with `chunkParagraphs`, as the eCFR normalizer does at
 * ingest, and compares the `chunk` rows of that passage in order of `n`: the number, the heading
 * (the passage's), the text and the token estimate. A tombstone has no chunks. Any chunk row the
 * cut does not give, including one naming a passage the file does not hold, is a problem too.
 */
export function chunkProblem(db: DatabaseSync): string | undefined {
  const stored = db.prepare(
    'SELECT rowid, n, heading, text, tokens FROM chunk WHERE passage = ? ORDER BY n',
  );
  for (const passage of db
    .prepare('SELECT id, heading, text, removed FROM passage ORDER BY id')
    .iterate()) {
    const id = blob(passage, 'id');
    const heading = text(passage, 'heading');
    const cuts =
      int(passage, 'removed') === 1 ? [] : chunkParagraphs(paragraphsOf(text(passage, 'text')));
    const rows = stored.all(id);
    for (let n = 0; n < Math.max(cuts.length, rows.length); n += 1) {
      const row = rows[n];
      const cut = cuts[n];
      if (row === undefined) {
        return `the chunk table lacks chunk ${String(n)} of passage ${toHex(id)}.`;
      }
      const rowid = String(int(row, 'rowid'));
      if (cut === undefined) {
        return `the chunk row ${rowid} is not a chunk the chunker cuts from passage ${toHex(id)}.`;
      }
      if (!sameChunk(row, n, heading, cut)) {
        return `the chunk row ${rowid} is not chunk ${String(n)} of passage ${toHex(id)} as the chunker cuts it.`;
      }
    }
  }
  const orphan = db
    .prepare(
      'SELECT rowid FROM chunk WHERE passage NOT IN (SELECT id FROM passage) ORDER BY rowid LIMIT 1',
    )
    .get();
  return orphan === undefined
    ? undefined
    : `the chunk row ${String(int(orphan, 'rowid'))} names a passage the file does not hold.`;
}

/** One FTS5 index of the schema and the rows it covers. */
interface FullTextIndex {
  readonly table: 'chunk_fts' | 'concept_fts';
  /** The column definitions and options, as `src/store/schema.sql` declares them. */
  readonly columns: string;
  /** The column names, in order. */
  readonly names: string;
  /** The rows the index covers, each as rowid and the columns. */
  readonly content: string;
  /** How a message names one of those rows. */
  readonly row: string;
}

const chunkIndex: FullTextIndex = {
  table: 'chunk_fts',
  columns: "heading, text, tokenize = 'porter unicode61'",
  names: 'heading, text',
  content: 'SELECT rowid, heading, text FROM main.chunk',
  row: 'chunk row',
};

const conceptIndex: FullTextIndex = {
  table: 'concept_fts',
  columns: "key UNINDEXED, label, description, tokenize = 'porter unicode61'",
  names: 'key, label, description',
  content: 'SELECT rowid, key, label, description FROM main.concept_fts',
  row: 'concept_fts row',
};

// Both directions of a set difference over one column list, as the smallest value of `key`.
function firstDifference(a: string, b: string, columns: string, key: string): string {
  return `SELECT min(${key}) AS ${key} FROM (
    SELECT * FROM (SELECT ${columns} FROM ${a} EXCEPT SELECT ${columns} FROM ${b})
    UNION ALL
    SELECT * FROM (SELECT ${columns} FROM ${b} EXCEPT SELECT ${columns} FROM ${a}))`;
}

function firstValue(db: DatabaseSync, sql: string, key: string): number | null {
  const row = db.prepare(sql).get();
  return row === undefined || row[key] === null ? null : int(row, key);
}

// Whether two fts5vocab instance tables list the same instances. Both stream in term order, so one
// row per term is compared; the set difference, which sorts every instance, runs only when they
// differ, to name the row.
function sameInstances(db: DatabaseSync, held: string, made: string): boolean {
  const perTerm = (table: string) =>
    db
      .prepare(
        `SELECT term, group_concat(doc || ' ' || col || ' ' || offset, ',') AS at
         FROM ${table} GROUP BY term ORDER BY term`,
      )
      .iterate();
  const a = perTerm(held);
  const b = perTerm(made);
  for (;;) {
    const x = a.next();
    const y = b.next();
    if (x.done === true || y.done === true) {
      return x.done === y.done;
    }
    if (x.value.term !== y.value.term || x.value.at !== y.value.at) {
      return false;
    }
  }
}

// FTS5's own 'integrity-check' command is an INSERT, which a read-only connection refuses, so the
// stored index is compared with one built anew in the connection's temporary schema from the same
// rows: its settings (a stored 'rank' setting would change the order of search results), every term
// instance (term, row, column, offset), every row's column sizes and the totals.
function indexProblem(db: DatabaseSync, index: FullTextIndex): string | undefined {
  const fresh = `verify_${index.table}`;
  const held = `temp.${fresh}_held`;
  const made = `temp.${fresh}_made`;
  db.exec(`
    CREATE VIRTUAL TABLE temp.${fresh} USING fts5 (${index.columns});
    INSERT INTO temp.${fresh} (rowid, ${index.names}) ${index.content};
    CREATE VIRTUAL TABLE ${held} USING fts5vocab (main, ${index.table}, instance);
    CREATE VIRTUAL TABLE ${made} USING fts5vocab (temp, ${fresh}, instance);`);
  const settings = firstDifference(
    `main.${index.table}_config`,
    `temp.${fresh}_config`,
    'k, v',
    'k',
  );
  const setting = db.prepare(settings).get();
  if (setting !== undefined && setting.k !== null) {
    return `the ${index.table} index setting ${text(setting, 'k')} is not the one the schema gives.`;
  }
  if (!sameInstances(db, held, made)) {
    const columns = 'term, doc, col, offset';
    const terms = firstValue(db, firstDifference(held, made, columns, 'doc'), 'doc');
    if (terms !== null) {
      return `the ${index.table} index does not hold exactly the terms of ${index.row} ${String(terms)}.`;
    }
  }
  const sizes = firstValue(
    db,
    `SELECT min(coalesce(h.id, m.id)) AS id FROM main.${index.table}_docsize h
     FULL JOIN temp.${fresh}_docsize m ON m.id = h.id WHERE h.sz IS NOT m.sz`,
    'id',
  );
  if (sizes !== null) {
    return `the ${index.table} index does not hold the column sizes of ${index.row} ${String(sizes)}.`;
  }
  // Record 1 of the data table holds the row count and the token count of each column, as varints.
  // An index of no rows holds it empty, as zeros (after 'rebuild') or not at all; all mean zero.
  const totalsOf = (table: string) =>
    `(SELECT CASE WHEN trim(hex(block), '0') = '' THEN NULL ELSE block END
      FROM ${table} WHERE id = 1)`;
  const totals = db
    .prepare(
      `SELECT ${totalsOf(`main.${index.table}_data`)} IS ${totalsOf(`temp.${fresh}_data`)} AS same`,
    )
    .get();
  return totals !== undefined && int(totals, 'same') === 1
    ? undefined
    : `the ${index.table} index totals do not match its rows.`;
}

// concept_fts stores its own copy of the text it indexes; that copy must be the current concepts.
function conceptContentProblem(db: DatabaseSync): string | undefined {
  const held = 'main.concept_fts';
  const current = `(${CURRENT_CONCEPTS})`;
  const row = db.prepare(firstDifference(held, current, 'key, label, description', 'key')).get();
  if (row !== undefined && row.key !== null) {
    return `the concept_fts table does not hold exactly the current version of concept ${text(row, 'key')}.`;
  }
  const counts = db
    .prepare(
      `SELECT (SELECT count(*) FROM ${held}) AS held, (SELECT count(*) FROM ${current}) AS keys`,
    )
    .get();
  const heldRows = counts === undefined ? 0 : int(counts, 'held');
  const keys = counts === undefined ? 0 : int(counts, 'keys');
  return heldRows === keys
    ? undefined
    : `the concept_fts table holds ${String(heldRows)} rows for ${String(keys)} concept keys.`;
}

/**
 * Checks the two full-text indexes against the rows they cover: `chunk_fts` against the `chunk`
 * rows, and `concept_fts` against its own stored text after that text is checked against the
 * current version of each concept. Creates tables in the connection's temporary schema, so it
 * runs once per connection.
 */
export function fullTextProblem(db: DatabaseSync): string | undefined {
  return (
    indexProblem(db, chunkIndex) ?? conceptContentProblem(db) ?? indexProblem(db, conceptIndex)
  );
}
