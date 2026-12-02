import fc from 'fast-check';
import type { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { EntityKey } from '../contracts/ids.ts';
import { MAX_QUERY_CHARS, MAX_SEARCH_TERMS } from '../contracts/tools.ts';
import { matchExpression, queryTokens } from './fts-query.ts';
import {
  COMMON_TERM_SHARE,
  MIN_DOCS_FOR_PRUNING,
  planTerms,
  searchChunkText,
  type ChunkSearch,
  type ChunkTextHit,
  type LexicalResult,
} from './lexical.ts';
import { roundScore } from './score.ts';
import { addPassage, withCorpus } from './testing/corpus.ts';

// The corpus below is synthetic text in the shape of regulation sections, not real eCFR text.
const part1026 = 'ecfr:12:1026' as EntityKey;
const part1010 = 'ecfr:31:1010' as EntityKey;
const fillerWords = [
  'harbor',
  'meadow',
  'lantern',
  'orchard',
  'quarry',
  'saddle',
  'timber',
  'valley',
  'willow',
  'canyon',
  'falcon',
  'glacier',
  'hollow',
  'island',
  'juniper',
  'kettle',
  'lagoon',
];

function section(path: string, heading: string, chunks: string[], extra: object = {}) {
  return {
    label: `${path} ${heading} ${chunks.join('|')}`,
    entity: part1026,
    path,
    heading,
    chunks,
    validFrom: '2020-01-01',
    knownFrom: '2020-01-02',
    seq: 1,
    ...extra,
  };
}

function baseCorpus(db: DatabaseSync): void {
  addPassage(
    db,
    section('12 CFR 1026.1', 'Escrow accounts', [
      'The regulation requires an escrow account for a higher-priced loan.',
      'An escrow account under this regulation holds escrow funds for escrow taxes.',
    ]),
  );
  addPassage(
    db,
    section('12 CFR 1026.2', 'Appraisals', [
      'The regulation requires a written appraisal before closing.',
    ]),
  );
  addPassage(db, section('12 CFR 1026.3', 'Zebra rules', ['A regulation with no other subject.']));
  addPassage(
    db,
    section('12 CFR 1026.4', 'Payments', [
      'Each payment under the regulation is applied first to interest.',
    ]),
  );
  // Same text in two passages, the later citation given the lower chunk number.
  const tie = 'The regulation names a tiebreak clause.';
  addPassage(db, section('12 CFR 1026.6', 'Duplicate text', [tie], { firstChunk: 101 }));
  addPassage(db, section('12 CFR 1026.5', 'Duplicate text', [tie], { firstChunk: 100 }));
  fillerWords.forEach((word, i) => {
    addPassage(
      db,
      section(`12 CFR 1026.${String(10 + i)}`, `Filler ${word}`, [
        `Synthetic filler about ${word} under the regulation.`,
      ]),
    );
  });
  addPassage(db, {
    ...section('31 CFR 1010.100', 'Definitions', [
      'The regulation requires an escrow review for money services.',
    ]),
    entity: part1010,
  });
  addPassage(
    db,
    section('12 CFR 1026.7', 'Waivers', ['An escrow waiver added later.'], { seq: 2 }),
  );
}

function search(db: DatabaseSync, text: string, options: Partial<ChunkSearch> = {}) {
  return searchChunkText(db, {
    text,
    limit: 10,
    seq: 2,
    entity: null,
    source: null,
    validAt: null,
    known: 'latest',
    ...options,
  });
}

function rawMatch(db: DatabaseSync, expression: string): number[] {
  return db
    .prepare('SELECT rowid AS id FROM chunk_fts WHERE chunk_fts MATCH ? ORDER BY rowid')
    .all(expression)
    .map((row) => Number(row.id));
}

const paths = (hits: readonly ChunkTextHit[]): string[] => hits.map((hit) => hit.path);

function expectRankingOrder(hits: readonly ChunkTextHit[]): void {
  for (let i = 1; i < hits.length; i++) {
    const [a, b] = [hits[i - 1], hits[i]] as [ChunkTextHit, ChunkTextHit];
    expect(a.score > b.score || (a.score === b.score && a.chunk < b.chunk)).toBe(true);
  }
}

// Each hit's score is roundScore of FTS5's own negated BM25 for that chunk under the same MATCH.
function expectRoundedScores(db: DatabaseSync, result: LexicalResult<ChunkTextHit>): void {
  if (result.mode === null) {
    return;
  }
  const match = matchExpression(
    result.terms.map((term) => term.token),
    result.mode,
  );
  const raw = db.prepare(
    'SELECT -bm25(chunk_fts) AS s FROM chunk_fts WHERE chunk_fts MATCH ? AND rowid = ?',
  );
  for (const hit of result.hits) {
    // Bound as an integer: node:sqlite binds a JS number as REAL, and FTS5 then scores some other
    // row for `rowid = ?` instead of the one asked for.
    const s = Number(raw.get(match, BigInt(hit.chunk))?.s);
    expect(s).toBeGreaterThan(0);
    expect(hit.score).toBe(roundScore(s));
  }
}

describe('query text never becomes FTS5 syntax', () => {
  const hostile = [
    'escrow" OR "appraisal',
    'heading:zebra',
    '{heading text}: zebra',
    'NEAR(escrow account, 1)',
    'escrow NOT account',
    'escrow AND',
    '"',
    '^escrow -account +loan',
    'escr*',
    "escrow' OR 1=1 --",
  ];

  it.each(hostile)('gives %j the hits of its plain words', (text) => {
    withCorpus((db) => {
      baseCorpus(db);
      expect(search(db, text)).toEqual(search(db, queryTokens(text).join(' ')));
    });
  });

  it('drops a trailing star, so a word is never a prefix query', () => {
    withCorpus((db) => {
      baseCorpus(db);
      // The raw prefix query reaches "escrow"; the quoted word "escr" is a whole term and does not.
      expect(rawMatch(db, 'escr*').length).toBeGreaterThan(0);
      expect(search(db, 'escr*').hits).toEqual([]);
    });
  });

  it('ignores a column filter: heading:zebra is the two words heading and zebra', () => {
    withCorpus((db) => {
      baseCorpus(db);
      expect(rawMatch(db, 'heading:zebra')).toHaveLength(1);
      const result = search(db, 'heading:zebra');
      expect(result.terms.map((term) => term.token)).toEqual(['heading', 'zebra']);
      expect(result.mode).toBe('or');
      expect(paths(result.hits)).toEqual(['12 CFR 1026.3']);
      expect(result.hits[0]?.termsMatched).toBe(1);
    });
  });

  it('holds for any mix of words and operator characters', () => {
    withCorpus((db) => {
      baseCorpus(db);
      const piece = fc.constantFrom(
        'escrow',
        'appraisal',
        'zebra',
        'NEAR',
        'AND',
        'OR',
        'NOT',
        '"',
        '""',
        '*',
        ':',
        '(',
        ')',
        '{',
        '}',
        '^',
        '-',
        '+',
        ',',
        "'",
        ' ',
        'heading:',
        'text:',
        'ESCROW',
        'Escrow*',
      );
      fc.assert(
        fc.property(fc.array(piece, { maxLength: 12 }), (pieces) => {
          const text = pieces.join('');
          const result = search(db, text);
          expect(result).toEqual(search(db, queryTokens(text).join(' ')));
          expect(result.hits.length).toBeLessThanOrEqual(10);
          expectRankingOrder(result.hits);
          expectRoundedScores(db, result);
        }),
        { numRuns: 200 },
      );
    });
  });
});

describe('term planning', () => {
  it('drops stems found in more than half the chunks, reading the vocabulary table', () => {
    withCorpus((db) => {
      baseCorpus(db);
      const plan = planTerms(db, 'regulation escrow', true);
      expect(plan.terms.map((term) => term.token)).toEqual(['escrow']);
      expect(plan.common).toEqual([{ token: 'regulation', stems: ['regul'], docs: 25 }]);
      const chunks = Number(db.prepare('SELECT count(*) AS n FROM chunk').get()?.n);
      expect(25).toBeGreaterThan(COMMON_TERM_SHARE * chunks);
      expect(paths(search(db, 'regulation escrow').hits)).toEqual(paths(search(db, 'escrow').hits));
    });
  });

  it('reports no_content_terms and runs no query when every term is common', () => {
    withCorpus((db) => {
      baseCorpus(db);
      const result = search(db, 'regulation, synthetic filler about');
      expect(result).toMatchObject({ hits: [], terms: [], mode: null, reason: 'no_content_terms' });
      expect(result.common.map((term) => term.token)).toContain('regulation');
      expect(search(db, '*** --- ;;;')).toMatchObject({ hits: [], reason: 'no_content_terms' });
    });
  });

  it('prunes nothing below the minimum corpus size', () => {
    withCorpus((db) => {
      for (let i = 0; i < MIN_DOCS_FOR_PRUNING - 1; i++) {
        addPassage(
          db,
          section(`12 CFR 1026.${String(i)}`, 'Same', [`The regulation ${String(i)}.`]),
        );
      }
      expect(planTerms(db, 'regulation', true).terms.map((term) => term.token)).toEqual([
        'regulation',
      ]);
    });
  });

  it('prunes nothing without the vocabulary table', () => {
    withCorpus((db) => {
      baseCorpus(db);
      expect(planTerms(db, 'regulation', false).terms).toEqual([
        { token: 'regulation', stems: ['regul'], docs: null },
      ]);
      db.exec('DROP TABLE chunk_fts_vocab');
      expect(planTerms(db, 'regulation', true).terms).toHaveLength(1);
    });
  });

  it(`keeps the first ${String(MAX_SEARCH_TERMS)} terms`, () => {
    withCorpus((db) => {
      const words = fillerWords.concat(['zebra', 'escrow', 'appraisal']);
      expect(words.length).toBeGreaterThan(MAX_SEARCH_TERMS);
      const plan = planTerms(db, words.join(' '), true);
      expect(plan.terms.map((term) => term.token)).toEqual(words.slice(0, MAX_SEARCH_TERMS));
    });
  });

  it(`counts the ${String(MAX_SEARCH_TERMS)} kept terms after dropping common ones`, () => {
    withCorpus((db) => {
      baseCorpus(db);
      const common = ['regulation', 'synthetic', 'filler', 'about'];
      const plan = planTerms(db, common.concat(fillerWords).join(' '), true);
      expect(plan.common.map((term) => term.token)).toEqual(common);
      expect(plan.terms.map((term) => term.token)).toEqual(fillerWords.slice(0, MAX_SEARCH_TERMS));
    });
  });

  it(`rejects text longer than ${String(MAX_QUERY_CHARS)} characters, before any stemming`, () => {
    withCorpus((db) => {
      baseCorpus(db);
      const atLimit = `escrow${' '.repeat(MAX_QUERY_CHARS - 'escrow'.length)}`;
      expect(planTerms(db, atLimit, true).terms.map((term) => term.token)).toEqual(['escrow']);
      expect(() => planTerms(db, `${atLimit}x`, true)).toThrow(RangeError);
      expect(() => search(db, `${atLimit}x`)).toThrow(RangeError);
    });
  });
});

describe('searchChunkText', () => {
  it('joins with AND first and reports every term matched', () => {
    withCorpus((db) => {
      baseCorpus(db);
      const result = search(db, 'escrow account', { limit: 1 });
      expect(result.mode).toBe('and');
      expect(paths(result.hits)).toEqual(['12 CFR 1026.1']);
      expect(result.hits[0]?.termsMatched).toBe(2);
    });
  });

  it('falls back to OR when AND gives fewer than limit hits, counting terms per hit', () => {
    withCorpus((db) => {
      baseCorpus(db);
      const result = search(db, 'escrow appraisal');
      expect(result.mode).toBe('or');
      expect(result.terms).toHaveLength(2);
      expect(paths(result.hits).toSorted()).toEqual([
        '12 CFR 1026.1',
        '12 CFR 1026.2',
        '12 CFR 1026.7',
        '31 CFR 1010.100',
      ]);
      expect(result.hits.every((hit) => hit.termsMatched === 1)).toBe(true);
      expect(search(db, 'escrow account').hits.map((hit) => hit.termsMatched)).toEqual([2, 1, 1]);
    });
  });

  it('returns the best chunk of each passage once, with negated BM25 rounded to 6 decimals', () => {
    withCorpus((db) => {
      baseCorpus(db);
      const result = search(db, 'escrow', { entity: part1026 });
      expect(paths(result.hits)).toEqual(['12 CFR 1026.1', '12 CFR 1026.7']);
      const best = result.hits[0];
      expect(best).toMatchObject({ chunk: 2, n: 1, heading: 'Escrow accounts' });
      const raw = db
        .prepare(
          'SELECT -bm25(chunk_fts) AS s FROM chunk_fts WHERE chunk_fts MATCH ? AND rowid = 2',
        )
        .get('"escrow"');
      expect(best?.score).toBe(Math.round(Number(raw?.s) * 1e6) / 1e6);
      expect(best?.score).toBeGreaterThan(0);
    });
  });

  it('orders equal scores by chunk number, not by insertion order', () => {
    withCorpus((db) => {
      baseCorpus(db);
      const hits = search(db, 'tiebreak').hits;
      expect(hits.map((hit) => [hit.chunk, hit.path])).toEqual([
        [100, '12 CFR 1026.5'],
        [101, '12 CFR 1026.6'],
      ]);
      expect(hits[0]?.score).toBe(hits[1]?.score);
    });
  });

  it('sees only passages committed at or before seq', () => {
    withCorpus((db) => {
      baseCorpus(db);
      expect(paths(search(db, 'waiver', { seq: 1 }).hits)).toEqual([]);
      expect(paths(search(db, 'waiver', { seq: 2 }).hits)).toEqual(['12 CFR 1026.7']);
      expect(search(db, 'escrow', { seq: 0 }).hits).toEqual([]);
    });
  });

  it('filters by entity and by source', () => {
    withCorpus((db) => {
      baseCorpus(db);
      expect(paths(search(db, 'escrow', { entity: part1010 }).hits)).toEqual(['31 CFR 1010.100']);
      expect(search(db, 'escrow', { source: 'sec' }).hits).toEqual([]);
      expect(search(db, 'escrow', { source: 'ecfr' }).hits).toHaveLength(3);
    });
  });

  it('rejects a limit or seq that is not a valid integer', () => {
    withCorpus((db) => {
      for (const bad of [{ limit: 0 }, { limit: 1.5 }, { seq: -1 }, { seq: Number.NaN }]) {
        expect(() => search(db, 'escrow', bad)).toThrow(RangeError);
      }
    });
  });
});
