import { afterEach, describe, expect, it } from 'vitest';
import type { IsoDate, IsoTimestamp } from '../contracts/ids.ts';
import type { Draft, PassageDraft } from '../contracts/records.ts';
import type { ChunkDraft, ChunkQuery, StoreReader } from '../contracts/store.ts';
import { recordIdOf } from './identity.ts';
import {
  batch,
  company,
  concept,
  fact,
  filing,
  memoryStore,
  part,
  passage,
  passageDraft,
  slot,
  tempDir,
  unwrap,
} from './testing.ts';
import { storeInternals, type WorkingStore } from './working.ts';
import { buildSnapshot, openSnapshot } from './snapshot.ts';

const open: WorkingStore[] = [];
afterEach(() => {
  open.splice(0).forEach((s) => {
    s.close();
  });
});

function store(): WorkingStore {
  const s = memoryStore();
  open.push(s);
  return s;
}

function chunkOf(record: PassageDraft, n = 0): ChunkDraft {
  return {
    passage: recordIdOf(passageDraft(record)),
    n,
    heading: record.heading,
    text: record.text,
    tokens: 10,
  };
}

const old = passage('99 CFR 1.2', '2020-01-01', '2020-01-01', 'A lender shall verify income.');
const amended = passage(
  '99 CFR 1.2',
  '2021-01-01',
  '2021-02-01',
  'A lender shall verify income and assets.',
);
const other = passage('99 CFR 1.10', '2020-01-01', '2020-01-01', 'Escrow accounts hold taxes.');
const removed = passage('99 CFR 1.3', '2021-01-01', '2021-01-01', '', { removed: true });
const removedBefore = passage('99 CFR 1.3', '2020-01-01', '2020-01-01', 'Appraisals are ordered.');
const elsewhere = passage('99 CFR 2.1', '2020-01-01', '2020-01-01', 'A lender reports income.', {
  entity: part(2),
});

const partCoverage: Draft = {
  kind: 'coverage',
  record: {
    scope: part(),
    kind: 'ecfr_part',
    from: '2020-01-01' as IsoDate,
    to: '2020-12-31' as IsoDate,
    detail: [],
    asOf: '2021-03-01T00:00:00.000Z' as IsoTimestamp,
  },
};

function textStore(): { s: WorkingStore; reader: StoreReader } {
  const s = store();
  const versions = [old, amended, other, removed, removedBefore, elsewhere];
  const chunks = [old, amended, other, removedBefore, elsewhere].map((p) => chunkOf(p));
  unwrap(
    s.commit(batch([...versions.map(passageDraft), partCoverage], { source: 'ecfr', chunks })),
  );
  return { s, reader: unwrap(s.reader()) };
}

const query = (terms: string[], extra: Partial<ChunkQuery> = {}): ChunkQuery => ({
  terms,
  mode: 'and',
  limit: 10,
  entity: null,
  at: null,
  ...extra,
});

describe('passages', () => {
  it('list versions by (validFrom, knownFrom, id) and paths in document order', () => {
    const { reader } = textStore();
    expect(reader.passageVersions(part(), '99 CFR 1.2').map((p) => p.text)).toEqual([
      old.text,
      amended.text,
    ]);
    expect(reader.passagePaths(part())).toEqual(['99 CFR 1.2', '99 CFR 1.3', '99 CFR 1.10']);
    const id = recordIdOf(passageDraft(amended));
    expect(reader.passage(id)?.validFrom).toBe('2021-01-01');
  });

  it('read the version in force at a valid date as known at a knowledge date', () => {
    const { reader } = textStore();
    const read = (validAt: string, known: string) =>
      reader.passageAt(
        part(),
        '99 CFR 1.2',
        validAt as IsoDate,
        known === 'latest' ? 'latest' : (known as IsoDate),
      );
    expect(read('2021-06-01', 'latest')).toMatchObject({
      status: 'in_force',
      validTo: null,
      passage: { text: amended.text },
    });
    expect(read('2021-06-01', '2021-01-31')).toMatchObject({ passage: { text: old.text } });
    expect(read('2020-06-01', 'latest')).toMatchObject({
      passage: { text: old.text },
      validTo: '2021-01-01',
    });
    expect(reader.passageAt(part(), '99 CFR 1.3', '2021-06-01' as IsoDate, 'latest')).toEqual({
      status: 'not_in_force',
      inForce: [{ from: '2020-01-01', to: '2021-01-01' }],
    });
  });
});

describe('lexical terms', () => {
  it('are the FTS5 stems in order, once each, without stop words or stems in most chunks', () => {
    const { reader } = textStore();
    // "lender" is in three of the five chunks; "escrow" in one.
    expect(reader.lexicalTerms('The escrow of the lenders, escrows and income')).toEqual([
      'escrow',
    ]);
    expect(reader.lexicalTerms('Appraisals ordered')).toEqual(['apprais', 'order']);
  });
});

describe('searchChunks', () => {
  it('matches all terms or any term, best score first', () => {
    const { reader } = textStore();
    const and = reader.searchChunks(
      query(['verifi', 'asset'], { at: { validAt: '2021-06-01' as IsoDate, known: 'latest' } }),
    );
    expect(and.map((h) => h.text)).toEqual([amended.text]);
    const or = reader.searchChunks(
      query(['escrow', 'apprais'], {
        mode: 'or',
        at: { validAt: '2020-06-01' as IsoDate, known: 'latest' },
      }),
    );
    expect(or.map((h) => h.text).sort()).toEqual([other.text, removedBefore.text].sort());
    expect(or.every((h, i) => i === 0 || (or[i - 1]?.score ?? 0) >= h.score)).toBe(true);
    expect(reader.searchChunks(query([]))).toEqual([]);
  });

  it('without a date, finds only versions in force at the part coverage end', () => {
    const { reader } = textStore();
    // The coverage ends 2020-12-31, before the amendment of 2021-01-01 is in force.
    expect(reader.searchChunks(query(['incom'], { entity: part() })).map((h) => h.text)).toEqual([
      old.text,
    ]);
    // A part with no coverage serves its last version.
    expect(reader.searchChunks(query(['incom'], { entity: part(2) })).map((h) => h.text)).toEqual([
      elsewhere.text,
    ]);
  });

  it('with a date, finds the versions passageAt selects there', () => {
    const { reader } = textStore();
    const at = (validAt: string, known: string) =>
      reader
        .searchChunks(
          query(['incom'], {
            entity: part(),
            at: { validAt: validAt as IsoDate, known: known as IsoDate },
          }),
        )
        .map((h) => h.text);
    expect(at('2021-06-01', '2021-03-01')).toEqual([amended.text]);
    expect(at('2021-06-01', '2021-01-15')).toEqual([old.text]);
    expect(at('2019-06-01', '2021-01-15')).toEqual([]);
    expect(
      reader.searchChunks(
        query(['apprais'], { at: { validAt: '2021-06-01' as IsoDate, known: 'latest' } }),
      ),
    ).toEqual([]);
  });

  it('quotes every term, so FTS syntax in a term is matched as text', () => {
    const { reader } = textStore();
    expect(reader.searchChunks(query(['escrow" OR "incom']))).toEqual([]);
    expect(reader.searchChunks(query(['incom'], { limit: 0 }))).toEqual([]);
  });

  it('matches each term as the indexed stem, without stemming it again', () => {
    const { reader } = textStore();
    const at = { validAt: '2020-06-01' as IsoDate, known: 'latest' as const };
    // The indexed stem of "Appraisals" is apprais; FTS5 would stem the word apprais to apprai.
    expect(reader.searchChunks(query(['apprais'], { at })).map((h) => h.text)).toEqual([
      removedBefore.text,
    ]);
    expect(reader.searchChunks(query(['apprai'], { at }))).toEqual([]);
  });
});

describe('searchConcepts', () => {
  it('matches the current label of each concept, limited to an entity when set', () => {
    const s = store();
    const version = (label: string, asOf: string): Draft => ({
      kind: 'concept',
      record: { key: concept('Revenues'), label, description: null, asOf: asOf as IsoDate },
    });
    const assets: Draft = {
      kind: 'concept',
      record: {
        key: concept('Assets'),
        label: 'Total assets',
        description: null,
        asOf: '2024-01-01' as IsoDate,
      },
    };
    const drafts = [
      version('Sales revenue', '2024-01-01'),
      version('Revenues', '2024-02-01'),
      // A later version with the same text: indexed once, so it is found once.
      version('Revenues', '2024-03-01'),
      assets,
      ...fact(
        slot(null, '2023-12-31', { concept: concept('Assets') }),
        '9',
        filing(1, '2024-02-01'),
      ),
    ];
    unwrap(s.commit(batch(drafts)));
    const reader = unwrap(s.reader());
    const search = (terms: string[], entity = company()) =>
      reader
        .searchConcepts({ terms, mode: 'or', limit: 10, entity: null })
        .map((h): string => h.concept)
        .concat(
          reader
            .searchConcepts({ terms, mode: 'or', limit: 10, entity })
            .map((h) => `entity:${h.concept}`),
        );
    expect(search(['sale'])).toEqual([]);
    expect(search(['revenu'])).toEqual([concept('Revenues')]);
    expect(search(['asset'])).toEqual([concept('Assets'), `entity:${concept('Assets')}`]);
    expect(search(['asset'], company(2))).toEqual([concept('Assets')]);
    expect(reader.searchConcepts({ terms: [], mode: 'and', limit: 5, entity: null })).toEqual([]);
  });

  it('index one row per concept key, replaced only by a newer version', () => {
    const s = store();
    const version = (label: string, asOf: string): Draft => ({
      kind: 'concept',
      record: { key: concept('Revenues'), label, description: null, asOf: asOf as IsoDate },
    });
    unwrap(s.commit(batch([version('Net sales', '2023-01-01')])));
    unwrap(s.commit(batch([version('Revenues', '2024-01-01')])));
    // An older version committed later is stored but does not become the indexed text.
    unwrap(s.commit(batch([version('Turnover', '2022-01-01')])));
    const db = storeInternals.get(s)?.db;
    expect(db?.prepare('SELECT key, label FROM concept_fts').all()).toEqual([
      { key: concept('Revenues'), label: 'Revenues' },
    ]);
    const reader = unwrap(s.reader());
    const found = (r: StoreReader, word: string) =>
      r
        .searchConcepts({ terms: r.lexicalTerms(word), mode: 'or', limit: 5, entity: null })
        .map((h) => h.label);
    expect(found(reader, 'revenues')).toEqual(['Revenues']);
    expect(found(reader, 'sales')).toEqual([]);
    expect(found(reader, 'turnover')).toEqual([]);
    // A read of commit 1 never returns the text commit 2 indexed: its current version is
    // 'Net sales', which the working index no longer holds, so the key is not found at all.
    const first = unwrap(s.reader(1));
    expect(first.concept(concept('Revenues'))?.label).toBe('Net sales');
    expect(found(first, 'revenues')).toEqual([]);
    expect(found(first, 'sales')).toEqual([]);
    expect(found(unwrap(s.reader(2)), 'revenues')).toEqual(['Revenues']);
    // A file indexes the current version of its own snapshot.
    const dir = tempDir();
    try {
      const file = unwrap(openSnapshot(unwrap(buildSnapshot(s, 1, dir.path)).path));
      try {
        expect(found(file, 'sales')).toEqual(['Net sales']);
        expect(found(file, 'revenues')).toEqual([]);
      } finally {
        file.close();
      }
    } finally {
      dir.remove();
    }
  });
});
