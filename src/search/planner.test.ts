import { afterAll, describe, expect, it } from 'vitest';
import type { EntityKey, IsoDate } from '../contracts/ids.ts';
import type { ChunkQuery, StoreReader } from '../contracts/store.ts';
import { openFixtureStore } from '../../test/integration/answers/fixture-store.ts';
import type { Embedder } from './dense/embedder.ts';
import { HashingEmbedder } from './dense/hashing.ts';
import { planQuery, searchText, type TextSearch } from './planner.ts';

const { store, reader } = openFixtureStore();
const embedder = new HashingEmbedder(64);
store.writeChunkVectors(
  embedder.id,
  store.chunksWithoutVectors(embedder.id).map((chunk) => ({
    passage: chunk.passage,
    n: chunk.n,
    vector: embedder.embedOne(chunk.text),
  })),
);
afterAll(() => {
  store.close();
});

const search = (text: string, overrides: Partial<TextSearch> = {}): TextSearch => ({
  text,
  k: 5,
  entity: null,
  at: null,
  embedder: null,
  ...overrides,
});

describe('query routing', () => {
  it('sends a whole citation to the passage read', () => {
    expect(planQuery(reader, ' 12 C.F.R. § 1026.43(c) ')).toEqual({
      route: 'citation',
      citation: '12 C.F.R. § 1026.43(c)',
    });
  });

  it('sends a query the structured parser consumes to the facts read', () => {
    expect(planQuery(reader, 'AAPL revenue FY2023')).toEqual({
      route: 'facts',
      query: { entity: 'AAPL', metric: 'revenue', period: 'FY2023', known: null },
    });
  });

  it('sends anything else to text search, even when it mentions a citation or a fact', () => {
    for (const text of ['what does 12 CFR 1026.43 require', 'AAPL revenue FY2023 growth']) {
      expect(planQuery(reader, text)).toEqual({ route: 'text', text });
    }
  });
});

describe('text search', () => {
  it('ranks passages and concepts lexically, one hit per passage, each with a match block', async () => {
    const hits = await searchText(reader, search('ability to repay qualified mortgage'));
    const [first] = hits;
    expect(first?.kind).toBe('passage');
    expect(first?.ref).toBe('12 CFR 1026.43');
    expect(first?.match).toEqual({
      termsMatched: 2,
      termsTotal: 3,
      lexicalRank: 1,
      denseRank: null,
      agreement: 'dense_unavailable',
    });
    const passages = hits.filter((hit) => hit.kind === 'passage').map((hit) => hit.id);
    expect(new Set(passages).size).toBe(passages.length);
    expect(hits.every((hit) => hit.match.lexicalRank !== null)).toBe(true);
  });

  it('reads the OR query only to widen a short ranking or to fill the dense pool', async () => {
    const modes: string[] = [];
    // The fixture reader, recording the mode of every chunk query it answers.
    const recording = new Proxy(reader, {
      get(target, property): unknown {
        if (property === 'searchChunks') {
          return (query: ChunkQuery) => {
            modes.push(query.mode);
            return target.searchChunks(query);
          };
        }
        const member: unknown = Reflect.get(target, property, target);
        return typeof member === 'function' ? member.bind(target) : member;
      },
    }) satisfies StoreReader;
    const text = 'qualified mortgage';
    await searchText(recording, search(text, { k: 1 }));
    expect(modes).toEqual(['and']);
    modes.length = 0;
    await searchText(recording, search(text, { k: 50 }));
    expect(modes).toEqual(['and', 'or']);
    modes.length = 0;
    await searchText(recording, search(text, { k: 1, embedder }));
    expect(modes).toEqual(['and', 'or']);
  });

  it('returns no hits, and no abstention verdict, for a query with no content terms', async () => {
    expect(await searchText(reader, search('the of and to'))).toEqual([]);
  });

  it('limits passages to a part and concepts to what a company reports', async () => {
    const part = 'ecfr:31:1010' as EntityKey;
    const inPart = await searchText(
      reader,
      search('currency transaction report', { entity: part }),
    );
    expect(inPart.length).toBeGreaterThan(0);
    expect(inPart.every((hit) => hit.kind === 'passage' && hit.ref.startsWith('31 CFR'))).toBe(
      true,
    );
    const tootsie = 'sec:cik:0000098677' as EntityKey;
    const concepts = await searchText(
      reader,
      search('unrecognized tax benefits', { entity: tootsie }),
    );
    expect(concepts.map((hit) => hit.ref)).not.toContain('us-gaap:UnrecognizedTaxBenefits');
  });

  it('searches the versions in force at a valid date as known then', async () => {
    const before = await searchText(
      reader,
      search('ability to repay qualified mortgage', {
        at: { validAt: '2021-02-28' as IsoDate, known: 'latest' },
      }),
    );
    const after = await searchText(reader, search('ability to repay qualified mortgage'));
    const versionOf = (hits: typeof before): string | undefined =>
      hits.find((hit) => hit.ref === '12 CFR 1026.43')?.id;
    expect(versionOf(before)).toBe(
      reader.passageVersions('ecfr:12:1026' as EntityKey, '12 CFR 1026.43')[1]?.id,
    );
    expect(versionOf(after)).toBe(
      reader.passageVersions('ecfr:12:1026' as EntityKey, '12 CFR 1026.43')[2]?.id,
    );
  });

  it('adds a dense ranking of the lexical pool when vectors match the embedder', async () => {
    const hits = await searchText(reader, search('customer identification program', { embedder }));
    expect(hits.length).toBeGreaterThan(0);
    const passages = hits.filter((hit) => hit.kind === 'passage');
    expect(passages.every((hit) => hit.match.agreement === 'both')).toBe(true);
    expect(passages.every((hit) => hit.match.denseRank !== null)).toBe(true);
    const concepts = hits.filter((hit) => hit.kind === 'concept');
    expect(concepts.every((hit) => hit.match.agreement === 'lexical_only')).toBe(true);
  });

  it('has an empty dense ranking when lexical search found no passage to rank', async () => {
    const apple = 'sec:cik:0000320193' as EntityKey;
    const hits = await searchText(
      reader,
      search('unrecognized tax benefits', { embedder, entity: apple }),
    );
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.every((hit) => hit.kind === 'concept')).toBe(true);
    expect(hits.every((hit) => hit.match.agreement === 'lexical_only')).toBe(true);
  });

  it('stays lexical when the snapshot holds no vectors of the embedder', async () => {
    const other: Embedder = new HashingEmbedder(32);
    const hits = await searchText(
      reader,
      search('customer identification program', { embedder: other }),
    );
    expect(hits.every((hit) => hit.match.agreement === 'dense_unavailable')).toBe(true);
  });
});
