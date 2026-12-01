import {
  ANSWER_FORMAT,
  type Envelope,
  type FactAnswer,
  type HistoryEntry,
  type PassageAnswer,
  type SearchHit,
} from '../contracts/envelope.ts';
import type { NotFound } from '../contracts/errors.ts';
import type { Known, SnapshotInfo } from '../contracts/store.ts';
import type { AnswerItem } from './items.ts';
import { packItems } from './pack.ts';

/** What an envelope is assembled from. Items are in rank order. */
export interface EnvelopeParts {
  readonly snapshot: SnapshotInfo;
  readonly known: Known;
  readonly items: readonly AnswerItem[];
  readonly maxTokens: number;
  readonly nextCursor: string | null;
}

/**
 * Assembles an envelope: packs the items under the budget (`packItems`) and files each kept item
 * under its list, keeping rank order within each. It reads no clock and no other state, so the
 * same parts give an equal envelope, and `serializeEnvelope` then gives the same bytes.
 */
export function buildEnvelope(parts: EnvelopeParts): Envelope {
  const packed = packItems(parts.items, parts.maxTokens);
  const facts: FactAnswer[] = [];
  const notFound: NotFound[] = [];
  const passages: PassageAnswer[] = [];
  const hits: SearchHit[] = [];
  const history: HistoryEntry[] = [];
  for (const item of packed.items) {
    switch (item.kind) {
      case 'fact':
        facts.push(item.fact);
        break;
      case 'not_found':
        notFound.push(item.notFound);
        break;
      case 'passage':
        passages.push(item.passage);
        break;
      case 'hit':
        hits.push(item.hit);
        break;
      case 'history':
        history.push(item.entry);
        break;
    }
  }
  return {
    format: ANSWER_FORMAT,
    snapshot: parts.snapshot.id,
    published: parts.snapshot.published,
    known: parts.known,
    facts,
    passages,
    hits,
    history,
    notFound,
    nextCursor: parts.nextCursor,
    budget: packed.budget,
  };
}
