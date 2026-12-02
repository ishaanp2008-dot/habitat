import fc from 'fast-check';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { EntityKey, IsoDate } from '../contracts/ids.ts';
import type { KnownDate } from '../contracts/store.ts';
import { toHex } from '../core/hash.ts';
import { matchExpression } from './fts-query.ts';
import { planTerms, searchChunkText, searchConceptText, type ConceptSearch } from './lexical.ts';
import { roundScore } from './score.ts';
import {
  addAssertion,
  addConcept,
  addPassage,
  createSchema,
  idOf,
  withCorpus,
} from './testing/corpus.ts';

const part = 'ecfr:12:1026' as EntityKey;

interface Version {
  readonly path: string;
  readonly validFrom: string;
  readonly knownFrom: string;
  readonly removed: boolean;
  readonly seq: number;
}

// The passage-at rule `StoreReader.passageAt` documents, written over plain arrays: among visible
// versions keep the greatest (knownFrom, id) for each validFrom, then take the greatest validFrom
// on or before validAt; a removal means nothing is in force. With validAt null the bound is the
// knowledge date, so nothing known by then but effective later counts; with latest knowledge there
// is no bound.
function referenceSelection(
  versions: readonly Version[],
  ids: readonly string[],
  validAt: string | null,
  known: string,
  seq: number,
): string[] {
  const selected: string[] = [];
  for (const path of new Set(versions.map((v) => v.path))) {
    const visible = versions
      .map((version, i) => ({ version, id: ids[i] ?? '' }))
      .filter(({ version: v }) => v.path === path && v.seq <= seq)
      .filter(({ version: v }) => known === 'latest' || v.knownFrom <= known);
    const kept = new Map<string, { version: Version; id: string }>();
    for (const entry of visible) {
      const current = kept.get(entry.version.validFrom);
      const later =
        current === undefined ||
        entry.version.knownFrom > current.version.knownFrom ||
        (entry.version.knownFrom === current.version.knownFrom && entry.id > current.id);
      if (later) {
        kept.set(entry.version.validFrom, entry);
      }
    }
    const bound = validAt ?? (known === 'latest' ? null : known);
    const inForce = [...kept.values()]
      .filter(({ version: v }) => bound === null || v.validFrom <= bound)
      .sort((a, b) => (a.version.validFrom < b.version.validFrom ? -1 : 1))
      .at(-1);
    if (inForce !== undefined && !inForce.version.removed) {
      selected.push(inForce.id);
    }
  }
  return selected.sort();
}

describe('searchChunkText selects versions as passageAt does', () => {
  const dates = ['2020-01-01', '2021-03-01', '2021-03-01', '2022-01-01'];
  const version = fc.record({
    path: fc.constantFrom('12 CFR 1026.1', '12 CFR 1026.2'),
    validFrom: fc.constantFrom(...dates),
    knownFrom: fc.constantFrom('2020-01-05', '2021-02-01', '2021-06-01', '2022-01-01'),
    removed: fc.boolean(),
    seq: fc.integer({ min: 1, max: 3 }),
  });

  it('returns exactly the in-force version of each citation, at any valid date and bound', () => {
    fc.assert(
      fc.property(
        fc.array(version, { maxLength: 8 }),
        fc.constantFrom(null, '2019-12-31', '2020-06-01', '2021-03-01', '2023-01-01'),
        fc.constantFrom('latest', '2020-12-31', '2021-03-01', '2021-12-31'),
        fc.integer({ min: 1, max: 3 }),
        (versions, validAt, known, seq) => {
          withCorpus((db) => {
            const ids = versions.map((v, i) => {
              const spec = {
                label: `version ${String(i)}`,
                entity: part,
                heading: 'Synthetic section',
                chunks: v.removed ? [] : [`Glyph text of version ${String(i)}.`],
                ...v,
              };
              return toHex(addPassage(db, spec));
            });
            const result = searchChunkText(db, {
              text: 'glyph',
              limit: 50,
              seq,
              entity: null,
              source: null,
              validAt: validAt as IsoDate | null,
              known: known as KnownDate,
            });
            const found = result.hits.map((hit) => hit.passage as string).sort();
            expect(found).toEqual(referenceSelection(versions, ids, validAt, known, seq));
          });
        },
      ),
      { numRuns: 300 },
    );
  });

  it('with no valid date, never returns a version known by the bound but effective after it', () => {
    withCorpus((db) => {
      const base = { entity: part, path: '12 CFR 1026.1', heading: 'Synthetic section', seq: 1 };
      const old = addPassage(db, {
        ...base,
        label: 'old',
        chunks: ['Glyph text, old version.'],
        validFrom: '2020-01-01',
        knownFrom: '2020-01-05',
      });
      const amended = addPassage(db, {
        ...base,
        label: 'new',
        chunks: ['Glyph text, new version.'],
        validFrom: '2021-03-01',
        knownFrom: '2021-02-01',
      });
      const found = (known: KnownDate) =>
        searchChunkText(db, {
          text: 'glyph',
          limit: 5,
          seq: 1,
          entity: null,
          source: null,
          validAt: null,
          known,
        }).hits.map((hit) => hit.passage);
      expect(found('2021-02-01' as KnownDate)).toEqual([toHex(old)]);
      expect(found('2021-03-01' as KnownDate)).toEqual([toHex(amended)]);
      expect(found('latest')).toEqual([toHex(amended)]);
    });
  });
});

// A synthetic one-chunk section of part 1026, committed at seq 1.
function addSection(db: DatabaseSync, path: string, text: string, heading = 'Synthetic'): void {
  addPassage(db, {
    label: `${path} ${text}`,
    entity: part,
    path,
    heading,
    chunks: [text],
    validFrom: '2020-01-01',
    knownFrom: '2020-01-02',
    seq: 1,
  });
}

describe('searchChunkText ranking and stemming', () => {
  it('orders by the rounded score, so BM25 differences below six decimals never decide', () => {
    withCorpus((db) => {
      // "glyph" is in half the chunks, so FTS5 clamps its idf to 1e-6 and both scores are near
      // 1e-6: different raw values that round to the same six decimals.
      addSection(db, '12 CFR 1026.1', 'Glyph alpha beta gamma delta.');
      addSection(db, '12 CFR 1026.2', 'Glyph.');
      addSection(db, '12 CFR 1026.3', 'Other words here.');
      addSection(db, '12 CFR 1026.4', 'Different words there.');
      const raw = new Map(
        db
          .prepare(
            'SELECT rowid AS id, -bm25(chunk_fts) AS s FROM chunk_fts WHERE chunk_fts MATCH ?',
          )
          .all('"glyph"')
          .map((row) => [Number(row.id), Number(row.s)]),
      );
      // The shorter, later chunk has the higher raw score.
      expect(raw.get(2)).toBeGreaterThan(raw.get(1) ?? 0);
      expect(roundScore(raw.get(1) ?? 0)).toBe(roundScore(raw.get(2) ?? 0));
      const hits = searchChunkText(db, {
        text: 'glyph',
        limit: 10,
        seq: 1,
        entity: null,
        source: null,
        validAt: null,
        known: 'latest',
      }).hits;
      expect(hits.map((hit) => [hit.chunk, hit.score])).toEqual([
        [1, 0.000001],
        [2, 0.000001],
      ]);
    });
  });

  it('stems exactly as the indexed text was stemmed', () => {
    withCorpus((db) => {
      addSection(db, '12 CFR 1026.1', 'Agreed rates generalized.', 'Agreed');
      const indexed = db
        .prepare('SELECT term FROM chunk_fts_vocab ORDER BY term')
        .all()
        .map((row) => row.term);
      const planned = planTerms(db, 'agreed rates generalized', true).terms.flatMap((t) => t.stems);
      expect(planned.toSorted()).toEqual(indexed);
    });
  });

  it('keeps one term per stem, in query order', () => {
    withCorpus((db) => {
      const plan = planTerms(db, 'Rates rate RATE escrows escrow', false);
      expect(plan.terms.map((term) => term.token)).toEqual(['Rates', 'escrows']);
    });
  });
});

describe('searchChunkText on a read-only snapshot file', () => {
  it('plans and runs a query without writing to the file', () => {
    const folder = mkdtempSync(join(tmpdir(), 'habitat-lexical-'));
    const file = join(folder, 'snapshot.db');
    try {
      const writer = new DatabaseSync(file);
      try {
        createSchema(writer);
        addPassage(writer, {
          label: 'only',
          entity: part,
          path: '12 CFR 1026.1',
          heading: 'Synthetic heading',
          chunks: ['Synthetic escrow text.'],
          validFrom: '2020-01-01',
          knownFrom: '2020-01-01',
          seq: 1,
        });
      } finally {
        writer.close();
      }
      const reader = new DatabaseSync(file, { readOnly: true });
      try {
        const result = searchChunkText(reader, {
          text: 'escrow',
          limit: 5,
          seq: 1,
          entity: null,
          source: null,
          validAt: null,
          known: 'latest',
        });
        expect(result.hits.map((hit) => hit.passage)).toEqual([toHex(idOf('only'))]);
      } finally {
        reader.close();
      }
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe('searchConceptText', () => {
  // Synthetic concept rows; the keys follow the taxonomy:Tag form.
  const apple = 'sec:cik:0000320193' as EntityKey;

  function concepts(db: DatabaseSync): void {
    addConcept(db, 'us-gaap:Revenues', 'Revenues', 'Synthetic description of revenue.', 1);
    addConcept(db, 'us-gaap:SalesRevenueNet', 'Sales revenue net', null, 1);
    addConcept(db, 'us-gaap:NetIncomeLoss', 'Net income (loss)', 'Synthetic profit or loss.', 1);
    addConcept(db, 'dei:LateRevenue', 'Late revenue', null, 2);
    addConcept(db, 'us-gaap:Zeta', 'Tie label', null, 1);
    addConcept(db, 'us-gaap:Alpha', 'Tie label', null, 1);
    addAssertion(db, apple, 'us-gaap:Revenues', 1);
    addAssertion(db, apple, 'us-gaap:NetIncomeLoss', 2);
  }

  const run = (db: DatabaseSync, text: string, options: Partial<ConceptSearch> = {}) =>
    searchConceptText(db, { text, limit: 10, seq: 1, entity: null, ...options });
  const keys = (db: DatabaseSync, text: string, options: Partial<ConceptSearch> = {}) =>
    run(db, text, options).hits.map((hit) => hit.concept);

  it('sees only concepts with a version committed at or before seq', () => {
    withCorpus((db) => {
      concepts(db);
      expect(keys(db, 'revenue').toSorted()).toEqual([
        'us-gaap:Revenues',
        'us-gaap:SalesRevenueNet',
      ]);
      expect(keys(db, 'revenue', { seq: 2 })).toContain('dei:LateRevenue');
    });
  });

  it('limits to concepts the entity has an assertion for, at or before seq', () => {
    withCorpus((db) => {
      concepts(db);
      expect(keys(db, 'revenue', { entity: apple })).toEqual(['us-gaap:Revenues']);
      expect(keys(db, 'net income', { entity: apple })).toEqual([]);
      expect(keys(db, 'net income', { entity: apple, seq: 2 })).toEqual(['us-gaap:NetIncomeLoss']);
    });
  });

  it('orders equal scores by concept key in byte order', () => {
    withCorpus((db) => {
      concepts(db);
      const hits = run(db, 'tie label').hits;
      expect(hits.map((hit) => hit.concept)).toEqual(['us-gaap:Alpha', 'us-gaap:Zeta']);
      expect(hits[0]?.score).toBe(hits[1]?.score);
      expect(hits[0]).toEqual({
        concept: 'us-gaap:Alpha',
        label: 'Tie label',
        description: null,
        score: hits[0]?.score,
        termsMatched: 2,
      });
    });
  });

  it('falls back to OR and counts the terms each concept holds', () => {
    withCorpus((db) => {
      concepts(db);
      const result = run(db, 'revenue profit "OR" NEAR(x)*');
      expect(result.mode).toBe('or');
      expect(result.terms.map((term) => term.token)).toEqual([
        'revenue',
        'profit',
        'OR',
        'NEAR',
        'x',
      ]);
      // "OR" is a plain word here: it matches the "or" in the net income description.
      expect(result.hits.map((hit) => [hit.concept, hit.termsMatched])).toEqual([
        ['us-gaap:NetIncomeLoss', 2],
        ['us-gaap:Revenues', 1],
        ['us-gaap:SalesRevenueNet', 1],
      ]);
      expect(run(db, '!!!')).toMatchObject({ hits: [], reason: 'no_content_terms' });
    });
  });

  it('searches the current text of a concept; seq decides only whether it is visible', () => {
    withCorpus((db) => {
      addConcept(db, 'us-gaap:Renamed', 'Original wording', null, 1);
      addConcept(db, 'us-gaap:Renamed', 'Replacement wording', null, 2);
      expect(keys(db, 'original', { seq: 2 })).toEqual([]);
      const atOne = run(db, 'replacement', { seq: 1 }).hits;
      expect(atOne.map((hit) => [hit.concept, hit.label])).toEqual([
        ['us-gaap:Renamed', 'Replacement wording'],
      ]);
      expect(keys(db, 'replacement', { seq: 0 })).toEqual([]);
    });
  });

  it('returns a concept once, from its best-scoring row, if a key has two rows', () => {
    withCorpus((db) => {
      concepts(db);
      // A second row for one key, which the store never writes; the search must not repeat it.
      db.prepare('INSERT INTO concept_fts (key, label, description) VALUES (?, ?, ?)').run(
        'us-gaap:Revenues',
        'Revenues revenue revenues',
        null,
      );
      const hits = run(db, 'revenue').hits;
      expect(hits.map((hit) => hit.concept).toSorted()).toEqual([
        'us-gaap:Revenues',
        'us-gaap:SalesRevenueNet',
      ]);
      const scores = db
        .prepare(
          `SELECT -bm25(concept_fts) AS s FROM concept_fts
            WHERE concept_fts MATCH '"revenue"' AND key = 'us-gaap:Revenues'`,
        )
        .all()
        .map((row) => roundScore(Number(row.s)));
      expect(scores).toHaveLength(2);
      const revenues = hits.find((hit) => hit.concept === 'us-gaap:Revenues');
      expect(revenues?.score).toBe(Math.max(...scores));
    });
  });

  it('scores each concept with roundScore of its negated BM25', () => {
    withCorpus((db) => {
      concepts(db);
      const raw = db.prepare(
        'SELECT -bm25(concept_fts) AS s FROM concept_fts WHERE concept_fts MATCH ? AND key = ?',
      );
      for (const query of ['revenue', 'net income', 'revenue profit', 'tie label']) {
        const { hits, terms, mode } = run(db, query, { seq: 2 });
        const match = matchExpression(
          terms.map((term) => term.token),
          mode ?? 'and',
        );
        expect(hits.length).toBeGreaterThan(0);
        for (const hit of hits) {
          expect(hit.score).toBe(roundScore(Number(raw.get(match, hit.concept)?.s)));
        }
      }
    });
  });
});
