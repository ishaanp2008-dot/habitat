import type { FactAnswer, HistoryEntry, PassageAnswer, SearchHit } from '../contracts/envelope.ts';
import type { NotFound } from '../contracts/errors.ts';

/**
 * One packable piece of an answer, in rank order: facts and not-found answers in request order,
 * passages, search hits by rank, history rows in history order.
 */
export type AnswerItem =
  | { readonly kind: 'fact'; readonly fact: FactAnswer }
  | { readonly kind: 'not_found'; readonly notFound: NotFound }
  | { readonly kind: 'passage'; readonly passage: PassageAnswer }
  | { readonly kind: 'hit'; readonly hit: SearchHit }
  | { readonly kind: 'history'; readonly entry: HistoryEntry };

/** The id an item is listed under when the budget leaves it out; a not-found answer uses its query. */
export function itemId(item: AnswerItem): string {
  switch (item.kind) {
    case 'fact':
      return item.fact.id;
    case 'not_found':
      return item.notFound.query;
    case 'passage':
      return item.passage.id;
    case 'hit':
      return item.hit.id;
    case 'history':
      return item.entry.id;
  }
}
