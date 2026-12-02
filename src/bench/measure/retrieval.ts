import type { HabitatError } from '../../contracts/errors.ts';
import type { SearchHit } from '../../contracts/envelope.ts';
import type { AnswerService } from '../../contracts/service.ts';
import type { StoreReader } from '../../contracts/store.ts';
import { MAX_QUERY_CHARS, MAX_SEARCH_K, searchInput } from '../../contracts/tools.ts';
import { err, ok, type Result } from '../../core/result.ts';
import { createRng } from '../../core/rng.ts';
import { splitSentences } from '../../text/sentences.ts';
import { formatRatio } from '../format.ts';

/** Where a query's text came from: the section heading, or a sentence of the section. */
export type QuerySource = 'heading' | 'sentence';

/** A labelled passage query: its text and the section that is the right answer. */
export interface RetrievalQuery {
  readonly source: QuerySource;
  readonly text: string;
  readonly citation: string;
}

/** Sentences shorter than this many words are not used as queries. */
export const MIN_SENTENCE_WORDS = 8;

/**
 * A fixed set of passage queries drawn by `seed` from the snapshot's sections as current at each
 * part's up_to_date_as_of: each section's heading (without the section sign and number) and up to
 * `sentencesPerSection` of its sentences of at least `MIN_SENTENCE_WORDS` words, cut to the query
 * limit. The labelled answer of each is its section.
 */
export function retrievalQueries(
  reader: StoreReader,
  seed: string,
  sentencesPerSection: number,
): RetrievalQuery[] {
  const rng = createRng(seed).fork('retrieval');
  const queries: RetrievalQuery[] = [];
  for (const entity of reader.entities()) {
    const part = reader.coverage(entity.key).find((entry) => entry.kind === 'ecfr_part');
    if (part?.to === null || part?.to === undefined) {
      continue;
    }
    for (const citation of reader.passagePaths(entity.key)) {
      const read = reader.passageAt(entity.key, citation, part.to, 'latest');
      if (read.status !== 'in_force') {
        continue;
      }
      const heading = read.passage.heading.replace(/^§\s*[\d.]+\s*/, '').trim();
      if (heading !== '') {
        queries.push({ source: 'heading', text: heading.slice(0, MAX_QUERY_CHARS), citation });
      }
      const sentences = read.passage.text
        .split('\n')
        .flatMap((paragraph) => splitSentences(paragraph))
        .filter((sentence) => sentence.split(/\s+/).length >= MIN_SENTENCE_WORDS);
      const take = Math.min(sentencesPerSection, sentences.length);
      for (const sentence of rng.fork(citation).sample(sentences, take)) {
        queries.push({ source: 'sentence', text: sentence.slice(0, MAX_QUERY_CHARS), citation });
      }
    }
  }
  return queries;
}

/** Ranks sections for a query: citations, best first, each at most once. */
export type Ranker = (query: string) => Promise<Result<readonly string[], HabitatError>>;

/** Recall at 1 and 5 and mean reciprocal rank over a set of queries. */
export interface RetrievalScores {
  readonly queries: number;
  readonly recallAt1: number;
  readonly recallAt5: number;
  readonly mrr: number;
}

function distinct(citations: readonly string[]): string[] {
  return [...new Set(citations)];
}

/** Section citations of a search's passage hits, in hit order. */
export function lexicalOrder(hits: readonly SearchHit[]): string[] {
  return distinct(hits.filter((hit) => hit.kind === 'passage').map((hit) => hit.ref));
}

/**
 * What the dense row measures, printed under the table and recorded in the settings whenever it
 * is present: `denseOrder` over one fused search's hits, not a dense-only search.
 */
export const DENSE_ROW_NOTE =
  `The dense row ranks sections by their dense rank within the fused search's top ${String(MAX_SEARCH_K)} ` +
  'hits, not by a dense-only search over every chunk.';

/** Section citations of a fused search's passage hits, ordered by their dense rank alone. */
export function denseOrder(hits: readonly SearchHit[]): string[] {
  const ranked = hits.filter((hit) => hit.kind === 'passage' && hit.match.denseRank !== null);
  ranked.sort((a, b) => (a.match.denseRank ?? 0) - (b.match.denseRank ?? 0));
  return distinct(ranked.map((hit) => hit.ref));
}

/** A ranker over the answer service's search with the most hits a search may return. */
export function serviceRanker(
  service: AnswerService,
  order: (hits: readonly SearchHit[]) => string[],
): Ranker {
  return async (query) => {
    const answer = await service.search(searchInput.parse({ query, k: MAX_SEARCH_K }));
    return answer.ok ? ok(order(answer.value.hits)) : err(answer.error);
  };
}

/**
 * Scores `rank` on `queries`: the share whose labelled section is ranked first, the share where
 * it is in the first five, and the mean of 1 / its rank (0 when it is not ranked). Fails on the
 * first query the ranker refuses.
 */
export async function scoreRanker(
  queries: readonly RetrievalQuery[],
  rank: Ranker,
): Promise<Result<RetrievalScores, HabitatError>> {
  let at1 = 0;
  let at5 = 0;
  let reciprocal = 0;
  for (const query of queries) {
    const ranked = await rank(query.text);
    if (!ranked.ok) {
      return ranked;
    }
    const position = ranked.value.indexOf(query.citation) + 1;
    if (position === 1) {
      at1 += 1;
    }
    if (position >= 1 && position <= 5) {
      at5 += 1;
    }
    reciprocal += position === 0 ? 0 : 1 / position;
  }
  const n = queries.length;
  const share = (count: number): number => (n === 0 ? 0 : count / n);
  return ok({
    queries: n,
    recallAt1: share(at1),
    recallAt5: share(at5),
    mrr: Math.round(share(reciprocal) * 1e6) / 1e6,
  });
}

/** One method's scores, over all queries and by where the queries came from. */
export interface MethodScores {
  readonly method: 'lexical' | 'dense' | 'fused';
  readonly all: RetrievalScores;
  readonly heading: RetrievalScores;
  readonly sentence: RetrievalScores;
}

/** Scores `rank` over all queries and over each source. */
export async function methodScores(
  method: MethodScores['method'],
  queries: readonly RetrievalQuery[],
  rank: Ranker,
): Promise<Result<MethodScores, HabitatError>> {
  const parts: RetrievalScores[] = [];
  for (const subset of [
    queries,
    queries.filter((q) => q.source === 'heading'),
    queries.filter((q) => q.source === 'sentence'),
  ]) {
    const scored = await scoreRanker(subset, rank);
    if (!scored.ok) {
      return scored;
    }
    parts.push(scored.value);
  }
  const [all, heading, sentence] = parts as [RetrievalScores, RetrievalScores, RetrievalScores];
  return ok({ method, all, heading, sentence });
}

function share(value: number): string {
  return formatRatio(BigInt(Math.round(value * 1e6)), 1_000_000n, 3);
}

/**
 * The ablation table as Markdown, with why dense and fused are missing when they are, and the
 * caveat that queries sampled from the text favour lexical search.
 */
export function renderRetrieval(
  methods: readonly MethodScores[],
  denseMissing: string | null,
): string {
  const rows = methods.flatMap((m) =>
    (['all', 'heading', 'sentence'] as const).map(
      (source) =>
        `| ${m.method} | ${source} | ${String(m[source].queries)} | ${share(m[source].recallAt1)} | ${share(m[source].recallAt5)} | ${share(m[source].mrr)} |`,
    ),
  );
  const lines = [
    '| Method | Query source | Queries | recall@1 | recall@5 | MRR |',
    '| --- | --- | ---: | ---: | ---: | ---: |',
    ...rows,
    '',
    'Queries are section headings and sentences sampled from the sections themselves, with the ' +
      'section as the labelled answer. Queries copied from the text favour lexical search, so ' +
      'these numbers flatter it against dense search.',
  ];
  if (methods.some((m) => m.method === 'dense')) {
    lines.push(DENSE_ROW_NOTE);
  }
  if (denseMissing !== null) {
    lines.push(`Dense and fused were not measured: ${denseMissing}.`);
  }
  return lines.join('\n');
}
