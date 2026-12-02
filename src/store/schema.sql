-- The only DDL. One schema serves the working store and every exported snapshot file.
-- Binding rules (node:sqlite): integers bind as BigInt; decimals, dates, timestamps and JSON bind
-- as strings; ids and digests bind as 32-byte BLOBs. No column is REAL. Tables are STRICT, so a
-- value of the wrong storage class is refused instead of converted. node:sqlite enforces foreign
-- keys by default: slots and filings are inserted before assertions, passages before chunks.

CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) WITHOUT ROWID, STRICT;

INSERT INTO meta (key, value) VALUES ('schema_version', '2');

-- Record tables. Append-only: a row is inserted once by id and never updated or deleted.
-- seq is the working-store commit that added the row; it is not part of any id.
-- JSON columns hold arrays sorted as the canonical encoding sorts them.

CREATE TABLE entity (
  id BLOB PRIMARY KEY CHECK (length(id) = 32),
  key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('company', 'regulation')),
  name TEXT NOT NULL,
  tickers TEXT NOT NULL,
  former_names TEXT NOT NULL,
  attrs TEXT NOT NULL,
  as_of TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq >= 1)
) WITHOUT ROWID, STRICT;
CREATE INDEX entity_by_key ON entity (key, as_of, id);

CREATE TABLE concept (
  id BLOB PRIMARY KEY CHECK (length(id) = 32),
  key TEXT NOT NULL,
  label TEXT,
  description TEXT,
  as_of TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq >= 1)
) WITHOUT ROWID, STRICT;
CREATE INDEX concept_by_key ON concept (key, as_of, id);

CREATE TABLE filing (
  id BLOB PRIMARY KEY CHECK (length(id) = 32),
  accession TEXT NOT NULL UNIQUE,
  cik TEXT NOT NULL,
  form TEXT NOT NULL,
  filed TEXT NOT NULL,
  accepted TEXT,
  report_date TEXT,
  report_date_from TEXT NOT NULL CHECK (report_date_from IN ('submissions', 'facts')),
  fy INTEGER,
  fp TEXT,
  seq INTEGER NOT NULL CHECK (seq >= 1)
) WITHOUT ROWID, STRICT;

CREATE TABLE slot (
  id BLOB PRIMARY KEY CHECK (length(id) = 32),
  entity TEXT NOT NULL,
  concept TEXT NOT NULL,
  unit TEXT NOT NULL,
  start_date TEXT,
  end_date TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq >= 1)
) WITHOUT ROWID, STRICT;
CREATE INDEX slot_lookup ON slot (entity, concept, unit, end_date, start_date);

CREATE TABLE assertion (
  id BLOB PRIMARY KEY CHECK (length(id) = 32),
  slot BLOB NOT NULL REFERENCES slot (id),
  value TEXT NOT NULL,
  filing BLOB NOT NULL REFERENCES filing (id),
  seq INTEGER NOT NULL CHECK (seq >= 1)
) WITHOUT ROWID, STRICT;
CREATE INDEX assertion_by_slot ON assertion (slot);
CREATE INDEX assertion_by_filing ON assertion (filing);

CREATE TABLE passage (
  id BLOB PRIMARY KEY CHECK (length(id) = 32),
  entity TEXT NOT NULL,
  path TEXT NOT NULL,
  heading TEXT NOT NULL,
  text TEXT NOT NULL,
  removed INTEGER NOT NULL CHECK (removed IN (0, 1)),
  valid_from TEXT NOT NULL,
  valid_from_is_floor INTEGER NOT NULL CHECK (valid_from_is_floor IN (0, 1)),
  known_from TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq >= 1)
) WITHOUT ROWID, STRICT;
CREATE INDEX passage_by_path ON passage (entity, path, valid_from, known_from, id);

CREATE TABLE coverage (
  id BLOB PRIMARY KEY CHECK (length(id) = 32),
  scope TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('member', 'sec_xbrl', 'ecfr_part')),
  from_date TEXT,
  to_date TEXT,
  detail TEXT NOT NULL,
  as_of TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq >= 1)
) WITHOUT ROWID, STRICT;
CREATE INDEX coverage_by_scope ON coverage (scope, kind, as_of, id);

-- One row per commit that added at least one record.
CREATE TABLE commit_log (
  seq INTEGER PRIMARY KEY CHECK (seq >= 1),
  source TEXT NOT NULL,
  added INTEGER NOT NULL
) STRICT;

-- The snapshots computed from this store. An exported file holds exactly one row: its own.
-- manifest is the canonical encoding whose sha256 is id.
CREATE TABLE snapshot (
  id BLOB PRIMARY KEY CHECK (length(id) = 32),
  seq INTEGER NOT NULL,
  manifest BLOB NOT NULL,
  published TEXT
) WITHOUT ROWID, STRICT;

-- Derived tables, never part of an id. Chunks (all but the rowid each one has) and the two
-- full-text indexes are functions of the record rows and of code (the chunker, the tokenizer), and
-- verifySnapshot recomputes them. Fiscal labels are not functions of the record rows alone, and
-- verifySnapshot does not check them.

-- Fiscal labels, kept per commit so that every snapshot reads its own. Each set is computed at
-- ingest from the company files its batch normalized: the newest copy of each file, which can lack
-- a slot that an earlier copy added and the records still hold.
-- label_set lists each (entity, seq) at which the entity's whole set of labels was written; a read
-- of snapshot n uses, per entity, the set with the greatest seq <= n. A set may be empty. A batch
-- that adds no record writes its sets at the latest commit, so they change what a read of that
-- commit sees, and a file built from that commit before the batch keeps the old labels until it is
-- rebuilt.
CREATE TABLE label_set (
  entity TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  PRIMARY KEY (entity, seq)
) WITHOUT ROWID, STRICT;

-- One label of one set. quarter is set exactly for instants.
CREATE TABLE period_label (
  slot BLOB NOT NULL REFERENCES slot (id),
  seq INTEGER NOT NULL,
  entity TEXT NOT NULL,
  fiscal_year INTEGER NOT NULL,
  class TEXT NOT NULL CHECK (class IN ('FY', 'Q1', 'Q2', 'Q3', 'Q4', 'H1', '9M', 'instant')),
  quarter INTEGER CHECK (quarter BETWEEN 1 AND 4),
  basis TEXT NOT NULL CHECK (basis IN ('anchored', 'extrapolated')),
  label_check TEXT NOT NULL CHECK (label_check IN ('agrees', 'disagrees', 'unchecked')),
  PRIMARY KEY (slot, seq),
  FOREIGN KEY (entity, seq) REFERENCES label_set (entity, seq),
  CHECK ((class = 'instant') = (quarter IS NOT NULL))
) WITHOUT ROWID, STRICT;
CREATE INDEX label_lookup ON period_label (entity, seq, fiscal_year, class);

-- Search units cut from passage versions. rowid is the chunk number search results carry.
CREATE TABLE chunk (
  rowid INTEGER PRIMARY KEY,
  passage BLOB NOT NULL REFERENCES passage (id),
  n INTEGER NOT NULL CHECK (n >= 0),
  heading TEXT NOT NULL,
  text TEXT NOT NULL,
  tokens INTEGER NOT NULL,
  UNIQUE (passage, n)
) STRICT;

-- Full-text index over chunk, kept in step by the writer (rowid = chunk.rowid). The check in
-- src/store/derived.ts builds an index with the same columns and tokenizer to compare it with.
CREATE VIRTUAL TABLE chunk_fts USING fts5 (
  heading,
  text,
  content = 'chunk',
  content_rowid = 'rowid',
  tokenize = 'porter unicode61'
);

-- Document frequency per stem, for the stop list of stems found in most chunks.
CREATE VIRTUAL TABLE chunk_fts_vocab USING fts5vocab (chunk_fts, 'row');

-- Full-text index over concepts: exactly one row per concept key, holding the current version
-- (greatest (as_of, id)) among the concept rows of this database. The writer replaces a key's row
-- when a commit brings a newer version. src/store/derived.ts declares the same columns and
-- tokenizer to check it.
CREATE VIRTUAL TABLE concept_fts USING fts5 (
  key UNINDEXED,
  label,
  description,
  tokenize = 'porter unicode61'
);

-- Chunk embeddings: little-endian float32, keyed by chunk identity so they survive export.
CREATE TABLE chunk_vec (
  model TEXT NOT NULL,
  passage BLOB NOT NULL,
  n INTEGER NOT NULL,
  v BLOB NOT NULL CHECK (length(v) > 0 AND length(v) % 4 = 0),
  PRIMARY KEY (model, passage, n)
) WITHOUT ROWID, STRICT;

-- Working-store state. The only wall-clock values (fetched_at, checked_at); none feeds an id.

CREATE TABLE fetch_log (
  url TEXT NOT NULL,
  cursor TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  status INTEGER NOT NULL,
  blob BLOB CHECK (blob IS NULL OR length(blob) = 32),
  PRIMARY KEY (url, cursor, fetched_at)
) WITHOUT ROWID, STRICT;

CREATE TABLE source_state (
  source TEXT PRIMARY KEY CHECK (source IN ('ecfr', 'sec')),
  normalizer_version INTEGER NOT NULL,
  checked_at TEXT,
  detail TEXT NOT NULL
) WITHOUT ROWID, STRICT;
