import { compareIds, roundScore } from './score.ts';

/** The rank constant of reciprocal rank fusion, the value Cormack, Clarke and Buettcher published. */
export const RRF_K = 60;

/** One item of a fused ranking. */
export interface FusedItem {
  readonly id: string;
  /** The fused score, rounded to six decimals. */
  readonly score: number;
  /** The item's 1-based rank in each input ranking, in input order; null where it is absent. */
  readonly ranks: readonly (number | null)[];
}

/**
 * Reciprocal rank fusion (Cormack, Clarke and Buettcher, SIGIR 2009):
 *
 *   score(d) = sum over the rankings r that contain d of 1 / (k + rank_r(d))
 *
 * with 1-based ranks and `k` = 60 by default. Only positions are used, so the result does not
 * depend on the scale or distribution of the scores that produced each ranking. An item missing
 * from some rankings still scores from the others. The output holds every item of every ranking
 * once, ordered by score rounded to six decimals, descending, then by id in UTF-8 byte order, so
 * it does not depend on the order the rankings are given in. Throws a RangeError when `k` is not
 * a non-negative finite number or an id appears twice in one ranking.
 */
export function reciprocalRankFusion(
  rankings: readonly (readonly string[])[],
  k: number = RRF_K,
): FusedItem[] {
  if (!Number.isFinite(k) || k < 0) {
    throw new RangeError(`rank constant must be a non-negative finite number: ${String(k)}`);
  }
  const ranksById = new Map<string, (number | null)[]>();
  rankings.forEach((ranking, list) => {
    ranking.forEach((id, index) => {
      let ranks = ranksById.get(id);
      if (ranks === undefined) {
        ranks = rankings.map((): number | null => null);
        ranksById.set(id, ranks);
      }
      if (ranks[list] !== null) {
        throw new RangeError(`id ${JSON.stringify(id)} appears twice in ranking ${String(list)}`);
      }
      ranks[list] = index + 1;
    });
  });
  const items: FusedItem[] = [];
  for (const [id, ranks] of ranksById) {
    // Sum smallest terms first: the result then does not depend on the order of the rankings.
    const terms = ranks
      .filter((rank) => rank !== null)
      .map((rank) => 1 / (k + rank))
      .sort((a, b) => a - b);
    const sum = terms.reduce((total, term) => total + term, 0);
    items.push({ id, score: roundScore(sum), ranks });
  }
  return items.sort((a, b) => b.score - a.score || compareIds(a.id, b.id));
}
