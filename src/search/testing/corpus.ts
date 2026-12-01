import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { sha256 } from '../../core/hash.ts';

// Builds small search corpora on the real schema for tests. Every text written here is synthetic
// and is labelled as such where it is used.

const ddl = readFileSync(new URL('../../store/schema.sql', import.meta.url), 'utf8');

/** A 32-byte id derived from a label, so tests can name rows and compare ids. */
export function idOf(label: string): Uint8Array {
  return sha256(new TextEncoder().encode(label));
}

/** Runs `test` with a fresh in-memory database holding the store schema, and always closes it. */
export function withCorpus(test: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(ddl);
    test(db);
  } finally {
    db.close();
  }
}

/** Creates the schema in an open database, for a test that manages its own file. */
export function createSchema(db: DatabaseSync): void {
  db.exec(ddl);
}

/** One passage version and the chunks cut from it. */
export interface PassageSpec {
  readonly label: string;
  readonly entity: string;
  readonly path: string;
  readonly heading: string;
  /** One entry per chunk; empty for a removal. */
  readonly chunks: readonly string[];
  readonly removed?: boolean;
  readonly validFrom: string;
  readonly knownFrom: string;
  readonly seq: number;
  /** The chunk number of the first chunk; later chunks follow it. Defaults to the next free one. */
  readonly firstChunk?: number;
}

/** Inserts a passage version, its chunks and their full-text rows; returns the passage id. */
export function addPassage(db: DatabaseSync, spec: PassageSpec): Uint8Array {
  const id = idOf(spec.label);
  const removed = spec.removed === true;
  db.prepare(
    `INSERT INTO passage (id, entity, path, heading, text, removed, valid_from, valid_from_is_floor,
      known_from, seq) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
  ).run(
    id,
    spec.entity,
    spec.path,
    removed ? '' : spec.heading,
    removed ? '' : spec.chunks.join(' '),
    removed ? 1n : 0n,
    spec.validFrom,
    spec.knownFrom,
    BigInt(spec.seq),
  );
  const next = db.prepare('SELECT coalesce(max(rowid), 0) + 1 AS n FROM chunk').get();
  let rowid = BigInt(spec.firstChunk ?? Number(next?.n ?? 1));
  spec.chunks.forEach((text, n) => {
    db.prepare(
      'INSERT INTO chunk (rowid, passage, n, heading, text, tokens) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(rowid, id, BigInt(n), spec.heading, text, BigInt(text.length));
    db.prepare('INSERT INTO chunk_fts (rowid, heading, text) VALUES (?, ?, ?)').run(
      rowid,
      spec.heading,
      text,
    );
    rowid++;
  });
  return id;
}

/**
 * Inserts one concept version and makes its text the key's only full-text row, as schema.sql
 * defines concept_fts: one row per concept, holding the current version.
 */
export function addConcept(
  db: DatabaseSync,
  key: string,
  label: string | null,
  description: string | null,
  seq: number,
): void {
  db.prepare(
    'INSERT INTO concept (id, key, label, description, as_of, seq) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(idOf(`concept ${key} ${String(seq)}`), key, label, description, '2024-01-01', BigInt(seq));
  db.prepare('DELETE FROM concept_fts WHERE key = ?').run(key);
  db.prepare('INSERT INTO concept_fts (key, label, description) VALUES (?, ?, ?)').run(
    key,
    label,
    description,
  );
}

/** Inserts one assertion of `concept` for `entity`, with the slot and filing it needs. */
export function addAssertion(db: DatabaseSync, entity: string, concept: string, seq: number): void {
  const label = `${entity} ${concept} ${String(seq)}`;
  const slot = idOf(`slot ${label}`);
  const filing = idOf(`filing ${label}`);
  db.prepare(
    `INSERT INTO slot (id, entity, concept, unit, start_date, end_date, seq)
      VALUES (?, ?, ?, 'USD', NULL, '2023-12-31', ?)`,
  ).run(slot, entity, concept, BigInt(seq));
  const accession = `00000000${String(seq).padStart(2, '0')}-24-${String(
    db.prepare('SELECT count(*) AS n FROM filing').get()?.n ?? 0,
  ).padStart(6, '0')}`;
  db.prepare(
    `INSERT INTO filing (id, accession, cik, form, filed, accepted, report_date, report_date_from,
      fy, fp, seq) VALUES (?, ?, '0000000001', '10-K', '2024-02-01', NULL, '2023-12-31', 'facts',
      NULL, NULL, ?)`,
  ).run(filing, accession, BigInt(seq));
  db.prepare('INSERT INTO assertion (id, slot, value, filing, seq) VALUES (?, ?, ?, ?, ?)').run(
    idOf(`assertion ${label}`),
    slot,
    '1',
    filing,
    BigInt(seq),
  );
}
