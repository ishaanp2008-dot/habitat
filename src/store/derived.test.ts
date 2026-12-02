import { copyFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { ConceptId, IsoDate } from '../contracts/ids.ts';
import type { Draft } from '../contracts/records.ts';
import { recordIdOf } from './identity.ts';
import { buildSnapshot, verifySnapshot } from './snapshot.ts';
import {
  batch,
  chunksOf,
  company,
  concept,
  fact,
  filing,
  memoryStore,
  passage,
  passageDraft,
  slot,
  tempDir,
  unwrap,
} from './testing.ts';

const cleanups: (() => void)[] = [];
afterEach(() => {
  cleanups.splice(0).forEach((f) => {
    f();
  });
});

// Three paragraphs: one of about 250 estimated tokens, one of about 420 that is cut at sentences
// into two chunks, and a short one, so the passage gives four chunks.
const long = passage(
  '99 CFR 1.2',
  '2020-01-01',
  '2020-01-02',
  [
    'Lenders verify income and assets. '.repeat(25).trim(),
    'Creditors keep records. '.repeat(60).trim(),
    'A short closing note.',
  ].join('\n'),
);
const removed = passage('99 CFR 1.3', '2020-01-01', '2020-01-02', '', { removed: true });

const conceptDraft = (key: ConceptId, label: string, asOf: string): Draft => ({
  kind: 'concept',
  record: { key, label, description: `${label}, as reported.`, asOf: asOf as IsoDate },
});

const fy = slot('2023-01-01', '2023-12-31');
const labels = [
  {
    entity: company(),
    labels: [
      {
        slot: recordIdOf({ kind: 'slot', record: fy }),
        label: { fiscalYear: 2023, periodClass: 'FY' as const },
        basis: 'anchored' as const,
        check: 'agrees' as const,
      },
    ],
  },
];

// One commit with a labelled slot, a cut passage, a tombstone, and two concept keys, one of them
// in two versions.
function built(): { readonly id: string; readonly path: string } {
  const s = memoryStore();
  try {
    const drafts = [
      ...fact(fy, '100', filing(1, '2024-02-01')),
      conceptDraft(concept(), 'Old revenues', '2023-01-01'),
      conceptDraft(concept(), 'Revenues', '2024-01-01'),
      conceptDraft(concept('Assets'), 'Assets', '2024-01-01'),
      passageDraft(long),
      passageDraft(removed),
    ];
    unwrap(s.commit(batch(drafts, { labels, chunks: chunksOf(long) })));
    const out = tempDir();
    cleanups.push(out.remove);
    return unwrap(buildSnapshot(s, 1, out.path));
  } finally {
    s.close();
  }
}

// Edits a copy of the built file, named as the original so that only the edit can fail it.
// Defensive mode is off so that the shadow tables of the full-text indexes can be written.
function tampered(change: (db: DatabaseSync) => void): string {
  const original = built().path;
  const out = tempDir();
  cleanups.push(out.remove);
  const path = join(out.path, basename(original));
  copyFileSync(original, path);
  const db = new DatabaseSync(path, { defensive: false });
  try {
    change(db);
  } finally {
    db.close();
  }
  return path;
}

const sql = (statements: string) => (db: DatabaseSync) => {
  db.exec(statements);
};

function failure(path: string): string {
  const result = verifySnapshot(path);
  expect(!result.ok && result.error.code).toBe('E_SNAPSHOT_INVALID');
  return result.ok ? '' : result.error.message;
}

const hex = '[0-9a-f]{64}';
const firstChunk = 'SELECT min(rowid) FROM chunk';

describe('verifySnapshot on the derived tables', () => {
  it('passes a file whose chunks and full-text indexes are as built', () => {
    expect(chunksOf(long)).toHaveLength(4);
    const file = built();
    expect(unwrap(verifySnapshot(file.path))).toBe(file.id);
    const db = new DatabaseSync(file.path, { readOnly: true });
    try {
      expect(db.prepare('SELECT count(*) AS n FROM chunk').get()?.n).toBe(4);
      expect(db.prepare('SELECT fiscal_year FROM period_label').all()).toEqual([
        { fiscal_year: 2023 },
      ]);
      expect(db.prepare('SELECT key, label FROM concept_fts ORDER BY key').all()).toEqual([
        { key: concept('Assets'), label: 'Assets' },
        { key: concept(), label: 'Revenues' },
      ]);
    } finally {
      db.close();
    }
  });

  it('passes a file with no chunks and no concepts, whose indexes are empty', () => {
    const s = memoryStore();
    try {
      unwrap(s.commit(batch([passageDraft(removed)], { source: 'ecfr' })));
      const out = tempDir();
      cleanups.push(out.remove);
      const file = unwrap(buildSnapshot(s, 1, out.path));
      expect(unwrap(verifySnapshot(file.path))).toBe(file.id);
    } finally {
      s.close();
    }
  });

  it.each([
    [
      'a chunk text changed',
      sql("UPDATE chunk SET text = text || ' Extra.' WHERE n = 1"),
      `the chunk row \\d+ is not chunk 1 of passage ${hex} as the chunker cuts it`,
    ],
    [
      'a token estimate changed',
      sql('UPDATE chunk SET tokens = tokens + 1 WHERE n = 0'),
      `the chunk row \\d+ is not chunk 0 of passage ${hex} as the chunker cuts it`,
    ],
    [
      'a heading changed',
      sql("UPDATE chunk SET heading = 'Another heading' WHERE n = 2"),
      `the chunk row \\d+ is not chunk 2 of passage ${hex} as the chunker cuts it`,
    ],
    [
      'an extra chunk row',
      sql(
        'INSERT INTO chunk (passage, n, heading, text, tokens) SELECT passage, 4, heading, text, tokens FROM chunk WHERE n = 0',
      ),
      `the chunk row \\d+ is not a chunk the chunker cuts from passage ${hex}`,
    ],
    [
      'a chunk row missing',
      sql('DELETE FROM chunk WHERE n = 3'),
      `the chunk table lacks chunk 3 of passage ${hex}`,
    ],
    [
      'a chunk of a passage the file does not hold',
      sql(
        "PRAGMA foreign_keys = OFF; INSERT INTO chunk (passage, n, heading, text, tokens) VALUES (zeroblob(32), 0, 'h', 'text', 1)",
      ),
      'the chunk row \\d+ names a passage the file does not hold',
    ],
    [
      'a chunk_fts row removed',
      sql(
        `INSERT INTO chunk_fts (chunk_fts, rowid, heading, text)
         SELECT 'delete', rowid, heading, text FROM chunk WHERE n = 1`,
      ),
      'the chunk_fts index does not hold exactly the terms of chunk row \\d+',
    ],
    [
      'a chunk_fts row indexing other text',
      sql(
        `INSERT INTO chunk_fts (chunk_fts, rowid, heading, text)
         SELECT 'delete', rowid, heading, text FROM chunk WHERE n = 2;
         INSERT INTO chunk_fts (rowid, heading, text)
         SELECT rowid, heading, 'zebra crossing' FROM chunk WHERE n = 2`,
      ),
      'the chunk_fts index does not hold exactly the terms of chunk row \\d+',
    ],
    [
      'a chunk_fts row with no chunk',
      sql("INSERT INTO chunk_fts (rowid, heading, text) VALUES (999, 'h', 'zebra')"),
      'the chunk_fts index does not hold exactly the terms of chunk row 999',
    ],
    [
      'a chunk_fts rank setting',
      sql("INSERT INTO chunk_fts (chunk_fts, rank) VALUES ('rank', 'bm25(10.0, 1.0)')"),
      'the chunk_fts index setting rank is not the one the schema gives',
    ],
    [
      'a chunk_fts row size changed',
      sql(`UPDATE chunk_fts_docsize SET sz = x'0101' WHERE id = (${firstChunk})`),
      'the chunk_fts index does not hold the column sizes of chunk row \\d+',
    ],
    [
      'the chunk_fts totals changed',
      (db: DatabaseSync) => {
        const row = db.prepare('SELECT block FROM chunk_fts_data WHERE id = 1').get();
        const block = Uint8Array.from(row?.block as Uint8Array);
        // The first varint is the row count, one byte for a handful of rows.
        block[0] = (block[0] ?? 0) + 1;
        db.prepare('UPDATE chunk_fts_data SET block = ? WHERE id = 1').run(block);
      },
      'the chunk_fts index totals do not match its rows',
    ],
    [
      'a concept_fts row holding an older version',
      sql(`UPDATE concept_fts SET label = 'Old revenues' WHERE key = '${concept()}'`),
      `the concept_fts table does not hold exactly the current version of concept ${concept()}`,
    ],
    [
      'a concept_fts row repeated',
      sql(
        `INSERT INTO concept_fts (key, label, description)
         SELECT key, label, description FROM concept_fts WHERE key = '${concept()}'`,
      ),
      'the concept_fts table holds 3 rows for 2 concept keys',
    ],
    [
      'a concept_fts index that no longer matches its stored text',
      sql(
        `UPDATE concept_fts SET label = 'Zebra' WHERE key = '${concept()}';
         UPDATE concept_fts_content SET c1 = 'Revenues' WHERE c0 = '${concept()}'`,
      ),
      'the concept_fts index does not hold exactly the terms of concept_fts row \\d+',
    ],
  ])('fails when %s, naming the table and the row', (_name, change, message) => {
    expect(failure(tampered(change))).toMatch(new RegExp(`^E_SNAPSHOT_INVALID: ${message}\\.$`));
  });

  it('does not check the fiscal labels, which the records alone do not determine', () => {
    const changed = tampered(sql('UPDATE period_label SET fiscal_year = fiscal_year + 1'));
    const deleted = tampered(sql('DELETE FROM period_label'));
    for (const path of [changed, deleted]) {
      expect(verifySnapshot(path).ok).toBe(true);
    }
  });
});
