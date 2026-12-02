import type { Match } from '../contracts/envelope.ts';

/** Ranks deeper than this are reported as null in a match block. */
export const MATCH_RANK_DEPTH = 50;

/** What is known about one search result before its match block is built. */
export interface MatchInput {
  /** Query content terms that occur in the result. */
  readonly termsMatched: number;
  /** Query content terms after pruning and capping. */
  readonly termsTotal: number;
  /** 1-based position in the lexical ranking, or null when the result is not in it. */
  readonly lexicalRank: number | null;
  /** 1-based position in the dense ranking, or null when the result is not in it. */
  readonly denseRank: number | null;
  /** False when no dense ranking was run, so absence from it says nothing. */
  readonly denseAvailable: boolean;
}

function checkRank(name: string, rank: number | null): void {
  if (rank !== null && (!Number.isSafeInteger(rank) || rank < 1)) {
    throw new RangeError(`${name} must be a positive integer or null: ${String(rank)}`);
  }
}

function withinDepth(rank: number | null): number | null {
  return rank !== null && rank <= MATCH_RANK_DEPTH ? rank : null;
}

/**
 * The match block of one result. Ranks deeper than `MATCH_RANK_DEPTH` become null; `agreement`
 * says which rankings hold the result at any depth (`dense_unavailable` when no dense ranking was
 * run). Throws a RangeError on inputs no search can produce: counts that are not integers with
 * `0 <= termsMatched <= termsTotal`, a rank that is not a positive integer, a dense rank without a
 * dense ranking, or a result in neither ranking.
 */
export function buildMatch(input: MatchInput): Match {
  const { termsMatched, termsTotal, lexicalRank, denseRank, denseAvailable } = input;
  if (
    !Number.isSafeInteger(termsMatched) ||
    !Number.isSafeInteger(termsTotal) ||
    termsMatched < 0 ||
    termsMatched > termsTotal
  ) {
    throw new RangeError(`terms matched ${String(termsMatched)} of ${String(termsTotal)}`);
  }
  checkRank('lexicalRank', lexicalRank);
  checkRank('denseRank', denseRank);
  if (!denseAvailable && denseRank !== null) {
    throw new RangeError('a dense rank was given without a dense ranking');
  }
  if (lexicalRank === null && denseRank === null) {
    throw new RangeError('a result must come from the lexical or the dense ranking');
  }
  let agreement: Match['agreement'];
  if (!denseAvailable) {
    agreement = 'dense_unavailable';
  } else if (lexicalRank !== null && denseRank !== null) {
    agreement = 'both';
  } else {
    agreement = lexicalRank !== null ? 'lexical_only' : 'dense_only';
  }
  return {
    termsMatched,
    termsTotal,
    lexicalRank: withinDepth(lexicalRank),
    denseRank: withinDepth(denseRank),
    agreement,
  };
}
