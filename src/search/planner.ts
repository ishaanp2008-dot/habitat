import type { SearchHit } from '../contracts/envelope.ts';
import type { EntityKey, IsoDate, RecordId } from '../contracts/ids.ts';
import type { ChunkHit, ConceptHit, KnownDate, StoreReader } from '../contracts/store.ts';
import { MAX_SEARCH_TERMS } from '../contracts/tools.ts';
import type { Embedder } from './dense/embedder.ts';
import { topK } from './dense/vectors.ts';
import { reciprocalRankFusion } from './fusion.ts';
import { buildMatch, MATCH_RANK_DEPTH } from './match.ts';
import { parseCitation } from './structured/citation.ts';
import { parseFactQuery, type FactQuery } from './structured/query.ts';

/** Chunks read per lexical query; passages are then ranked by their best chunk. */
export const CHUNK_POOL = 400;

/**
 * Where a query goes. A whole-string CFR citation is a passage read; a query the structured
 * parser consumes completely is a facts read; anything else is ranked text search.
 */
export type QueryPlan =
  | { readonly route: 'citation'; readonly citation: string }
  | { readonly route: 'facts'; readonly query: FactQuery }
  | { readonly route: 'text'; readonly text: string };

/** Routes a query: a citation first, then a structured fact query, otherwise text search. */
export function planQuery(reader: StoreReader, text: string): QueryPlan {
  if (parseCitation(text) !== undefined) {
    return { route: 'citation', citation: text.trim() };
  }
  const query = parseFactQuery(reader, text);
  return query === undefined ? { route: 'text', text } : { route: 'facts', query };
}

/** A text search: the query, the number of hits wanted and the filters. */
export interface TextSearch {
  readonly text: string;
  readonly k: number;
  /** Limits passages to one part and concepts to those one company reports. */
  readonly entity: EntityKey | null;
  /** Null searches the versions current at each part's `up_to_date_as_of`. */
  readonly at: { readonly validAt: IsoDate; readonly known: KnownDate } | null;
  /** When given, and the snapshot holds its vectors, passages are also ranked densely. */
  readonly embedder: Embedder | null;
}

interface PassageCandidate {
  readonly passage: RecordId;
  readonly chunk: ChunkHit;
}

// One candidate per passage version, its best chunk first in the order given.
function byPassage(chunks: readonly ChunkHit[]): PassageCandidate[] {
  const seen = new Map<RecordId, PassageCandidate>();
  for (const chunk of chunks) {
    if (!seen.has(chunk.passage)) {
      seen.set(chunk.passage, { passage: chunk.passage, chunk });
    }
  }
  return [...seen.values()];
}

interface LexicalPassages {
  /** The lexical ranking that is fused: AND matches, then OR matches when AND found fewer than k. */
  readonly ranked: readonly PassageCandidate[];
  /** Every passage either query found, AND matches first: the order match blocks report. */
  readonly order: readonly PassageCandidate[];
  /** Every chunk either query found, for dense ranking. */
  readonly pool: readonly ChunkHit[];
}

function lexicalPassages(
  reader: StoreReader,
  terms: readonly string[],
  search: TextSearch,
): LexicalPassages {
  const query = { terms, limit: CHUNK_POOL, entity: search.entity, at: search.at };
  const and = reader.searchChunks({ ...query, mode: 'and' });
  const matchesAll = byPassage(and);
  const short = matchesAll.length < search.k;
  // OR is read only to widen a short ranking or to give dense ranking its pool.
  const or = short || search.embedder !== null ? reader.searchChunks({ ...query, mode: 'or' }) : [];
  const present = new Set(matchesAll.map((c) => c.passage));
  const order = [...matchesAll, ...byPassage(or).filter((c) => !present.has(c.passage))];
  const ranked = (short ? order : matchesAll).slice(0, MATCH_RANK_DEPTH);
  return { ranked, order, pool: [...and, ...or] };
}

function lexicalConcepts(
  reader: StoreReader,
  terms: readonly string[],
  search: TextSearch,
): ConceptHit[] {
  const query = { terms, limit: MATCH_RANK_DEPTH, entity: search.entity };
  const ranked = [...reader.searchConcepts({ ...query, mode: 'and' })];
  if (ranked.length < search.k) {
    const present = new Set(ranked.map((c) => c.concept));
    const more = reader.searchConcepts({ ...query, mode: 'or' });
    ranked.push(...more.filter((c) => !present.has(c.concept)));
  }
  return ranked.slice(0, MATCH_RANK_DEPTH);
}

// Ranks the lexical chunk pool by cosine to the query; null when no vectors match the embedder.
async function densePassages(
  reader: StoreReader,
  embedder: Embedder,
  text: string,
  pool: readonly ChunkHit[],
): Promise<PassageCandidate[] | null> {
  const vectors = reader.chunkVectors(embedder.id);
  if (vectors?.dim !== embedder.dim) {
    return null;
  }
  const rowOf = new Map(vectors.chunks.map((chunk, row) => [chunk, row]));
  const chunkOf = new Map(pool.map((hit) => [hit.chunk, hit]));
  const rows = [...chunkOf.keys()].flatMap((chunk) => {
    const row = rowOf.get(chunk);
    return row === undefined ? [] : [row];
  });
  const [query] = await embedder.embed([text]);
  if (query === undefined || rows.length === 0) {
    return [];
  }
  const scored = topK(vectors.vectors, vectors.dim, query, rows.length, rows);
  const chunks = scored.flatMap((hit) => {
    const chunk = chunkOf.get(vectors.chunks[hit.row] ?? -1);
    return chunk === undefined ? [] : [chunk];
  });
  return byPassage(chunks).slice(0, MATCH_RANK_DEPTH);
}

function termsIn(reader: StoreReader, terms: readonly string[], text: string): number {
  const present = new Set(reader.lexicalTerms(text));
  return terms.filter((term) => present.has(term)).length;
}

const rankIn = (ids: readonly string[], id: string): number | null => {
  const index = ids.indexOf(id);
  return index < 0 ? null : index + 1;
};

/**
 * Ranked search over passages and concept labels, with no abstention threshold. Lexical search
 * always runs: the query's content stems (at most 16) are matched with AND, then with OR when AND
 * finds fewer than `k`; passages are ranked by their best chunk, one hit per passage version.
 * When an embedder is given and the snapshot holds its vectors, the chunks the lexical queries
 * found are also ranked by cosine to the query, so dense ranking reorders that pool and never
 * adds a passage lexical search did not reach; the OR query runs whenever an embedder is given,
 * to fill that pool. The rankings are fused by reciprocal rank and the first `k` returned, each
 * with its match block. A passage's lexical rank in its match block is its place among every
 * passage either query found, so a passage dense ranking takes from the OR matches is reported
 * as found by both. Passages and concepts are separate rankings, so a passage and a concept of
 * equal rank tie on score and are ordered by id, which puts a passage before a `us-gaap:`
 * concept; with dense ranking on, a passage can collect two rankings where a concept has only
 * one. A query with no content terms has no hits.
 */
export async function searchText(reader: StoreReader, search: TextSearch): Promise<SearchHit[]> {
  const terms = reader.lexicalTerms(search.text).slice(0, MAX_SEARCH_TERMS);
  if (terms.length === 0) {
    return [];
  }
  const lexical = lexicalPassages(reader, terms, search);
  const concepts = lexicalConcepts(reader, terms, search);
  const dense =
    search.embedder === null
      ? null
      : await densePassages(reader, search.embedder, search.text, lexical.pool);
  const lexicalIds = lexical.ranked.map((c) => c.passage as string);
  const lexicalOrder = lexical.order.map((c) => c.passage as string);
  const conceptIds = concepts.map((c) => c.concept as string);
  const denseIds: string[] = dense?.map((c) => c.passage) ?? [];
  const rankings = dense === null ? [lexicalIds, conceptIds] : [lexicalIds, conceptIds, denseIds];
  const chunkOf = new Map<string, ChunkHit>(
    [...(dense ?? []), ...lexical.ranked].map((c) => [c.passage, c.chunk]),
  );
  const conceptOf = new Map(concepts.map((c) => [c.concept as string, c]));
  return reciprocalRankFusion(rankings)
    .slice(0, search.k)
    .map((item): SearchHit => {
      const concept = conceptOf.get(item.id);
      const denseRank = rankIn(denseIds, item.id);
      if (concept !== undefined) {
        const heading = concept.label ?? concept.concept;
        const text = concept.description ?? '';
        const match = buildMatch({
          termsMatched: termsIn(reader, terms, `${heading} ${text}`),
          termsTotal: terms.length,
          lexicalRank: rankIn(conceptIds, item.id),
          denseRank,
          denseAvailable: dense !== null,
        });
        return { kind: 'concept', id: item.id, ref: concept.concept, heading, text, match };
      }
      const chunk = chunkOf.get(item.id);
      const passage = reader.passage(item.id as RecordId);
      if (chunk === undefined || passage === undefined) {
        throw new Error(`search ranked passage ${item.id}, which the snapshot does not hold`);
      }
      const match = buildMatch({
        termsMatched: termsIn(reader, terms, `${chunk.heading} ${chunk.text}`),
        termsTotal: terms.length,
        lexicalRank: rankIn(lexicalOrder, item.id),
        denseRank,
        denseAvailable: dense !== null,
      });
      return {
        kind: 'passage',
        id: item.id,
        ref: passage.path,
        heading: chunk.heading,
        text: chunk.text,
        match,
      };
    });
}
