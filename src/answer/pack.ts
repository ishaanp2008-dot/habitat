import type { Budget } from '../contracts/envelope.ts';
import { estimateTokens } from '../core/tokens.ts';
import { splitSentences } from '../text/sentences.ts';
import { renderItem } from './compact.ts';
import { itemId, type AnswerItem } from './items.ts';

/** Most ids `omittedIds` lists; `omittedCount` always has the total. */
export const MAX_OMITTED_IDS = 50;

/** The items a budget kept, in rank order, and the budget record of what it cost. */
export interface Packed {
  readonly items: readonly AnswerItem[];
  readonly budget: Budget;
}

/** The estimated cost of an item: the pinned estimate of its compact text. */
export function itemTokens(item: AnswerItem): number {
  return estimateTokens(renderItem(item));
}

type TextItem = Extract<AnswerItem, { kind: 'passage' | 'hit' }>;

function withText(item: TextItem, text: string): AnswerItem {
  return item.kind === 'passage'
    ? { kind: 'passage', passage: { ...item.passage, text, truncated: true } }
    : { kind: 'hit', hit: { ...item.hit, text } };
}

// The text kept after the first `count` sentences, paragraphs still separated by newlines.
function prefix(paragraphs: readonly (readonly string[])[], count: number): string {
  const kept: string[] = [];
  let left = count;
  for (const sentences of paragraphs) {
    if (left === 0) {
      break;
    }
    const take = Math.min(left, sentences.length);
    kept.push(sentences.slice(0, take).join(' '));
    left -= take;
  }
  return kept.join('\n');
}

/**
 * The item cut at a sentence boundary to the longest prefix of its text whose compact form fits
 * `maxTokens`, keeping at least the first sentence. Only passages and search hits have text to
 * cut; any other item, one that already fits, or one whose text is a single sentence comes back
 * unchanged (the same object), so a passage is marked `truncated` only when text was removed.
 */
export function cutToFit(item: AnswerItem, maxTokens: number): AnswerItem {
  if ((item.kind !== 'passage' && item.kind !== 'hit') || itemTokens(item) <= maxTokens) {
    return item;
  }
  const text = item.kind === 'passage' ? item.passage.text : item.hit.text;
  const paragraphs = text.split('\n').map((line) => splitSentences(line));
  const total = paragraphs.reduce((n, sentences) => n + sentences.length, 0);
  // Cost never falls as text grows, so the longest fitting prefix is found by bisection.
  let low = 1;
  let high = total;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (itemTokens(withText(item, prefix(paragraphs, middle))) <= maxTokens) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  // Every sentence kept (a text of one sentence): nothing was cut, so the item stays as it is.
  return low >= total ? item : withText(item, prefix(paragraphs, low));
}

/**
 * How many leading items fit under `maxTokens` together, never fewer than one when there are
 * items: the longest prefix that `packItems` keeps whole, with nothing omitted.
 */
export function fittingCount(items: readonly AnswerItem[], maxTokens: number): number {
  let used = 0;
  let count = 0;
  for (const item of items) {
    used += itemTokens(item);
    if (count > 0 && used > maxTokens) {
      break;
    }
    count += 1;
  }
  return count;
}

/**
 * Packs items in rank order under `maxTokens` estimated tokens. An item that does not fit in what
 * is left is skipped and the packing goes on with the next. The first item is always kept: when
 * it alone is over the budget its text is cut at a sentence boundary (`cutToFit`) and `truncated`
 * is set; an item with no text to cut is kept whole. `usedTokens` is the sum of the kept items'
 * costs.
 */
export function packItems(items: readonly AnswerItem[], maxTokens: number): Packed {
  const kept: AnswerItem[] = [];
  const omitted: string[] = [];
  let used = 0;
  let truncated = false;
  items.forEach((item, rank) => {
    if (rank === 0) {
      const first = cutToFit(item, maxTokens);
      truncated = first !== item;
      kept.push(first);
      used += itemTokens(first);
      return;
    }
    const cost = itemTokens(item);
    if (used + cost <= maxTokens) {
      kept.push(item);
      used += cost;
    } else {
      omitted.push(itemId(item));
    }
  });
  return {
    items: kept,
    budget: {
      estimated: true,
      maxTokens,
      usedTokens: used,
      omittedIds: omitted.slice(0, MAX_OMITTED_IDS),
      omittedCount: omitted.length,
      truncated,
    },
  };
}
