import { describe, expect, it } from 'vitest';
import type { Match, SearchHit } from '../../contracts/envelope.ts';
import { ok } from '../../core/result.ts';
import {
  DENSE_ROW_NOTE,
  denseOrder,
  lexicalOrder,
  methodScores,
  renderRetrieval,
  scoreRanker,
  type RetrievalQuery,
} from './retrieval.ts';

const queries: RetrievalQuery[] = [
  { source: 'heading', text: 'a', citation: 'S1' },
  { source: 'sentence', text: 'b', citation: 'S2' },
  { source: 'sentence', text: 'c', citation: 'S3' },
  { source: 'sentence', text: 'd', citation: 'S4' },
];

// A ranker that puts the labelled section at a fixed place, or leaves it out.
const places: Record<string, number> = { a: 1, b: 2, c: 6, d: 0 };
const ranker = (query: string) => {
  const place = places[query] ?? 0;
  const label = queries.find((q) => q.text === query)?.citation ?? '';
  const ranked = Array.from({ length: 8 }, (_, i) =>
    i + 1 === place ? label : `other-${String(i)}`,
  );
  return Promise.resolve(ok(ranked));
};

function hit(ref: string, kind: SearchHit['kind'], denseRank: number | null): SearchHit {
  const match: Match = {
    termsMatched: 1,
    termsTotal: 1,
    lexicalRank: 1,
    denseRank,
    agreement: 'both',
  };
  return { kind, id: ref, ref, heading: '', text: '', match };
}

describe('retrieval scoring', () => {
  it('computes recall@1, recall@5 and MRR over the labelled sections', async () => {
    const scored = await scoreRanker(queries, ranker);
    expect(scored).toEqual(
      ok({
        queries: 4,
        recallAt1: 0.25,
        recallAt5: 0.5,
        mrr: Math.round(((1 + 1 / 2 + 1 / 6) / 4) * 1e6) / 1e6,
      }),
    );
  });

  it('scores each query source on its own', async () => {
    const scored = await methodScores('lexical', queries, ranker);
    expect(scored.ok && scored.value.heading).toEqual({
      queries: 1,
      recallAt1: 1,
      recallAt5: 1,
      mrr: 1,
    });
    expect(scored.ok && scored.value.sentence.queries).toBe(3);
  });

  it('orders passage hits by search order or by dense rank, each section once, concepts left out', () => {
    const hits = [
      hit('S2', 'passage', 2),
      hit('us-gaap:X', 'concept', null),
      hit('S1', 'passage', 1),
      hit('S2', 'passage', 3),
      hit('S3', 'passage', null),
    ];
    expect(lexicalOrder(hits)).toEqual(['S2', 'S1', 'S3']);
    expect(denseOrder(hits)).toEqual(['S1', 'S2']);
  });

  it('says why dense and fused are missing, and that sampled queries favour lexical search', () => {
    const text = renderRetrieval([], 'no model');
    expect(text).toContain('Dense and fused were not measured: no model.');
    expect(text).toContain('favour lexical search');
    expect(text).not.toContain(DENSE_ROW_NOTE);
  });

  it('says the dense row is ranked within the fused search hits whenever it is shown', async () => {
    const lexical = await methodScores('lexical', queries, ranker);
    const dense = await methodScores('dense', queries, ranker);
    if (!lexical.ok || !dense.ok) {
      throw new Error('scoring failed');
    }
    expect(renderRetrieval([lexical.value], null)).not.toContain(DENSE_ROW_NOTE);
    const text = renderRetrieval([lexical.value, dense.value], null);
    expect(text).toMatch(/^\| dense \| all \| 4 \|/m);
    expect(text).toContain(
      "The dense row ranks sections by their dense rank within the fused search's top 50 hits, " +
        'not by a dense-only search over every chunk.',
    );
  });
});
