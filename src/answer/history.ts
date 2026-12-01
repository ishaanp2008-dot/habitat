import type { HistoryEntry } from '../contracts/envelope.ts';
import type { HabitatError } from '../contracts/errors.ts';
import type { Known, StoreReader } from '../contracts/store.ts';
import { sha256, toHex } from '../core/hash.ts';
import { err, ok, type Result } from '../core/result.ts';
import { parseCitation } from '../search/structured/citation.ts';
import { factSource } from './fact-answer.ts';
import { readCell } from './fact-cell.ts';
import { CellResolver } from './facts.ts';
import type { AnswerItem } from './items.ts';
import { notFound } from './not-found.ts';
import { partCoverage, sectionOutside } from './passage.ts';
import { nearNames } from '../search/structured/entity.ts';

/** What a history request names: a fact cell, or a section citation. */
export type HistoryTarget =
  | { readonly entity: string; readonly metric: string; readonly period: string }
  | { readonly citation: string };

/** One page of history: its rows (or the not-found answer), and the cursor of the next page. */
export interface HistoryResult {
  readonly items: readonly AnswerItem[];
  readonly nextCursor: string | null;
}

function badInput(message: string): HabitatError {
  return { code: 'E_BAD_INPUT', message: `E_BAD_INPUT: ${message}` };
}

function sectionTag(snapshot: string, entity: string, path: string, known: Known): string {
  const tuple = JSON.stringify([snapshot, 'section', entity, path, known]);
  return toHex(sha256(new TextEncoder().encode(tuple))).slice(0, 16);
}

function sectionHistory(
  reader: StoreReader,
  citationText: string,
  known: Known,
  cursor: string | null,
  limit: number,
): Result<HistoryResult, HabitatError> {
  const citation = parseCitation(citationText);
  if (citation === undefined) {
    const message = `E_BAD_CITATION: ${JSON.stringify(citationText)} is not a CFR section citation such as 12 CFR 1026.43.`;
    return err({ code: 'E_BAD_CITATION', message });
  }
  if (known === 'as_reported') {
    return err(badInput('as_reported applies to facts; read a section at latest or at a date.'));
  }
  const query = citationText.trim();
  if (partCoverage(reader, citation) === undefined) {
    const near = nearNames(reader.entities(), citation.path);
    return ok({
      items: [
        { kind: 'not_found', notFound: notFound('outside_corpus', query, { nearNames: near }) },
      ],
      nextCursor: null,
    });
  }
  const held = reader.passageVersions(citation.entity, citation.path);
  if (held.length === 0) {
    return ok({
      items: [{ kind: 'not_found', notFound: sectionOutside(reader, citation, query) }],
      nextCursor: null,
    });
  }
  const tag = sectionTag(reader.snapshot().id, citation.entity, citation.path, known);
  let offset = 0;
  if (cursor !== null) {
    const match = /^(0|[1-9]\d{0,8})\.([0-9a-f]{16})$/.exec(cursor);
    if (match?.[2] !== tag) {
      return err({
        code: 'E_BAD_CURSOR',
        message: 'E_BAD_CURSOR: the cursor does not belong to this query and snapshot.',
      });
    }
    offset = Number(match[1]);
  }
  const versions = held.filter((version) => known === 'latest' || version.knownFrom <= known);
  if (offset > versions.length) {
    return err({
      code: 'E_BAD_CURSOR',
      message: 'E_BAD_CURSOR: the cursor points past the end of this history.',
    });
  }
  const end = offset + limit;
  const items = versions.slice(offset, end).map((version): AnswerItem => ({
    kind: 'history',
    entry: {
      kind: 'passage',
      id: version.id,
      removed: version.removed,
      validFrom: version.validFrom,
      validFromIsFloor: version.validFromIsFloor,
      knownFrom: version.knownFrom,
    },
  }));
  return ok({ items, nextCursor: end < versions.length ? `${String(end)}.${tag}` : null });
}

/**
 * One page of history. For a fact cell: every assertion of the period group the cell resolves to
 * at `known`, in read order, each with its change class and the head after it; the cell is
 * resolved as `habitat_facts` resolves it, except that a quarter is never derived, since a derived
 * value has no assertions of its own. For a section: every version known at `known`, ordered by
 * `(validFrom, knownFrom, id)`; a section of which the snapshot holds no version, or whose part
 * it does not cover, is `outside_corpus`. Without a date bound, history is the full record of the
 * snapshot. A cursor from another query fails with `E_BAD_CURSOR`.
 */
export function readHistory(
  reader: StoreReader,
  target: HistoryTarget,
  known: Known,
  cursor: string | null,
  limit: number,
): Result<HistoryResult, HabitatError> {
  if ('citation' in target) {
    return sectionHistory(reader, target.citation, known, cursor, limit);
  }
  const cell = new CellResolver(reader).cell(target.entity, target.metric, target.period);
  if (!cell.ok) {
    return cell;
  }
  const outcome = readCell({ reader, known, hindsight: false, allowDerived: false }, cell.value);
  if (outcome.kind === 'not_found') {
    return ok({ items: [{ kind: 'not_found', notFound: outcome.notFound }], nextCursor: null });
  }
  if (outcome.group === null) {
    throw new Error('a history read derived a quarter although derivation was off');
  }
  const page = reader.history(outcome.group, known, { cursor, limit });
  if (!page.ok) {
    return page;
  }
  const items = page.value.rows.map((row): AnswerItem => {
    const entry: HistoryEntry = {
      kind: 'fact',
      id: row.assertion.id,
      value: row.assertion.value,
      class: row.class,
      head: row.head,
      start: row.slot.start,
      end: row.slot.end,
      source: factSource(row.filing),
    };
    return { kind: 'history', entry };
  });
  return ok({ items, nextCursor: page.value.nextCursor });
}
