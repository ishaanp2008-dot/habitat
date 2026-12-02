import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { IDENTITY_FIELDS, RECORD_KINDS, type RecordKind } from '../contracts/records.ts';
import { STORE_SCHEMA_VERSION } from '../contracts/store.ts';

const ddl = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');

function withSchema(test: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(ddl);
    test(db);
  } finally {
    db.close();
  }
}

function asText(value: SQLOutputValue | undefined): string {
  if (typeof value !== 'string') {
    throw new TypeError(`expected a string, got ${typeof value}`);
  }
  return value;
}

interface Column {
  readonly name: string;
  readonly type: string;
  readonly notNull: boolean;
}

function columnsOf(db: DatabaseSync, table: string): Column[] {
  return db
    .prepare('SELECT name, type, "notnull" AS nn FROM pragma_table_info(?) ORDER BY cid')
    .all(table)
    .map((row) => ({ name: asText(row.name), type: asText(row.type), notNull: row.nn === 1 }));
}

const expectedColumns: Readonly<Record<string, readonly string[]>> = {
  meta: ['key', 'value'],
  entity: ['id', 'key', 'kind', 'name', 'tickers', 'former_names', 'attrs', 'as_of', 'seq'],
  concept: ['id', 'key', 'label', 'description', 'as_of', 'seq'],
  filing: [
    'id',
    'accession',
    'cik',
    'form',
    'filed',
    'accepted',
    'report_date',
    'report_date_from',
    'fy',
    'fp',
    'seq',
  ],
  slot: ['id', 'entity', 'concept', 'unit', 'start_date', 'end_date', 'seq'],
  assertion: ['id', 'slot', 'value', 'filing', 'seq'],
  passage: [
    'id',
    'entity',
    'path',
    'heading',
    'text',
    'removed',
    'valid_from',
    'valid_from_is_floor',
    'known_from',
    'seq',
  ],
  coverage: ['id', 'scope', 'kind', 'from_date', 'to_date', 'detail', 'as_of', 'seq'],
  commit_log: ['seq', 'source', 'added'],
  snapshot: ['id', 'seq', 'manifest', 'published'],
  label_set: ['entity', 'seq'],
  period_label: [
    'slot',
    'seq',
    'entity',
    'fiscal_year',
    'class',
    'quarter',
    'basis',
    'label_check',
  ],
  chunk: ['rowid', 'passage', 'n', 'heading', 'text', 'tokens'],
  chunk_vec: ['model', 'passage', 'n', 'v'],
  fetch_log: ['url', 'cursor', 'fetched_at', 'status', 'blob'],
  source_state: ['source', 'normalizer_version', 'checked_at', 'detail'],
};

// The columns of record tables that hold a nullable identity field. Every other column of a
// record table is NOT NULL, so a null can never stand in for an empty value.
const nullableRecordColumns: Readonly<Record<RecordKind, readonly string[]>> = {
  entity: [],
  concept: ['label', 'description'],
  filing: ['accepted', 'report_date', 'fy', 'fp'],
  slot: ['start_date'],
  assertion: [],
  passage: [],
  coverage: ['from_date', 'to_date'],
};

// `start`, `end`, `from` and `to` are SQL keywords or too vague as column names.
const renamed: Readonly<Record<string, string>> = {
  start: 'start_date',
  end: 'end_date',
  from: 'from_date',
  to: 'to_date',
};

function columnFor(field: string): string {
  return renamed[field] ?? field.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

function tables(db: DatabaseSync): { ordinary: string[]; virtual: string[] } {
  const rows = db
    .prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => ({ name: asText(row.name), sql: asText(row.sql) }));
  const virtual = rows
    .filter((row) => row.sql.startsWith('CREATE VIRTUAL TABLE'))
    .map((r) => r.name);
  const isShadow = (name: string): boolean =>
    !virtual.includes(name) && virtual.some((v) => name.startsWith(`${v}_`));
  const ordinary = rows
    .map((row) => row.name)
    .filter((name) => !virtual.includes(name) && !isShadow(name));
  return { ordinary, virtual };
}

const hexId = (byte: number): Uint8Array => new Uint8Array(32).fill(byte);

// node:sqlite enforces foreign keys by default, so parents go in before the rows that cite them.
function insertSlot(db: DatabaseSync, id: Uint8Array): void {
  db.prepare(
    'INSERT INTO slot (id, entity, concept, unit, start_date, end_date, seq) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(id, 'sec:cik:0000320193', 'us-gaap:Revenues', 'USD', '2022-09-25', '2023-09-30', 1n);
}

function insertFiling(db: DatabaseSync, id: Uint8Array): void {
  db.prepare(
    'INSERT INTO filing (id, accession, cik, form, filed, accepted, report_date, report_date_from, fy, fp, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    id,
    '0000320193-23-000106',
    '0000320193',
    '10-K',
    '2023-11-03',
    null,
    '2023-09-30',
    'facts',
    2023n,
    'FY',
    1n,
  );
}

function insertPassage(db: DatabaseSync, id: Uint8Array): void {
  db.prepare(
    'INSERT INTO passage (id, entity, path, heading, text, removed, valid_from, valid_from_is_floor, known_from, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    id,
    'ecfr:12:1026',
    '12 CFR 1026.43',
    'Heading',
    'Text.',
    0n,
    '2021-03-01',
    0n,
    '2021-03-01',
    1n,
  );
}

describe('schema.sql', () => {
  it('runs on an in-memory database and records its schema version', () => {
    withSchema((db) => {
      const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
      expect(row?.value).toBe(String(STORE_SCHEMA_VERSION));
    });
  });

  it('creates exactly the expected tables, with exactly the expected columns in order', () => {
    withSchema((db) => {
      const { ordinary, virtual } = tables(db);
      expect(ordinary).toEqual(Object.keys(expectedColumns).sort());
      expect(virtual).toEqual(['chunk_fts', 'chunk_fts_vocab', 'concept_fts']);
      for (const [table, names] of Object.entries(expectedColumns)) {
        expect(
          columnsOf(db, table).map((c) => c.name),
          table,
        ).toEqual(names);
      }
    });
  });

  it('has a column for every identity field of every record kind', () => {
    withSchema((db) => {
      for (const kind of RECORD_KINDS) {
        const names = columnsOf(db, kind).map((c) => c.name);
        for (const field of IDENTITY_FIELDS[kind]) {
          expect(names, `${kind}.${field}`).toContain(columnFor(field));
        }
      }
    });
  });

  it('gives every record table a 32-byte BLOB id and an INTEGER seq, and allows null only for nullable fields', () => {
    withSchema((db) => {
      for (const kind of RECORD_KINDS) {
        const columns = columnsOf(db, kind);
        expect(columns.find((c) => c.name === 'id')?.type, kind).toBe('BLOB');
        expect(columns.find((c) => c.name === 'seq')?.type, kind).toBe('INTEGER');
        const nullable = columns.filter((c) => !c.notNull && c.name !== 'id').map((c) => c.name);
        expect(nullable, kind).toEqual(nullableRecordColumns[kind]);
      }
    });
  });

  it('has no REAL column anywhere, so no value ever needs a JS number to bind', () => {
    withSchema((db) => {
      for (const table of Object.keys(expectedColumns)) {
        for (const column of columnsOf(db, table)) {
          expect(['TEXT', 'BLOB', 'INTEGER'], `${table}.${column.name}`).toContain(column.type);
        }
      }
    });
  });
});

describe('binding rules for node:sqlite', () => {
  it('binds a JS number as REAL and a BigInt as INTEGER, which is why integers bind as BigInt', () => {
    withSchema((db) => {
      const row = db.prepare('SELECT typeof(?) AS number, typeof(?) AS bigint').get(7, 7n);
      expect(row).toEqual({ number: 'real', bigint: 'integer' });
    });
  });

  it('round-trips an integer above 2^53 exactly when bound and read as BigInt', () => {
    withSchema((db) => {
      const big = 2n ** 53n + 1n;
      const insert = db.prepare('INSERT INTO commit_log (seq, source, added) VALUES (?, ?, ?)');
      // run() reports lastInsertRowid, which is a number unless the statement reads BigInts.
      insert.setReadBigInts(true);
      insert.run(big, 'sec', 1n);
      const read = db.prepare('SELECT seq FROM commit_log');
      read.setReadBigInts(true);
      expect(read.get()?.seq).toBe(big);
    });
  });

  it('stores a JS number bound to a TEXT column as "7.0", which is why decimals bind as strings', () => {
    withSchema((db) => {
      const insert = db.prepare(
        'INSERT INTO assertion (id, slot, value, filing, seq) VALUES (?, ?, ?, ?, ?)',
      );
      insertSlot(db, hexId(2));
      insertFiling(db, hexId(3));
      insert.run(hexId(1), hexId(2), 7, hexId(3), 1n);
      insert.run(hexId(4), hexId(2), '7', hexId(3), 1n);
      const values = db.prepare('SELECT value FROM assertion ORDER BY id').all();
      expect(values.map((row) => row.value)).toEqual(['7.0', '7']);
    });
  });

  it('refuses an id bound as a hex string instead of 32 bytes', () => {
    withSchema((db) => {
      const insert = db.prepare(
        'INSERT INTO slot (id, entity, concept, unit, start_date, end_date, seq) VALUES (?, ?, ?, ?, ?, ?, ?)',
      );
      const args = ['sec:cik:0000320193', 'us-gaap:Revenues', 'USD', null, '2023-09-30', 1n];
      expect(() => insert.run('ab'.repeat(32), ...args)).toThrow();
      expect(() => insert.run(hexId(9).subarray(0, 31), ...args)).toThrow();
      insert.run(hexId(9), ...args);
      expect(db.prepare('SELECT count(*) AS n FROM slot').get()?.n).toBe(1);
    });
  });

  it('refuses an instant label without a quarter and a duration label with one', () => {
    withSchema((db) => {
      const insert = db.prepare(
        'INSERT INTO period_label (slot, seq, entity, fiscal_year, class, quarter, basis, label_check) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      );
      const entity = 'sec:cik:0000320193';
      db.prepare('INSERT INTO label_set (entity, seq) VALUES (?, ?)').run(entity, 1n);
      for (const byte of [1, 2, 3, 4]) {
        insertSlot(db, hexId(byte));
      }
      expect(() =>
        insert.run(hexId(1), 1n, entity, 2023n, 'instant', null, 'anchored', 'agrees'),
      ).toThrow();
      expect(() =>
        insert.run(hexId(2), 1n, entity, 2023n, 'FY', 4n, 'anchored', 'agrees'),
      ).toThrow();
      insert.run(hexId(3), 1n, entity, 2023n, 'instant', 4n, 'anchored', 'agrees');
      insert.run(hexId(4), 1n, entity, 2023n, 'FY', null, 'anchored', 'agrees');
    });
  });

  it('keeps one label per slot and set, and refuses a label of a set that was not written', () => {
    withSchema((db) => {
      const insert = db.prepare(
        'INSERT INTO period_label (slot, seq, entity, fiscal_year, class, quarter, basis, label_check) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      );
      const entity = 'sec:cik:0000320193';
      insertSlot(db, hexId(1));
      const set = db.prepare('INSERT INTO label_set (entity, seq) VALUES (?, ?)');
      set.run(entity, 1n);
      set.run(entity, 2n);
      insert.run(hexId(1), 1n, entity, 2023n, 'FY', null, 'anchored', 'agrees');
      // The same slot in a later set may carry another label.
      insert.run(hexId(1), 2n, entity, 2024n, 'FY', null, 'extrapolated', 'unchecked');
      expect(() =>
        insert.run(hexId(1), 2n, entity, 2023n, 'FY', null, 'anchored', 'agrees'),
      ).toThrow();
      expect(() =>
        insert.run(hexId(1), 3n, entity, 2023n, 'FY', null, 'anchored', 'agrees'),
      ).toThrow();
      expect(() => set.run(entity, 0n)).toThrow();
    });
  });
});

describe('full-text search', () => {
  it('matches chunks by porter stem and ranks them by BM25', () => {
    withSchema((db) => {
      const chunks = [
        [1n, 'Ability to repay requirements', 'A creditor shall not make a loan unless required.'],
        [2n, 'Definitions', 'Business day means any day the offices are open.'],
        [3n, 'Ability to repay', 'Requirements apply; the requirement is repeated as required.'],
      ] as const;
      const chunk = db.prepare(
        'INSERT INTO chunk (rowid, passage, n, heading, text, tokens) VALUES (?, ?, ?, ?, ?, ?)',
      );
      const fts = db.prepare('INSERT INTO chunk_fts (rowid, heading, text) VALUES (?, ?, ?)');
      for (const [rowid, heading, text] of chunks) {
        insertPassage(db, hexId(Number(rowid)));
        chunk.run(rowid, hexId(Number(rowid)), 0n, heading, text, 10n);
        fts.run(rowid, heading, text);
      }
      const hits = db
        .prepare(
          'SELECT rowid FROM chunk_fts WHERE chunk_fts MATCH ? ORDER BY bm25(chunk_fts), rowid',
        )
        .all('"requirement"')
        .map((row) => row.rowid);
      expect(hits).toEqual([3, 1]);
      const vocab = db.prepare("SELECT doc FROM chunk_fts_vocab WHERE term = 'requir'").get();
      expect(vocab?.doc).toBe(2);
    });
  });

  it('matches concept labels by stem', () => {
    withSchema((db) => {
      db.prepare('INSERT INTO concept_fts (key, label, description) VALUES (?, ?, ?)').run(
        'us-gaap:Revenues',
        'Revenues',
        'Amount of revenue recognized from goods sold and services rendered.',
      );
      const row = db
        .prepare('SELECT key FROM concept_fts WHERE concept_fts MATCH ?')
        .get('revenue');
      expect(row?.key).toBe('us-gaap:Revenues');
    });
  });
});
