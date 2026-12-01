import type { AnswerService } from '../contracts/service.ts';
import type { CoverageStatus, Envelope, StatusAnswer } from '../contracts/envelope.ts';
import { ANSWER_FORMAT } from '../contracts/envelope.ts';
import type { HabitatError } from '../contracts/errors.ts';
import type { IsoDate } from '../contracts/ids.ts';
import type { Known, KnownDate, StoreReader } from '../contracts/store.ts';
import { MAX_TOKENS_CEILING, type SearchInput } from '../contracts/tools.ts';
import { err, ok, type Result } from '../core/result.ts';
import type { Embedder } from '../search/dense/embedder.ts';
import { planQuery, searchText } from '../search/planner.ts';
import { resolveEntity } from '../search/structured/entity.ts';
import { buildEnvelope } from './envelope.ts';
import { readFacts } from './facts.ts';
import { readHistory } from './history.ts';
import type { AnswerItem } from './items.ts';
import { notFound } from './not-found.ts';
import { fittingCount } from './pack.ts';
import { readPassage, type PassageTarget } from './passage.ts';

/** What the answer service needs besides the snapshot reader. */
export interface AnswerServiceOptions {
  /** The query embedder for dense ranking, or null to search lexically only. */
  readonly embedder: Embedder | null;
  /** Why no embedder was given (the model runtime or files are missing), for status. */
  readonly embedderMissing?: string;
}

function snapshotError(asked: string): HabitatError {
  return {
    code: 'E_SNAPSHOT_NOT_FOUND',
    message: `E_SNAPSHOT_NOT_FOUND: this server does not serve snapshot ${asked}; omit snapshot to read the one it serves.`,
  };
}

function passageItems(
  reader: StoreReader,
  target: PassageTarget,
  valid: IsoDate | undefined,
  known: KnownDate,
): Result<AnswerItem[], HabitatError> {
  const read = readPassage(reader, target, valid, known);
  if (!read.ok) {
    return read;
  }
  const outcome = read.value;
  return ok([
    outcome.kind === 'passage'
      ? { kind: 'passage', passage: outcome.passage }
      : { kind: 'not_found', notFound: outcome.notFound },
  ]);
}

/**
 * The answer service over one snapshot reader. Each method validates nothing the transport
 * schemas already validated, reads only the reader (and the embedder for dense search), and
 * builds its envelope with `buildEnvelope`, so the same input against the same snapshot gives
 * byte-identical serialized answers. A request that pins a snapshot other than the one served
 * fails with `E_SNAPSHOT_NOT_FOUND`. Search routes as `planQuery` does: a citation is a passage
 * read at `valid` and `known` (the citation names its part, so `entity` is not used); a fact
 * query is a facts read, and fails with `E_BAD_INPUT` when `entity` or `valid` is given, since
 * neither can apply to it, or when its knowledge clause and `known` disagree; anything else is
 * text search with both filters. History pages are packed under the largest budget,
 * `MAX_TOKENS_CEILING`, and a page whose rows would not all fit ends at the last row that does,
 * so its cursor resumes at the first row left out and paging never skips a row.
 */
export function createAnswerService(
  reader: StoreReader,
  options: AnswerServiceOptions,
): AnswerService {
  const info = reader.snapshot();
  const pinned = (asked: string | undefined): boolean =>
    asked === undefined || info.id.startsWith(asked);
  const envelope = (
    known: Known,
    items: readonly AnswerItem[],
    maxTokens: number,
    nextCursor: string | null = null,
  ): Envelope => buildEnvelope({ snapshot: info, known, items, maxTokens, nextCursor });

  const searchItems = async (input: SearchInput): Promise<Result<Envelope, HabitatError>> => {
    const plan = planQuery(reader, input.query);
    if (plan.route === 'citation') {
      const items = passageItems(reader, { citation: plan.citation }, input.valid, input.known);
      return items.ok ? ok(envelope(input.known, items.value, input.max_tokens)) : items;
    }
    if (plan.route === 'facts') {
      const { query } = plan;
      if (input.entity !== undefined || input.valid !== undefined) {
        return err({
          code: 'E_BAD_INPUT',
          message:
            'E_BAD_INPUT: entity and valid filter text search; this query reads a fact, which names its own entity and period. Drop them, or ask habitat_facts.',
        });
      }
      if (query.known !== null && input.known !== 'latest' && query.known !== input.known) {
        return err({
          code: 'E_BAD_INPUT',
          message: `E_BAD_INPUT: the query reads as of ${query.known} but known is ${input.known}; give one.`,
        });
      }
      const known = query.known ?? input.known;
      const table = { entities: [query.entity], metrics: [query.metric], periods: [query.period] };
      const items = readFacts(reader, { ...table, known, hindsight: false });
      return items.ok ? ok(envelope(known, items.value, input.max_tokens)) : items;
    }
    let entity = null;
    if (input.entity !== undefined) {
      const resolved = resolveEntity(reader, input.entity, 'field');
      if (resolved.status !== 'found') {
        const missing =
          resolved.status === 'ambiguous'
            ? notFound('ambiguous_entity', input.entity, { candidates: resolved.candidates })
            : notFound('outside_corpus', input.entity, { nearNames: resolved.nearNames });
        return ok(
          envelope(input.known, [{ kind: 'not_found', notFound: missing }], input.max_tokens),
        );
      }
      entity = resolved.entity.key;
    }
    const { valid, known } = input;
    const validAt = valid ?? (known === 'latest' ? undefined : known);
    const hits = await searchText(reader, {
      text: plan.text,
      k: input.k,
      entity,
      at: validAt === undefined ? null : { validAt, known },
      embedder: options.embedder,
    });
    return ok(
      envelope(
        known,
        hits.map((hit) => ({ kind: 'hit', hit })),
        input.max_tokens,
      ),
    );
  };

  return {
    facts(input) {
      if (!pinned(input.snapshot)) {
        return err(snapshotError(input.snapshot ?? ''));
      }
      const items = readFacts(reader, input);
      return items.ok ? ok(envelope(input.known, items.value, input.max_tokens)) : items;
    },

    search(input) {
      if (!pinned(input.snapshot)) {
        return Promise.resolve(err(snapshotError(input.snapshot ?? '')));
      }
      return searchItems(input);
    },

    passage(input) {
      if (!pinned(input.snapshot)) {
        return err(snapshotError(input.snapshot ?? ''));
      }
      const target: PassageTarget =
        input.id === undefined ? { citation: input.citation ?? '' } : { id: input.id };
      const items = passageItems(reader, target, input.valid, input.known);
      return items.ok ? ok(envelope(input.known, items.value, input.max_tokens)) : items;
    },

    history(input) {
      if (!pinned(input.snapshot)) {
        return err(snapshotError(input.snapshot ?? ''));
      }
      const { entity, metric, period, citation } = input;
      const target =
        citation !== undefined
          ? { citation }
          : { entity: entity ?? '', metric: metric ?? '', period: period ?? '' };
      const cursor = input.cursor ?? null;
      let page = readHistory(reader, target, input.known, cursor, input.limit);
      const fits = page.ok ? fittingCount(page.value.items, MAX_TOKENS_CEILING) : 0;
      if (page.ok && fits < page.value.items.length) {
        // Read the page again ending at the last row that fits, so its cursor points at the
        // first row the budget would have left out.
        page = readHistory(reader, target, input.known, cursor, fits);
      }
      return page.ok
        ? ok(envelope(input.known, page.value.items, MAX_TOKENS_CEILING, page.value.nextCursor))
        : page;
    },

    status() {
      const coverage: CoverageStatus[] = reader.entities().flatMap((entity) =>
        reader.coverage(entity.key).map((c) => ({
          entity: entity.key,
          name: entity.name,
          kind: c.kind,
          from: c.from,
          to: c.to,
        })),
      );
      const { embedder } = options;
      const vectors = embedder === null ? undefined : reader.chunkVectors(embedder.id);
      const reason =
        embedder === null
          ? (options.embedderMissing ?? 'no embedding model was loaded')
          : vectors?.dim !== embedder.dim
            ? `the snapshot holds no ${String(embedder.dim)}-dimension vectors for ${embedder.id}`
            : null;
      const status: StatusAnswer = {
        format: ANSWER_FORMAT,
        snapshot: info.id,
        published: info.published,
        sources: reader.sourceStates().map((s) => ({
          source: s.source,
          normalizerVersion: s.normalizerVersion,
          checkedAt: s.checkedAt,
        })),
        coverage,
        dense: { available: reason === null, reason },
      };
      return ok(status);
    },
  };
}
